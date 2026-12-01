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
            if not symbol.startswith("FUNDING:"):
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
