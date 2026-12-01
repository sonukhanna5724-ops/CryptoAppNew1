"""Regression checks for the independent Long Only terminal workspace."""
import json
import os
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit
import unittest

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("CRYPTOAPP_TEST_URL", "http://127.0.0.1:8060")
STEP = 180
NATIVE = {"1m": 60, "3m": 180, "5m": 300}


def product(symbol, asset, initial=1):
    return {"symbol": symbol, "state": "live", "contract_type": "perpetual_futures",
            "underlying_asset": {"symbol": asset, "name": asset},
            "tick_size": ".01", "trading_status": "operational", "maintenance_margin": ".25",
            "initial_margin": initial, "position_size_limit": 50000, "max_leverage_notional": 100000,
            "launch_time": "2023-01-01T00:00:00Z", "contract_unit_currency": asset,
            "notional_type": "vanilla", "contract_value": ".001", "taker_commission_rate": ".0005",
            "quoting_asset": {"symbol": "USD"}, "settling_asset": {"symbol": "USD"},
            "product_specs": {"rate_exchange_interval": 28800}}


class LongOnlyBrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch(executable_path=os.environ.get("CRYPTOAPP_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 900, "height": 950})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.now = 1796558400 // 180 * 180 + 95
        self.changed = {}
        self.funding_rates, self.funding_unavailable = {}, False
        self.commands, self.sockets, self.errors = [], [], []
        self.page.clock.install(time=self.dt())
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        self.context.route("https://api.india.delta.exchange/v2/**", self.rest)
        self.page.route_web_socket("wss://public-socket.india.delta.exchange/", self.websocket)

    def dt(self):
        return datetime.fromtimestamp(self.now, timezone.utc)

    def websocket(self, route):
        self.sockets.append(route)
        route.on_message(lambda message: self.commands.append(json.loads(message)))

    def rest(self, route):
        url = urlsplit(route.request.url)
        params = parse_qs(url.query)
        if url.path == "/v2/products":
            result = [product("BTCUSD", "BTC"), product("ETHUSD", "ETH"), product("AVAXUSD", "AVAX", 10)]
        elif url.path == "/v2/settings":
            result = {"server_time": self.now * 1_000_000, "fiat_to_usd": {"asset_to_fiat_value": 85}}
        elif url.path == "/v2/history/candles":
            symbol, label = params["symbol"][0], params["resolution"][0]
            start, end = int(params["start"][0]), int(params["end"][0])
            step = NATIVE.get(label, 3600)
            result = []
            if symbol.startswith("FUNDING:"):
                if self.funding_unavailable:
                    route.fulfill(status=503, json={"success": False}, headers={"Access-Control-Allow-Origin": "*"})
                    return
                for (instrument, settled_at), percent in self.funding_rates.items():
                    ts = settled_at - 3600
                    if instrument == symbol and start <= ts <= min(end, self.now):
                        result.append(dict(time=ts, open=percent, high=percent, low=percent, close=percent, volume=None))
            else:
                for ts in range((start + step - 1) // step * step, min(end, self.now) + 1, step):
                    close, low, *high = self.changed.get((symbol, label, ts), (100, 99.6))
                    result.append({"time": ts, "open": 100, "high": high[0] if high else max(100.4, close), "low": low,
                                   "close": close, "volume": 40})
        elif url.path.startswith("/v2/l2orderbook/"):
            result = {"buy": [{"price": "99.99", "size": 3000}], "sell": [{"price": "100.01", "size": 3000}]}
        elif url.path == "/v2/tickers":
            result = [self.quote(s) for s in ("BTCUSD", "ETHUSD", "AVAXUSD")]
        elif url.path.startswith("/v2/tickers/"):
            result = self.quote(url.path.rsplit("/", 1)[-1])
        else:
            result = []
        route.fulfill(json={"success": True, "result": result, "meta": None},
                      headers={"Access-Control-Allow-Origin": "*"})

    def quote(self, symbol, price=100):
        return {"symbol": symbol, "close": price, "open": 100, "volume": 40, "funding_rate": "0",
                "turnover_usd": 1000000, "timestamp": self.now * 1_000_000,
                "quotes": {"best_bid": price - .01, "best_ask": price + .01}}

    def emit(self, symbol, price, ask=None):
        self.sockets[-1].send(json.dumps({"type": "ticker", "sy": symbol, "ts": self.now * 1_000_000,
                                        "d": [{"s": symbol, "q": [ask if ask is not None else price + .01, 100, price - .01, 110],
                                               "ohlc": [100, 104, 94, price], "m": price}]}))

    def open_long(self):
        self.page.goto(BASE, wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        expect(self.page.locator("#longMarketCount")).to_contain_text("2 eligible of 3 live futures")

    def saved_paper(self, direction=1):
        return self.page.evaluate("""async side => {
            const store = (await import('/long-only/store.mjs')).storageFor(side);
            return { book: await store.read('state', 'paper'), runs: await store.runs() };
        }""", direction)

    def close_candle(self, signals):
        boundary = (self.now // STEP + 1) * STEP
        for symbol, close in signals.items():
            self.changed[(symbol, "3m", boundary - STEP)] = (close, min(99.6, close))
        self.now = boundary + 6
        self.page.clock.set_system_time(self.dt())
        for symbol in signals:
            self.emit(symbol, 100)

    def confirm_restart(self):
        self.page.locator("#longRestart").click()
        self.page.get_by_role("button", name="Confirm Restart", exact=True).click()

    def test_restart_archives_both_pnl_outcomes_and_resets_the_portfolio(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.open_long()
        self.page.evaluate("""async at => {
            const { createBook, enter, exit } = await import('/long-only/portfolio.mjs');
            const { marketCatalog } = await import('/algo/wire.mjs');
            const { futures } = await import('/long-only/data.mjs');
            const store = (await import('/long-only/store.mjs')).storageFor(1);
            const book = createBook({ capital: 150000, baseMargin: 600, maxLevel: 3, drawdownLimit: 20 }, 'Paper', 'prior-session');
            const spec = futures(marketCatalog, at).find(p => p.symbol === 'BTCUSD');
            book.start = at - 1200;
            for (const time of [at - 900, at - 720]) {
                if (!enter(book, spec, { time, atr: 1, qualified: true, direction: 1 }, time, { reference: 100 }, 85).position) {
                    throw Error('Invalid paper journal fixture');
                }
                exit(book, spec.symbol, 98, time + 3, 'ATR trailing stop', { isQuote: true });
            }
            await store.configureBook(book);
        }""", self.now)
        self.page.locator("#longStart").click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed")
        self.short_workspace()
        self.page.locator("#shortStart").click()
        expect(self.page.locator("#shortStatus")).to_contain_text("Running · Watching closed")
        short = self.saved_paper(-1)
        expect(self.page.locator("#shortRestart")).to_have_count(0)
        self.page.locator("#longWorkspace").click()
        self.close_candle({"BTCUSD": 103, "ETHUSD": 103})
        expect(self.page.locator("#longMetrics")).to_contain_text("2 / 10")
        before = self.saved_paper()["book"]
        self.assertEqual(before["level"], 1)
        self.assertTrue(all(p["margin"] == 1200 for p in before["positions"].values()))

        self.page.locator("#longRestart").click()
        dialog = self.page.get_by_role("dialog", name="Restart Long Only Strategy?")
        expect(dialog).to_contain_text("₹1,00,000 capital and ₹400 initial margin")
        self.assertLessEqual(dialog.evaluate("node => node.getBoundingClientRect().width"), 390)
        dialog.get_by_role("button", name="Cancel", exact=True).click()
        expect(dialog).not_to_be_visible()
        self.assertEqual(self.saved_paper()["book"]["id"], before["id"])

        self.now += 3
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 99)
        self.emit("ETHUSD", 101)
        expect(self.page.locator("#longPositions")).to_contain_text("100.99")
        self.confirm_restart()
        expect(self.page.locator("#longMetrics")).to_contain_text("0 / 10")
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed")
        expect(self.page.locator("#longTrades")).to_contain_text("No completed trades")
        saved = self.saved_paper()
        new, archive = saved["book"], saved["runs"][0]
        self.assertNotEqual(new["id"], before["id"])
        self.assertEqual((new["config"]["capital"], new["config"]["baseMargin"]), (100000, 400))
        self.assertEqual((new["config"]["maxLevel"], new["config"]["drawdownLimit"]), (3, 20))
        self.assertEqual([new[k] for k in ("realized", "maxDrawdown", "fees", "level", "streak")], [0] * 5)
        self.assertEqual((new["trades"], new["positions"], new["consumed"], new["lifecycle"]), ([], {}, {}, "running"))
        self.assertTrue(all(row["equity"] == 100000 and row["drawdown"] == 0 for row in new["curve"]))
        self.assertEqual((archive["id"], archive["start"], archive["end"]), (before["id"], before["start"], new["start"]))
        self.assertLess(archive["realized"], 0)
        self.assertEqual(len(archive["trades"]), 4)
        exits = archive["trades"][-2:]
        self.assertTrue(all(t["reason"] == "Strategy restart" and t["fees"] > 0 and t["gst"] > 0 for t in exits))
        self.assertLess(exits[0]["net"], 0)
        self.assertGreater(exits[1]["net"], 0)
        self.assertEqual(self.saved_paper(-1)["book"]["id"], short["book"]["id"])
        self.assertEqual(len(self.saved_paper(-1)["runs"]), len(short["runs"]))
        self.assertEqual(len(self.sockets), 1)

        self.page.get_by_text("Trading Session History", exact=True).click()
        expect(self.page.locator("#longSessions")).to_contain_text(archive["id"])
        self.page.get_by_role("button", name="View session report").click()
        expect(self.page.locator("#longTrades")).to_contain_text("Strategy restart")
        self.page.locator("#longReport").select_option("active")
        self.close_candle({"BTCUSD": 96, "ETHUSD": 96})
        expect(self.page.locator("#longMarkets")).to_contain_text("Bearish")
        self.close_candle({"BTCUSD": 104})
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD", timeout=12000)
        self.now += 3
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 106)
        expect(self.page.locator("#longPositions")).to_contain_text("105.99")
        self.confirm_restart()
        expect(self.page.locator("#longPositions")).to_contain_text("No open paper positions")
        saved = self.saved_paper()
        self.assertEqual(len(saved["runs"]), 2)
        self.assertGreater(next(b["realized"] for b in saved["runs"] if b["id"] == new["id"]), 0)
        self.page.reload(wait_until="domcontentloaded")
        self.page.locator("#longWorkspace").click()
        self.page.get_by_text("Trading Session History", exact=True).click()
        expect(self.page.locator("#longSessions tbody tr")).to_have_count(2)
        expect(self.page.locator("#longTrades")).to_contain_text("No completed trades")
        self.assertEqual(self.saved_paper()["book"]["id"], saved["book"]["id"])
        self.assertEqual(self.errors, [])

    def test_restart_cancels_inflight_entry_and_ignores_the_old_crossover(self):
        self.open_long()
        self.page.locator("#longStart").click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed")
        pattern = "https://api.india.delta.exchange/v2/l2orderbook/BTCUSD?*"
        self.page.route(pattern, lambda route: None)
        with self.page.expect_request(pattern):
            self.close_candle({"BTCUSD": 103})
        self.confirm_restart()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        saved = self.saved_paper()
        self.assertEqual(len(saved["runs"]), 1)
        self.assertEqual(saved["runs"][0]["trades"], [])
        self.assertEqual(saved["book"]["positions"], {})
        self.page.unroute(pattern)
        self.emit("BTCUSD", 102)
        self.page.clock.run_for(1800)
        expect(self.page.locator("#longPositions")).to_contain_text("No open paper positions")
        self.assertFalse(self.saved_paper()["book"]["consumed"])
        self.assertEqual(len(self.sockets), 1)
        self.assertEqual(self.errors, [])

    def test_restart_archives_open_and_closed_trades_with_pending_funding(self):
        interval = 28800
        latest = self.now // interval * interval
        self.now = latest + 95
        self.page.clock.set_system_time(self.dt())
        self.funding_unavailable = True
        self.open_long()
        self.page.evaluate("""async ({ latest, interval }) => {
            const { createBook, enter, exit, applyFunding } = await import('/long-only/portfolio.mjs');
            const { marketCatalog } = await import('/algo/wire.mjs');
            const { futures } = await import('/long-only/data.mjs');
            const store = (await import('/long-only/store.mjs')).storageFor(1);
            const book = createBook({ capital: 150000, baseMargin: 600, maxLevel: 3 }, 'Paper', 'funding-archive');
            const btcTime = latest - interval * 2 - 180;
            const ethTime = latest - interval - 180;
            book.start = btcTime - 180;
            for (const [symbol, time] of [['BTCUSD', btcTime], ['ETHUSD', ethTime]]) {
                const spec = futures(marketCatalog, time).find((item) => item.symbol === symbol);
                const result = enter(book, spec, { time, atr: 1, qualified: true, direction: 1 }, time, { reference: 100 }, 85);
                if (!result.position) throw Error(symbol + ': ' + result.reason);
                if (symbol === 'BTCUSD') applyFunding(book, symbol, latest - interval * 2, .001, 100, latest);
            }
            exit(book, 'ETHUSD', 99, latest - interval + 60, 'Manual emergency exit', { isQuote: true });
            await store.configureBook(book);
        }""", {"latest": latest, "interval": interval})
        self.page.locator("#longStart").click()
        expect(self.page.locator("#longStatus")).to_contain_text("Waiting for market recovery", timeout=15000)
        self.emit("BTCUSD", 101)
        expect(self.page.locator("#longMarkets")).to_contain_text("101")
        old = self.saved_paper()["book"]
        self.assertGreater(old["funding"], 0)
        self.assertEqual(old["fundingGaps"], 1)
        self.confirm_restart()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed", timeout=15000)
        expect(self.page.locator("#longMetrics")).to_contain_text("0 / 10")
        saved = self.saved_paper()
        current, archive = saved["book"], saved["runs"][0]
        self.assertNotEqual(current["id"], old["id"])
        self.assertEqual((current["config"]["capital"], current["config"]["baseMargin"]), (100000, 400))
        self.assertEqual([current[k] for k in ("funding", "fundingGaps", "realized", "fees", "level", "streak")], [0] * 6)
        self.assertEqual((current["positions"], current["trades"], current["consumed"]), ({}, [], {}))
        self.assertEqual((archive["id"], archive["funding"], archive["fundingGaps"], archive["positions"]),
                         (old["id"], old["funding"], 2, {}))
        eth, btc = archive["trades"]
        self.assertEqual((btc["symbol"], btc["reason"], btc["exit"]), ("BTCUSD", "Strategy restart", 100.95))
        self.assertEqual((eth["pendingFunding"], btc["pendingFunding"]), ([latest - interval], [latest - interval, latest]))
        self.assertEqual((eth["net"], btc["net"]), (None, None))
        self.assertGreater(btc["fees"], 0)
        self.assertEqual(len(self.sockets), 1)

        self.page.get_by_text("Trading Session History", exact=True).click()
        history = self.page.locator("#longSessions")
        expect(history).to_contain_text("Pending funding")
        expect(history).to_contain_text("Funding data was unavailable")
        self.funding_unavailable = False
        self.funding_rates[("FUNDING:BTCUSD", latest)] = .2
        history.get_by_role("button", name="Reconcile funding", exact=True).click()
        expect(history).to_contain_text("Some funding is still pending")
        partial = self.saved_paper()["runs"][0]
        self.assertEqual(partial["trades"][1]["pendingFunding"], [latest - interval])
        self.assertAlmostEqual(partial["funding"], archive["funding"] + .002 * 100 * btc["units"])
        self.assertEqual(partial["trades"][1]["net"], None)

        self.page.reload(wait_until="domcontentloaded")
        self.page.locator("#longWorkspace").click()
        self.page.get_by_text("Trading Session History", exact=True).click()
        self.funding_rates[("FUNDING:BTCUSD", latest - interval)] = .1
        self.funding_rates[("FUNDING:ETHUSD", latest - interval)] = -.1
        history.get_by_role("button", name="Reconcile funding", exact=True).click()
        expect(history).to_contain_text("Archived funding reconciled")
        reconciled = self.saved_paper()
        final = reconciled["runs"][0]
        self.assertEqual(final["fundingGaps"], 0)
        self.assertTrue(all(not t["pendingFunding"] and t["net"] is not None for t in final["trades"]))
        self.assertAlmostEqual(final["funding"], partial["funding"] + .001 * 100 * (btc["units"] - eth["units"]))
        self.assertEqual(reconciled["book"]["id"], current["id"])
        self.assertEqual([reconciled["book"][k] for k in ("funding", "realized", "level", "streak")], [0] * 4)
        self.assertEqual(self.errors, [])

    def test_restart_failure_keeps_both_positions_and_pauses_entries(self):
        self.open_long()
        self.page.locator("#longStart").click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed")
        self.close_candle({"BTCUSD": 103, "ETHUSD": 103})
        expect(self.page.locator("#longMetrics")).to_contain_text("2 / 10")
        before = self.saved_paper()["book"]
        self.now += 25
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 100)
        self.confirm_restart()
        expect(self.page.locator("#longStatus")).to_contain_text("No fresh executable bid for ETHUSD")
        expect(self.page.locator("#longStatus")).to_contain_text("New entries remain paused")
        saved = self.saved_paper()
        self.assertEqual((saved["book"]["id"], saved["book"]["lifecycle"], saved["runs"]), (before["id"], "paused", []))
        self.assertEqual(set(saved["book"]["positions"]), {"BTCUSD", "ETHUSD"})
        self.assertEqual(saved["book"]["trades"], [])

        self.emit("ETHUSD", 100)
        self.page.evaluate("""() => {
            const add = IDBObjectStore.prototype.add;
            IDBObjectStore.prototype.add = function (...args) {
                if (this.name === 'runs') throw new Error('Archive storage failure');
                return add.apply(this, args);
            };
        }""")
        self.confirm_restart()
        expect(self.page.locator("#longStatus")).to_contain_text("Archive storage failure")
        expect(self.page.locator("#longMetrics")).to_contain_text("2 / 10")
        self.assertEqual(self.saved_paper()["book"]["id"], before["id"])
        self.assertEqual(self.saved_paper()["runs"], [])
        self.now += 2
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 94)
        expect(self.page.locator("#longTrades")).to_contain_text("ATR trailing stop")
        self.assertEqual(self.errors, [])

    def test_live_crossover_brackets_restore_on_reload_and_protect_after_pause(self):
        self.open_long()
        expect(self.page.locator("#longMarkets")).to_contain_text("20× leverage unavailable")
        self.page.get_by_role("button", name="Start strategy", exact=True).click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        self.assertEqual(len(self.sockets), 1)
        subscribed = {symbol for cmd in self.commands if cmd["type"] == "subscribe" for c in cmd["payload"]["channels"]
                      if c["name"] == "ticker" for symbol in c["symbols"]}
        self.assertEqual(subscribed, {"BTCUSD", "ETHUSD"})
        boundary = (self.now // STEP + 1) * STEP
        self.changed[("BTCUSD", "3m", boundary - STEP)] = (103, 99.6)
        self.now = boundary + 6
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 100)
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD", timeout=10000)
        expect(self.page.locator("#longMetrics")).to_contain_text("1 / 10")
        self.page.reload(wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD")
        expect(self.page.locator("#longStatus")).to_contain_text("New entries paused", timeout=12000)
        self.now += 7
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 95)
        expect(self.page.locator("#longTrades")).to_contain_text("ATR trailing stop", timeout=12000)
        self.emit("BTCUSD", 94)
        expect(self.page.locator("#longTrades tbody tr")).to_have_count(1)
        expect(self.page.locator("#longPositions")).to_contain_text("No open paper positions")
        expect(self.page.locator("#longMetrics")).to_contain_text("0 / 10")
        with self.page.expect_download() as result:
            self.page.get_by_role("button", name="Export journal CSV").click()
        self.assertEqual(result.value.suggested_filename, "long-only-journal.csv")
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        expect(self.page.get_by_role("heading", name="EMA 7-12-30 Crossover")).to_be_visible()
        expect(self.page.locator("#longWorkspacePane")).to_be_hidden()
        self.assertEqual(self.errors, [])

    def test_real_worker_backtest_saves_a_report_that_can_be_reopened(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        boundary = self.now // STEP * STEP
        self.changed[("BTCUSD", "3m", boundary - 3 * STEP)] = (102, 99.6)
        self.changed[("BTCUSD", "3m", boundary - 2 * STEP)] = (100, 97)
        self.open_long()
        shown = self.dt().date().isoformat()
        form = self.page.locator("#longBacktest")
        form.get_by_label("Start date (IST)").fill(shown)
        form.get_by_label("End date (IST)").fill(shown)
        form.get_by_label("Symbols (blank means all eligible)").fill("BTCUSD")
        self.page.locator("#longRun").click()
        expect(self.page.locator("#longBacktestStatus")).to_contain_text("Backtest complete · 1 closed trades", timeout=25000)
        expect(self.page.locator("#longTrades")).to_contain_text("ATR trailing stop")
        self.page.reload(wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        self.page.locator("#longReport").select_option(label=self.page.locator("#longReport option").nth(1).inner_text())
        expect(self.page.locator("#longTrades")).to_contain_text("ATR trailing stop")
        self.assertLessEqual(self.page.locator("body").evaluate("body => body.scrollWidth"), 390)
        self.assertEqual(self.errors, [])

    def test_reconnection_reconciles_a_missed_stop_without_opening_from_offline_signals(self):
        self.open_long()
        self.page.get_by_role("button", name="Start strategy", exact=True).click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        boundary = (self.now // STEP + 1) * STEP
        self.changed[("BTCUSD", "3m", boundary - STEP)] = (103, 99.6)
        self.now = boundary + 6
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 100)
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD", timeout=10000)
        self.changed[("BTCUSD", "1m", boundary + 60)] = (100, 96)
        self.now = boundary + 124
        self.page.clock.set_system_time(self.dt())
        self.sockets[-1].close(code=1001, reason="Fixture disconnect")
        expect(self.page.locator("#longTrades")).to_contain_text("ATR trailing stop · reconstructed", timeout=20000)
        expect(self.page.locator("#longTrades tbody tr")).to_have_count(1)
        expect(self.page.locator("#longPositions")).to_contain_text("No open paper positions")
        self.assertGreaterEqual(len(self.sockets), 2)
        self.assertEqual(self.errors, [])

    def short_workspace(self):
        self.page.get_by_role("button", name="Short Only Algo Trading", exact=True).click()
        expect(self.page.get_by_role("heading", name="Short Only Algo Trading", exact=True)).to_be_visible()
        expect(self.page.locator("#longWorkspacePane")).to_be_hidden()

    def test_short_and_long_restore_independently_and_share_a_single_socket(self):
        self.open_long()
        self.page.locator("#longStart").click()
        expect(self.page.locator("#longStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        self.short_workspace()
        self.page.locator("#shortStart").click()
        expect(self.page.locator("#shortStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        self.assertEqual(len(self.sockets), 1)
        subscribe_eth_count = sum("ETHUSD" in c["symbols"] for cmd in self.commands if cmd["type"] == "subscribe"
                                  for c in cmd["payload"]["channels"] if c["name"] == "ticker")
        self.assertEqual(subscribe_eth_count, 1)

        boundary = (self.now // STEP + 1) * STEP
        self.changed[("BTCUSD", "3m", boundary - STEP)] = (103, 99.6)
        self.changed[("ETHUSD", "3m", boundary - STEP)] = (97, 96.7)
        self.now = boundary + 6
        self.page.clock.set_system_time(self.dt())
        self.emit("BTCUSD", 100)
        self.emit("ETHUSD", 100)
        expect(self.page.locator("#shortPositions")).to_contain_text("ETHUSD", timeout=10000)
        expect(self.page.locator("#shortPositions")).not_to_contain_text("BTCUSD")
        expect(self.page.locator("#shortMetrics")).to_contain_text("Margin per new short")
        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD", timeout=10000)
        expect(self.page.locator("#longPositions")).not_to_contain_text("ETHUSD")

        self.page.reload(wait_until="domcontentloaded")
        self.short_workspace()
        expect(self.page.locator("#shortPositions")).to_contain_text("ETHUSD")
        expect(self.page.locator("#shortStatus")).to_contain_text("New entries paused", timeout=15000)
        self.now += 7
        self.page.clock.set_system_time(self.dt())
        # The buy-to-close ask crosses the stop while the trade price is below it.
        self.emit("ETHUSD", 100, ask=106)
        expect(self.page.locator("#shortTrades")).to_contain_text("ATR trailing stop", timeout=12000)
        expect(self.page.locator("#shortTrades")).to_contain_text("Short")
        self.emit("ETHUSD", 100, ask=107)
        expect(self.page.locator("#shortTrades tbody tr")).to_have_count(1)
        with self.page.expect_download() as result:
            self.page.locator("#shortCsv").click()
        self.assertEqual(result.value.suggested_filename, "short-only-journal.csv")
        self.page.locator("#shortStop").click()
        expect(self.page.locator("#shortStatus")).to_contain_text("Paper strategy stopped")

        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        expect(self.page.locator("#longPositions")).to_contain_text("BTCUSD")
        expect(self.page.locator("#longTrades")).to_contain_text("No completed trades")
        self.assertEqual(self.errors, [])

    def test_short_backtest_uses_candle_high_for_exit_and_saves_a_separate_report(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        boundary = self.now // STEP * STEP
        self.changed[("BTCUSD", "3m", boundary - 3 * STEP)] = (97, 96.7)
        self.changed[("BTCUSD", "3m", boundary - 2 * STEP)] = (100, 99.6, 106)
        self.page.goto(BASE, wait_until="domcontentloaded")
        self.short_workspace()
        expect(self.page.locator("#shortMarketCount")).to_contain_text("2 eligible of 3 live futures")
        day = self.dt().date().isoformat()
        form = self.page.locator("#shortBacktest")
        form.get_by_label("Start date (IST)").fill(day)
        form.get_by_label("End date (IST)").fill(day)
        form.get_by_label("Symbols (blank means all eligible)").fill("BTCUSD")
        self.page.locator("#shortRun").click()
        expect(self.page.locator("#shortBacktestStatus")).to_contain_text("Backtest complete · 1 closed trades", timeout=25000)
        expect(self.page.locator("#shortTrades")).to_contain_text("ATR trailing stop")
        self.page.reload(wait_until="domcontentloaded")
        self.short_workspace()
        self.page.locator("#shortReport").select_option(index=1)
        expect(self.page.locator("#shortTrades")).to_contain_text("Short")
        self.page.get_by_role("button", name="Long Only Algo Trading", exact=True).click()
        expect(self.page.locator("#longReport option")).to_have_count(1)
        self.assertLessEqual(self.page.locator("body").evaluate("body => body.scrollWidth"), 390)
        self.assertEqual(self.errors, [])

    def test_short_reconnect_recovers_an_intraminute_high_through_the_stop(self):
        self.page.goto(BASE, wait_until="domcontentloaded")
        self.short_workspace()
        self.page.locator("#shortStart").click()
        expect(self.page.locator("#shortStatus")).to_contain_text("Running · Watching closed", timeout=12000)
        boundary = (self.now // STEP + 1) * STEP
        self.changed[("ETHUSD", "3m", boundary - STEP)] = (97, 96.7)
        self.now = boundary + 6
        self.page.clock.set_system_time(self.dt())
        self.emit("ETHUSD", 100)
        expect(self.page.locator("#shortPositions")).to_contain_text("ETHUSD", timeout=12000)
        self.changed[("ETHUSD", "1m", boundary + 60)] = (100, 99.6, 106)
        self.now = boundary + 124
        self.page.clock.set_system_time(self.dt())
        self.sockets[-1].close(code=1001, reason="Fixture disconnect")
        expect(self.page.locator("#shortTrades")).to_contain_text("ATR trailing stop · reconstructed", timeout=20000)
        expect(self.page.locator("#shortPositions")).to_contain_text("No open paper positions")
        expect(self.page.locator("#shortTrades tbody tr")).to_have_count(1)
        self.assertGreaterEqual(len(self.sockets), 2)
        self.assertEqual(self.errors, [])
