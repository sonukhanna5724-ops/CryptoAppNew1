"""Deterministic regression tests. No exchange or preview database is used."""
import io
import json
import logging
import math
import sqlite3
import tempfile
import threading
import urllib.request
import unittest
import zlib
from datetime import datetime, timezone
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
import websocket

from quant.api import Handler, data_quality, paper_view
from quant.collector import backfill, missing_ranges, stream_forever
from quant.config import Config
from quant.engine import collect_feedback, publish_shadow
from quant.exchange import BookGap, Candle, DeltaError, DeltaREST, Event, OrderBook, parse_public, rest_candle
from quant.features import FEATURES, Snapshot, aggregate, bucket_end, bucket_start, observed_market_features, snapshots
from quant.indicators import adx, atr, bollinger, ema, rsi, sma, stochastic
from quant.labels import Barrier, barriers, estimated_cost, expected_value, resolve
from quant.math_models import block_bootstrap_mean, gbm_paths, gaussian_return_mle, ou_fit
from quant.model import Sample, calibrate, evaluate, infer, partitions, softmax
from quant.policy import offline_checks
from quant.store import Store, encoded

T = 1_795_910_400
SYMBOL = "BTCUSD"
log = logging.getLogger("quant.collector")


def row(t, o=100.0, h=103.0, l=99.0, c=101.0, v=4.0):
    return {"started": t, "open": o, "high": h, "low": l, "close": c, "volume": v}


def candle(t, final=1, close=101.0, event=None):
    event = (t + 60) * 1_000_000 if event is None else event
    return Candle(SYMBOL, "1m", t, 100, max(103, close), 99, close, 4, "rest" if final else "ws",
                  final, event, event)


def artifact():
    return {"method": "fixture", "feature_version": "ohlcv-v1",
            "names": list(FEATURES), "center": [0] * len(FEATURES), "scale": [1] * len(FEATURES),
            "coef": [[0] * len(FEATURES)] * 3, "intercept": [1.5, 0, 0], "temperature": 1.0,
            "neither_payoff": 0.002, "baseline": [0.33, 0.33, 0.34]}


class PublicFeedTests(unittest.TestCase):
    def test_rest_candles_only_accept_completed_aligned_bars(self):
        sample = {**row(T), "time": T}
        self.assertIsNone(rest_candle(SYMBOL, "1m", sample, (T + 59) * 1_000_000))
        final = rest_candle(SYMBOL, "1m", sample, (T + 60) * 1_000_000)
        self.assertEqual((final.started, final.final), (T, 1))
        self.assertIsNone(rest_candle(SYMBOL, "1m", {**sample, "high": 95}, (T + 60) * 1_000_000))
        self.assertIsNone(rest_candle(SYMBOL, "1m", {**sample, "time": T + 1}, (T + 70) * 1_000_000))

    def test_rest_cursor_and_rate_limit_hold(self):
        responses = [
            {"success": True, "result": [{"symbol": SYMBOL, "state": "live", "contract_type": "perpetual_futures"}],
             "meta": {"after": "a=b"}},
            {"success": True, "result": [{"symbol": "ETHUSD", "state": "live"}], "meta": {"after": None}},
        ]
        opener = Mock(side_effect=[io.BytesIO(json.dumps(x).encode()) for x in responses])
        rest = DeltaREST(opener=opener)
        self.assertEqual([p.symbol for p in rest.products()], [SYMBOL, "ETHUSD"])
        self.assertIn("after=a%3Db", opener.call_args.args[0].full_url)
        opener.side_effect = urllib.error.HTTPError("", 429, "", {"X-Rate-Limit-Reset": "5000"}, None)
        with self.assertRaisesRegex(DeltaError, "429"):
            rest.products()
        with self.assertRaisesRegex(DeltaError, "cooldown"):
            rest.products()
        self.assertEqual(opener.call_count, 3)

    def test_ws_normalizes_candles_and_scope(self):
        now = (T + 20) * 1_000_000
        msg = {"type": "candlestick_1m", "sy": SYMBOL, "cst": T * 1_000_000, "ts": now - 100,
               "o": 100, "h": 103, "l": 97, "c": "101", "v": "10"}
        c = parse_public(msg, SYMBOL, now)
        self.assertEqual((c.started, c.close, c.volume, c.final, c.event_us), (T, 101, 10, 0, now - 100))
        self.assertIsNone(parse_public({**msg, "sy": "ETHUSD"}, SYMBOL, now))
        self.assertIsNone(parse_public({**msg, "ts": now // 1000}, SYMBOL, now))
        trade = parse_public({"type": "trades", "sy": SYMBOL, "t": now - 5, "ts": now,
                              "p": "100.5", "s": 4, "r": "t"}, SYMBOL, now)
        self.assertEqual(trade.event_us, now - 5)
        self.assertEqual(trade.payload["price"], 100.5)

    def test_book_crc_duplicate_gap_and_resnapshot(self):
        book = OrderBook()
        crc = zlib.crc32(b"101.0:3,102.0:4|100.0:2")
        snapshot = {"seq": 20, "action": "snapshot", "b": [["100.0", "2"]],
                    "a": [["101.0", "3"], ["102.0", "4"]], "cs": crc}
        self.assertTrue(book.apply(snapshot)["checksum_validated"])
        self.assertIsNone(book.apply({"seq": 20, "action": "update"}))
        with self.assertRaisesRegex(BookGap, "sequence gap"):
            book.apply({"seq": 22, "action": "update"})
        self.assertEqual(book.apply({**snapshot, "seq": 30})["sequence"], 30)
        with self.assertRaisesRegex(BookGap, "checksum"):
            book.apply({"seq": 31, "action": "update", "cs": 0})
        self.assertIsNone(book.sequence)

    def test_restart_reconnects_after_transport_failure(self):
        stop = threading.Event()
        delays = []
        sock = Mock()
        db = Mock()
        original_wait = stop.wait
        stop.wait = lambda value: delays.append(value) or original_wait(0)

        def finish(*args):
            stop.set()

        with patch("websocket.create_connection", side_effect=[websocket.WebSocketException("drop"), sock]) as connect, \
                patch("quant.collector.receive_stream", side_effect=finish), self.assertLogs(log, "WARNING"):
            stream_forever(db, stop, lambda: ".DEXBTUSD", threading.Event())
        self.assertEqual(connect.call_count, 2)
        self.assertEqual(delays[0], 3)
        self.assertIn("spot_price", sock.send.call_args.args[0])

    def test_gap_ranges_are_disjoint_capped_and_include_missing_minutes(self):
        present = [T, T + 120, T + 180]
        self.assertEqual(missing_ranges(T, T + 240, 60, present), [(T + 240, T + 240), (T + 60, T + 60)])
        ranges = missing_ranges(T, T + 1800 * 60, 60, [], budget=2)
        self.assertEqual(len(ranges), 2)
        self.assertEqual(ranges[0][0], ranges[1][1] + 60)
        self.assertTrue(all((end - start) // 60 < 900 for start, end in ranges))
        rest, store = Mock(), Mock()
        store.candles.return_value = [{"started": value} for value in present]
        rest.candles.return_value = []
        backfill(rest, store, 1, T + 300, threading.Event())
        self.assertIn((SYMBOL, "1m", T + 240, T + 240, T + 300), [call.args for call in rest.candles.call_args_list])


class QuantMathTests(unittest.TestCase):
    def test_indicator_warmup_and_reference_values(self):
        close = np.arange(1, 60, dtype=float)
        self.assertTrue(np.isnan(ema(close, 3)[1]))
        np.testing.assert_allclose(sma(close, 3)[2:5], [2, 3, 4])
        np.testing.assert_allclose(ema(close, 3)[2:5], [2, 3, 4])
        self.assertEqual(rsi(close, 14)[14], 100)
        self.assertEqual(rsi(np.ones(30), 14)[14], 50)
        upper, lower = close + 1, close - 1
        self.assertEqual(atr(upper, lower, close)[14], 2)
        self.assertEqual(adx(upper, lower, close)[27], 100)
        lo, center, hi = bollinger(close, 3)
        self.assertAlmostEqual(hi[2] - center[2], 2 * math.sqrt(2 / 3))
        self.assertAlmostEqual(center[2] - lo[2], 2 * math.sqrt(2 / 3))
        self.assertAlmostEqual(stochastic(upper, lower, close, 3)[0][2], 75)

    def test_aggregation_keeps_complete_utc_intervals_and_calendar_months(self):
        rows = [row(T + i * 60) for i in range(5)]
        self.assertEqual(aggregate(rows, "1m", "5m", T + 4 * 60), [])
        self.assertEqual(aggregate(rows[:-1], "1m", "5m", T + 5 * 60), [])
        bar = aggregate(rows, "1m", "5m", T + 5 * 60)[0]
        self.assertEqual((bar["volume"], bar["ended"]), (20, T + 5 * 60))
        feb = int(datetime(2024, 2, 29, tzinfo=timezone.utc).timestamp())
        start = bucket_start(feb, "1M")
        self.assertEqual(bucket_end(start, "1M") - start, 29 * 86_400)
        self.assertEqual(datetime.fromtimestamp(bucket_start(T, "1w"), timezone.utc).weekday(), 0)

    def test_features_invariant_to_future_rows_and_reset_after_gaps(self):
        rows = []
        for i in range(770):
            c = 100 + i * 0.01 + math.sin(i * 0.17)
            rows.append(row(T + 60 * i, c, c + 0.6, c - 0.6, c, 3 + i % 11))
        finite = list(snapshots(rows[:725]))
        self.assertGreater(len(finite), 0)
        last = finite[-1]
        later = list(snapshots(rows))
        comparison = next(item for item in later if item.as_of == last.as_of)
        self.assertEqual(last.values, comparison.values)
        self.assertEqual(last.as_of, rows[724]["started"] + 60)
        split = list(snapshots(rows[:724] + rows[725:]))
        self.assertLess(split[-1].as_of, rows[725]["started"])

    def test_directional_barriers_conservative_gap_and_finer_ordering(self):
        long = Barrier("long", 100, 102, 98)
        a = row(T, 100, 103, 97, 101)
        self.assertEqual(resolve(long, [a], T, 1), ("stop", 98, True, T + 60))
        finer = [row(T + i * 5, 100, 101, 99, 100) for i in range(12)]
        finer[1]["high"] = 103
        self.assertEqual(resolve(long, [a], T, 1, lambda _: finer), ("target", 102, False, T + 10))
        self.assertEqual(resolve(long, [row(T, 95, 100, 94, 98)], T, 1)[1], 95)
        short = Barrier("short", 100, 97, 102)
        self.assertEqual(resolve(short, [row(T, 100, 101, 96, 98)], T, 1)[0], "target")
        self.assertIsNone(resolve(short, [row(T + 60)], T, 1))

    def test_expected_value_and_cost_applied_once(self):
        end = T + 5 * 60
        cost = estimated_cost(T, end, fee=0.001, spread=0.002, slippage=0.003)
        self.assertAlmostEqual(cost, 0.01)
        p = [0.5, 0.2, 0.3]
        ev = expected_value(p, Barrier("long", 100, 110, 95), 0.02, cost)
        self.assertAlmostEqual(ev, 0.5 * 0.1 - 0.2 * 0.05 + 0.3 * 0.02 - cost)
        with self.assertRaises(ValueError):
            expected_value([0.5, 0.2, 0.4], barriers("long", 100, 0.01), 0, 0)

    def test_probability_calibration_and_purged_walk_forward(self):
        y = [0, 1, 2, 0, 1, 2]
        logits = [[8, 0, -1], [8, 0, -1], [-1, 0, 8]] * 2
        value = calibrate(logits, y)
        self.assertGreater(value, 1)
        self.assertTrue(np.allclose(softmax(logits, value).sum(axis=1), 1))
        snapshot = Snapshot(T, T - 60, T - 60, 100, dict.fromkeys(FEATURES, 0), "sideways", 0.8)
        samples = [Sample(snapshot, Barrier("long", 100, 105, 98), T + 60 * i, T + 60 * i + 300,
                          i % 3, 0.01 if i % 3 == 0 else -0.005, 0.001) for i in range(90)]
        train, cal, test = partitions(samples, 30, 60)
        self.assertLess(max(x.ends for x in train), cal[0].timestamp)
        self.assertLess(max(x.ends for x in cal), test[0].timestamp)
        probs, explanation = infer(artifact(), snapshot)
        self.assertAlmostEqual(sum(probs), 1)
        self.assertEqual(len(explanation), 4)
        report = evaluate(artifact(), test)
        self.assertEqual(report["nonoverlapping_observations"], 6)
        self.assertIn("target_calibration", report["prediction"])
        self.assertFalse(offline_checks(report)["independent_observations"])

    def test_research_math_is_reproducible(self):
        prices = 100 * np.exp(np.arange(8) * 0.03)
        mu, sigma = gaussian_return_mle(prices)
        self.assertAlmostEqual(mu, 0.03)
        self.assertAlmostEqual(sigma, 0)
        np.testing.assert_allclose(gbm_paths(100, mu, 0, 3, 2)[0], prices[1:4])
        values = np.arange(30)
        self.assertEqual(block_bootstrap_mean(values), block_bootstrap_mean(values))
        self.assertIsNone(ou_fit([1, 2, 3, 4]))


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(temp) / "database.sqlite3"
        self.store = Store(path)
        self.config = Config(path, 2, 1, 150, 10_000, 1440)

    def test_candle_priority_database_restart_and_lease(self):
        self.store.write_market([candle(T), candle(T, 0, 102, (T + 61) * 1_000_000), candle(T)])
        copy = Store(self.config.database)
        self.assertEqual(len(copy.candles(SYMBOL)), 1)
        self.assertEqual(copy.candles(SYMBOL, final=False)[0]["close"], 101)
        self.assertTrue(copy.lease("training", "first", T, 60))
        self.assertFalse(copy.lease("training", "second", T + 5, 60))
        self.assertTrue(copy.lease("training", "second", T + 65, 60))
        self.assertEqual(data_quality(copy, T + 400, 150)["data_status"], "stale")

    def test_model_digest_tamper_and_stale_inference(self):
        identifier = self.store.put_model(SYMBOL, "long", 5, "ohlcv-v1", "research-v1", T, T - 120, artifact(), {})
        self.assertEqual(self.store.current_models(SYMBOL)[("long", 5)]["id"], identifier)
        with self.store.connection() as db:
            db.execute("UPDATE models SET artifact='{}'")
        self.assertEqual(self.store.current_models(SYMBOL), {})
        self.assertEqual(publish_shadow(self.store, self.config, T + 400), 0)
        self.assertEqual(data_quality(self.store, T + 400, 150)["health"]["inference"]["status"], "data_stale")

    def test_microstructure_rejects_an_event_received_after_feature_time(self):
        before = (T - 2) * 1_000_000
        late = (T + 1) * 1_000_000
        self.store.write_market(events=[
            Event("ob_l1", SYMBOL, before, before, {"bid": 99, "ask": 101}),
            Event("ob_l1", SYMBOL, before + 1, late, {"bid": 99.9, "ask": 100.1}),
        ])
        features = observed_market_features(self.store, SYMBOL, T)
        self.assertAlmostEqual(features["spread"], 0.02)
        self.assertIsNone(features["book_imbalance"])

    def _prediction(self, identifier, start):
        model = self.store.put_model(SYMBOL, "long", 5, "ohlcv-v1", "research-v1", T, T - 120, artifact(), {})
        values = (identifier, model, SYMBOL, "long", 5, start, start - 40, start + 300, 100, 102, 98,
                  0.7, 0.2, 0.1, 0.01, 0.001, "sideways", 1,
                  encoded({"regime_strength": 0.8, "closed_as_of": start - 60}), "[]")
        with self.store.connection() as db:
            db.execute("INSERT INTO predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", values)

    def test_feedback_and_paper_settle_once_and_preserve_forecast(self):
        start = T + 60
        self._prediction("shadow-a", start)
        self.store.write_market([candle(start + i * 60) for i in range(5)])
        self.assertEqual(collect_feedback(self.store, self.config, start + 90), 0)
        self.assertEqual(paper_view(self.store, 10_000)["positions"][0]["status"], "open")
        self.assertEqual(collect_feedback(self.store, self.config, start + 301), 1)
        self.assertEqual(collect_feedback(self.store, self.config, start + 320), 0)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT p_target FROM predictions").fetchone()[0], 0.7)
            outcome = db.execute("SELECT outcome,brier FROM outcomes").fetchone()
            with self.assertRaisesRegex(sqlite3.IntegrityError, "immutable"):
                db.execute("UPDATE predictions SET p_target=0.8,p_stop=0.1")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "immutable"):
                db.execute("DELETE FROM outcomes")
        self.assertEqual(outcome["outcome"], "target")
        self.assertAlmostEqual(outcome["brier"], 0.14)
        paper = paper_view(self.store, 10_000)
        self.assertEqual(paper["closed_trades"], 1)
        self.assertGreater(paper["net_pnl"], 0)

    def test_missing_outcome_is_unscored_and_does_not_invent_pnl(self):
        start = T + 60
        self._prediction("shadow-gap", start)
        self.store.write_market([candle(start)])
        collect_feedback(self.store, self.config, start + 90)
        collect_feedback(self.store, self.config, start + 2400)
        self.assertEqual(paper_view(self.store, 10_000)["positions"][0]["status"], "void")
        with self.store.connection() as db:
            outcome = db.execute("SELECT outcome,brier,net_return FROM outcomes").fetchone()
        self.assertEqual(tuple(outcome), ("data_gap", None, None))

    def test_ambiguous_outcome_ingests_and_uses_confirmed_finer_bars(self):
        start = T + 60
        self._prediction("shadow-fine", start)
        ambiguous = Candle(SYMBOL, "1m", start, 100, 103, 95, 101, 4, "rest", 1,
                           (start + 60) * 1_000_000, (start + 60) * 1_000_000)
        self.store.write_market([ambiguous, *[candle(start + i * 60) for i in range(1, 5)]])
        rest = Mock()
        rest.candles.return_value = [
            Candle(SYMBOL, "5s", start + 5 * i, 100, 103 if i == 1 else 101,
                   95 if i == 2 else 99, 100, 1, "rest", 1, (start + 60) * 1_000_000,
                   (start + 60) * 1_000_000) for i in range(12)
        ]
        collect_feedback(self.store, self.config, start + 301, rest)
        self.assertEqual(len(self.store.candles(SYMBOL, "5s")), 12)
        with self.store.connection() as db:
            outcome = db.execute("SELECT outcome,exited FROM outcomes").fetchone()
        self.assertEqual(tuple(outcome), ("target", start + 10))

    def test_http_serves_static_and_read_only_api(self):
        handler = partial(Handler, store=self.store, config=self.config)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            run = threading.Thread(target=server.serve_forever, daemon=True)
            run.start()
            root = "http://127.0.0.1:" + str(server.server_port)
            try:
                with urllib.request.urlopen(root + "/") as response:
                    self.assertIn(b"Quant AI Signals", response.read())
                with urllib.request.urlopen(root + "/api/quant/v1/health") as response:
                    self.assertEqual(json.load(response)["status"], "MODEL NOT READY")
                    self.assertEqual(response.headers["Cache-Control"], "no-store")
                with urllib.request.urlopen(root + "/api/quant/v1/signals?symbol=ETHUSD") as response:
                    self.assertEqual(json.load(response)["signals"], [])
                with self.assertRaises(urllib.error.HTTPError) as invalid:
                    urllib.request.urlopen(root + "/api/quant/v1/signals?symbol=%2F")
                self.assertEqual(invalid.exception.code, 400)
                request = urllib.request.Request(root + "/api/quant/v1/health", method="POST", data=b"{}")
                with self.assertRaises(urllib.error.HTTPError) as rejected:
                    urllib.request.urlopen(request)
                self.assertEqual(rejected.exception.code, 501)
            finally:
                server.shutdown()
                run.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
