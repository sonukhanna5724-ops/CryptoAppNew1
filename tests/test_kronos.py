"""Kronos tests use deterministic prices without loading model weights or hitting Delta."""
from dataclasses import replace
from functools import partial
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from kronos_scan.backtest import run
from kronos_scan.market import aggregate, boundary, Candle, clean, Contract, Delta, DeltaError, ticker, UnsupportedResolution
from kronos_scan.research import classify, costs, fit, funding_times, net, summarize, walk_forward, windows
from kronos_scan.scanner import history, Scanner, Settings
from kronos_scan.server import Handler, ThreadingHTTPServer
from kronos_scan.store import Store


UTC = 1796002200


def bars(start, stop, step):
    return [Candle(t, 100, 102, 99, 101, 2) for t in range(start, stop, step)]


class MarketTests(unittest.TestCase):
    def test_closed_grid_deduplicates_and_rejects_conflicting_or_partial_rows(self):
        rows = [vars(bar).copy() for bar in bars(300, 660, 60)]
        received = rows + [rows[0].copy(), {**rows[1], "close": 100}, {**rows[3], "time": 531},
                           {**rows[4], "volume": None}]
        self.assertEqual([x.time for x in clean(received[::-1], 60, 300, 600)], [300, 420, 480, 540])
        self.assertEqual(boundary(605, 300), 300)
        self.assertEqual(boundary(608, 300), 600)

    def test_native_rejection_aggregates_only_complete_utc_candles(self):
        delta = Delta()
        def pages(symbol, frame, start, end):
            if frame == "3m":
                raise UnsupportedResolution("resolution")
            return [vars(bar) for bar in bars(start, end, 60) if bar.time != 240]
        with patch.object(delta, "_pages", side_effect=pages):
            self.assertEqual(delta.candles("BTCUSD", "3m", 0, 360), [Candle(0, 100, 102, 99, 101, 6)])
        self.assertEqual(aggregate(bars(0, 180, 60), 60, 180, 0, 179), [])

    def test_pages_never_request_the_inclusive_end_or_more_than_limit(self):
        delta = Delta()
        with patch.object(delta, "get", return_value={"result": []}) as get:
            list(delta._pages("BTCUSD", "1m", 0, 60 * 1001))
        self.assertEqual([(c.kwargs["start"], c.kwargs["end"]) for c in get.call_args_list], [(0, 59999), (60000, 60059)])

    def test_rate_limit_sets_cooldown_without_sending_another_request(self):
        error = HTTPError("https://api.india.delta.exchange/v2/products", 429, "rate limit", {"Retry-After": "20"}, None)
        delta = Delta()
        with patch("kronos_scan.market.urlopen", side_effect=error) as request:
            for _ in range(2):
                with self.assertRaisesRegex(DeltaError, "cooldown"):
                    delta.get("products")
            self.assertEqual(request.call_count, 1)

    def test_stale_ticker_discards_price_and_spread(self):
        row = {"timestamp": UTC * 1_000_000, "close": 100, "quotes": {"best_bid": 99, "best_ask": 101}}
        self.assertEqual(ticker(row, UTC + 1)["spread"], .02)
        self.assertIsNone(ticker(row, UTC + 91)["price"])


class ResearchTests(unittest.TestCase):
    def test_raw_samples_are_three_exhaustive_outcomes_with_prediction_ranges(self):
        path = lambda close: [[100, 110, 90, 100], [100, 120, 80, close]]
        result = summarize([path(110), path(105), path(90), path(100)], 100, UTC, 60)
        self.assertEqual([result[k] for k in ("upSample", "downSample", "flatSample")], [.5, .25, .25])
        self.assertAlmostEqual(result["expectedReturn"], .0125)
        self.assertAlmostEqual(result["forecastPrice"], 101.25)
        self.assertLess(result["forecast"][-1]["q10"], result["forecast"][-1]["q90"])
        self.assertNotIn("calibrated", result)
        self.assertEqual(classify(result, None, costs(.0005, .001, 0, 0), .6, 0), 0)

    def test_funding_cost_sign_and_trade_decisions(self):
        c = costs(.0005, .001, .0003, .001)
        self.assertAlmostEqual(net(1, .01, c), .0064)
        self.assertAlmostEqual(net(-1, -.01, c), .0084)
        self.assertEqual(list(funding_times(3600, 14400, 3600)), [7200, 10800, 14400])
        self.assertEqual(classify({"tradeReturn": -.01}, [.12, .8, .08], c, .6, .001), -1)

    def test_windows_only_use_prior_candles_and_do_not_overlap_labels(self):
        items = bars(0, 60 * 100, 60)
        items.pop(12)
        splits = list(windows(items, 9, 3, 60, 0))
        self.assertTrue(splits)
        for i, (past, future, start, end) in enumerate(splits):
            self.assertEqual(past[-1].time + 60, start)
            self.assertEqual(future[-1].time + 60, end)
            if i:
                self.assertGreaterEqual(start, splits[i - 1][3])
            self.assertNotIn(720, [c.time for c in past + future])

    def test_walk_forward_uses_prior_calibration_and_keeps_failed_report_inactive(self):
        cs = costs(.001, .001, .001, 0)
        data = [{"through": i * 120, "end": (i + 1) * 120, "actual": i % 2, "upSample": .9 if i % 2 == 0 else .1,
                 "downSample": .1 if i % 2 == 0 else .9, "flatSample": 0, "tradeReturn": .02 if i % 2 == 0 else -.02,
                 "tradeActual": .01 if i % 2 == 0 else -.01, "cost": cs, "decisionCost": cs} for i in range(60)]
        report = walk_forward(data, 60, 1, .6, 0)
        self.assertFalse(report["passed"])
        self.assertEqual(report["folds"][0]["calibrationWindows"], 30)
        self.assertEqual(report["folds"][2]["calibrationWindows"], 50)
        self.assertTrue(all(abs(sum(probs) - 1) < 1e-9 for probs in fit(data)[0]))

    def test_backtest_uses_prior_funding_at_decision_and_realized_rate_only_for_pnl(self):
        with TemporaryDirectory() as directory:
            store = Store(Path(directory) / "test.sqlite")
            delta, model = Mock(), Mock()
            anchor = UTC // 3600 * 3600
            delta.candles.side_effect = lambda symbol, frame, start, end: bars(start, end, 3600)
            delta.funding.return_value = {anchor - 3600: .001, anchor + 7200: .02}
            model.paths.return_value = [[[100, 120, 90, 102], [100, 120, 90, 110]]] * 8
            with patch("kronos_scan.backtest.walk_forward", return_value={}) as evaluate:
                run(delta, store, model, replace(Settings(), lookback=32, samples=8), Contract("BTCUSD", .0005, 3600, True),
                    "1h", 1, anchor, anchor + 7200)
            record = evaluate.call_args.args[0][0]
            self.assertAlmostEqual(record["decisionCost"]["funding"], .001)
            self.assertAlmostEqual(record["cost"]["funding"], .02)


class ServiceTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dbpath = Path(folder.name) / "test.sqlite"
        self.store = Store(self.dbpath)
        self.settings = replace(Settings(), frames=("1m",), horizons=(1,), samples=8, lookback=32)

    def test_cache_hit_and_journal_is_append_only_across_reopen(self):
        delta = Mock()
        delta.candles.side_effect = lambda symbol, frame, start, end: bars(start, end, 60)
        begin, end = UTC - 3 * 60, UTC
        self.assertEqual(len(history(delta, self.store, "BTCUSD", "1m", begin, end)), 3)
        self.assertEqual(len(history(delta, self.store, "BTCUSD", "1m", begin, end)), 3)
        self.assertEqual(delta.candles.call_count, 1)
        profile = self.settings.profile("1m", 1)
        row = {"id": "r", "symbol": "BTCUSD", "profile": profile, "anchor": UTC, "ends": UTC + 120, "signal": "NO TRADE"}
        self.assertTrue(self.store.record(row))
        self.assertFalse(self.store.record({**row, "signal": "BUY"}))
        self.store.resolve("r", {"actualPrice": 102})
        self.store.resolve("r", {"actualPrice": 100})
        value = Store(self.dbpath).journal("BTCUSD", profile)[0]
        self.assertEqual(value, {"prediction": row, "outcome": {"actualPrice": 102}})

    def test_scanner_uses_closed_lookback_recovers_outcome_and_prevents_duplicate_inference(self):
        delta, predictor = Mock(), Mock()
        market = Contract("BTCUSD", .0005, 28800, True)
        delta.products.return_value = {market.symbol: market}
        delta.candles.side_effect = lambda symbol, frame, start, end: bars(start, end, 60)
        predictor.paths.return_value = [[[101, 120, 98, 110], [100, 120, 99, 110]]] * 8
        scanner = Scanner(self.settings, self.store, delta)
        scanner.model = predictor
        def set_cycle(now):
            delta.tickers.return_value = {"BTCUSD": {"time": now, "fresh": True, "price": 101, "spread": .001, "turnover": 2e6, "funding": 0}}
            with patch("kronos_scan.scanner.time.time", return_value=now):
                scanner.cycle("1m", 1)
                return scanner.view("1m", 1)
        view = set_cycle(UTC + 9)
        self.assertEqual(view["markets"][0]["signal"], "NO TRADE")
        self.assertIsNone(view["markets"][0]["calibrated"])
        self.assertEqual(predictor.paths.call_args.args[1][-1].time, UTC - 60)
        set_cycle(UTC + 11)
        self.assertEqual(predictor.paths.call_count, 1)
        set_cycle(UTC + 129)
        self.assertEqual(predictor.paths.call_count, 2)
        self.assertEqual(self.store.journal("BTCUSD", self.settings.profile("1m", 1))[-1]["outcome"]["actualPrice"], 101)

    def test_api_is_read_only_and_whitelists_profiles(self):
        scanner = Scanner(self.settings, self.store)
        handler = partial(Handler, scanner=scanner, directory=str(Path(__file__).resolve().parents[1] / "web"))
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = "http://127.0.0.1:" + str(server.server_port)
                self.assertEqual(json.load(urlopen(url + "/api/kronos/status"))["state"], "loading")
                with urlopen(url + "/kronos/") as response:
                    self.assertIn(b"Kronos AI Scanner", response.read())
                for path, method, code in [("/api/kronos/markets?frame=6h", "GET", 400),
                                           ("/api/kronos/detail?symbol=..%2F", "GET", 400),
                                           ("/api/orders", "GET", 404), ("/api/kronos/markets", "POST", 501)]:
                    with self.assertRaises(HTTPError) as error:
                        urlopen(Request(url + path, method=method))
                    self.assertEqual(error.exception.code, code)
            finally:
                server.shutdown()
                thread.join()
