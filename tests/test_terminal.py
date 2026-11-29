"""Browser regressions using TradingView and deterministic Delta API responses."""
import json
import os
import re
import unittest
from collections import Counter
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("CRYPTOAPP_TEST_URL", "http://127.0.0.1:8060")
DAY = 86_400
SEC = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600,
       "2h": 7200, "4h": 14400, "6h": 21600, "1d": DAY, "1w": 7 * DAY}
FRAMES = {
    "1m": ("1m", 120), "3m": ("3m", 100), "5m": ("5m", 72), "15m": ("15m", 72),
    "30m": ("30m", 96), "1h": ("1h", 72), "2h": ("2h", 96), "4h": ("4h", 96),
    "6h": ("6h", 96), "8h": ("4h", 90), "12h": ("6h", 90), "1D": ("1d", 100),
    "3D": ("1d", 90), "1W": ("1w", 104), "1M": ("1d", 24),
}
PERPETUAL = "perpetual_futures"


def product(symbol, asset, name, tick="0.5", kind=PERPETUAL, state="live"):
    return {"symbol": symbol, "state": state, "contract_type": kind, "underlying_asset": {"symbol": asset, "name": name},
            "description": name + " market", "tick_size": tick, "launch_time": "2020-01-01T00:00:00Z",
            "contract_unit_currency": asset, "quoting_asset": {"symbol": "USD"}, "settling_asset": {"symbol": "USD"},
            "notional_type": "vanilla", "contract_value": ".01", "initial_margin": "5", "position_size_limit": 100000, "max_leverage_notional": "100000",
            "taker_commission_rate": ".0005", "product_specs": {"rate_exchange_interval": 28800}}


class TerminalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=os.environ.get("CRYPTOAPP_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 1280, "height": 900})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.now = int(datetime(2026, 11, 29, 7, 59, 40, tzinfo=timezone.utc).timestamp())
        self.page.clock.install(time=self.date(self.now))
        self.requests = Counter()
        self.history_requests = []
        self.sockets = []
        self.commands = []
        self.hold = set()
        self.held = {}
        self.errors = []
        self.empty = set()
        self.closes = {}
        self.page.on("pageerror", lambda error: self.errors.append(error))
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        self.page.route("https://api.india.delta.exchange/v2/**", self.rest)
        self.page.route_web_socket("wss://public-socket.india.delta.exchange/", self.websocket)

    def tearDown(self):
        self.assertEqual(self.errors, [])

    @staticmethod
    def date(seconds):
        return datetime.fromtimestamp(seconds, timezone.utc)

    def set_time(self, now):
        self.now = now
        self.page.clock.set_system_time(self.date(now))

    def ticker(self, symbol):
        return {"symbol": symbol, "open": 90, "close": 100, "volume": 12345, "turnover_usd": 500000,
                "timestamp": self.now * 1_000_000, "funding_rate": "0.0123", "contract_type": PERPETUAL}

    def rest(self, route):
        url = urlsplit(route.request.url)
        query = parse_qs(url.query)
        if url.path == "/v2/settings":
            self.respond(route, {"fiat_to_usd": {"asset_to_fiat_value": 85}})
        elif url.path == "/v2/history/candles":
            res, symbol = query["resolution"][0], query["symbol"][0]
            self.requests[res, symbol] += 1
            self.history_requests.append((res, symbol, int(query["start"][0]), int(query["end"][0])))
            if (res, symbol) in self.hold:
                self.hold.remove((res, symbol))
                self.held[res, symbol] = route
            else:
                self.history(route)
        elif url.path == "/v2/products":
            cursor = query.get("after", [None])[0]
            self.requests["products", cursor] += 1
            self.assertEqual(query["states"], ["live"])
            if cursor:
                products = [product("SOLUSD", "SOL", "Solana", "0.001"), product("BTC_INR", "BTC", "Bitcoin", kind="spot")]
                self.respond(route, products, after=None)
            else:
                products = [product("BTCUSD", "BTC", "Bitcoin"), product("ETHUSD", "ETH", "Ethereum", "0.01"),
                            product("EXPIRED", "ETH", "Expired", kind="call_options", state="expired")]
                self.respond(route, products, after="market+page")
        elif url.path == "/v2/tickers":
            self.requests["tickers", "bulk"] += 1
            self.respond(route, [self.ticker(s) for s in ("BTCUSD", "ETHUSD", "SOLUSD", "BTC_INR")])
        else:
            symbol = url.path.rsplit("/", 1)[1]
            self.requests["ticker", symbol] += 1
            self.respond(route, self.ticker(symbol) if symbol not in self.empty else None)

    def history(self, route):
        query = parse_qs(urlsplit(route.request.url).query)
        res, sym = query["resolution"][0], query["symbol"][0]
        from_ts, to_ts = int(query["start"][0]), int(query["end"][0])
        step = SEC[res]
        offset = 4 * DAY if res == "1w" else 0
        final = ((to_ts - offset) // step) * step + offset
        rows = []
        for t in range(final, from_ts - 1, -step):
            close = self.closes.get((sym, res, t), 101)
            rows.append({"time": t, "open": 100, "high": max(105, close), "low": min(99, close),
                         "close": close, "volume": 42})
        self.respond(route, [] if sym in self.empty else rows)

    @staticmethod
    def respond(route, data, **meta):
        route.fulfill(json={"success": True, "result": data, "meta": meta}, headers={"Access-Control-Allow-Origin": "*"})

    def websocket(self, socket):
        self.sockets.append(socket)
        socket.on_message(lambda msg: self.commands.append(json.loads(msg)))

    def emit(self, data, symbol="BTCUSD"):
        self.sockets[-1].send(json.dumps({"sy": symbol, **data}))

    def candle(self, res, close, volume=75, revision=1, symbol="BTCUSD"):
        step = SEC[res]
        opening = self.now // step * step
        self.emit({
            "type": "candlestick_" + res, "res": res, "cst": opening * 1_000_000,
            "ts": self.now * 1_000_000 + revision, "o": 100, "h": max(105, close),
            "l": 98, "c": close, "v": volume,
        }, symbol)

    def open_terminal(self, query="", timeframe="5m"):
        self.page.goto(BASE_URL + "/" + query, wait_until="domcontentloaded")
        self.expect_history(timeframe)
        expect(self.page.locator("#tv-attr-logo")).to_be_visible()

    def expect_history(self, label, count=None):
        if count is None:
            count = FRAMES[label][1]
        expect(self.page.locator("#foot")).to_contain_text(f"{count:,} {label} candles · IST")

    def choose(self, label):
        button = self.page.get_by_role("button", name=label, exact=True)
        button.click()
        expect(button).to_have_attribute("aria-pressed", "true")

    def subscribed(self, symbol, channel, action="subscribe"):
        return sum(
            entry["name"] == channel and entry["symbols"] == [symbol]
            for cmd in self.commands if cmd["type"] == action for entry in cmd["payload"]["channels"]
        )

    def test_mobile_catalog_search_switch_and_persistence(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.open_terminal("?symbol=ethusd")
        expect(self.page.locator("#symName")).to_have_text("ETHUSD")
        expect(self.page.locator("#fundingRate")).to_have_text("0.0123%")
        self.page.get_by_role("button", name="Select market").click()
        search = self.page.get_by_role("searchbox", name="Search markets")
        search.fill("solana")
        row = self.page.locator('[data-symbol="SOLUSD"]')
        expect(row).to_contain_text("Solana perpetual")
        expect(row).to_contain_text("100.000")
        expect(row).to_contain_text("+11.11%")
        expect(row).to_contain_text("12.35K")
        self.assertLessEqual(self.page.locator("body").evaluate("el => el.scrollWidth"), 390)
        self.assertEqual(self.requests["products", None], 1)
        self.assertEqual(self.requests["products", "market+page"], 1)
        search.press("Enter")
        expect(self.page.locator("#symName")).to_have_text("SOLUSD")
        self.expect_history("5m")
        self.choose("3m")
        self.expect_history("3m")
        self.assertGreater(self.subscribed("ETHUSD", "ticker", "unsubscribe"), 0)
        self.assertGreater(self.subscribed("SOLUSD", "ticker"), 0)
        self.page.goto(BASE_URL + "/", wait_until="domcontentloaded")
        self.expect_history("3m")
        expect(self.page.locator("#symName")).to_have_text("SOLUSD")
        manifest = self.page.request.get(BASE_URL + "/manifest.webmanifest").json()
        self.assertEqual(manifest["display"], "standalone")
        self.assertTrue(self.page.request.get(BASE_URL + "/" + manifest["icons"][0]["src"]).ok)

    def test_all_timeframes_route_to_supported_sources_and_cache(self):
        self.open_terminal()
        self.assertEqual(self.page.locator("#tf button").count(), len(FRAMES))
        for label, (source, _) in FRAMES.items():
            self.choose(label)
            self.expect_history(label)
            self.assertGreater(self.requests[source, "BTCUSD"], 0)
        self.assertTrue(all(res in SEC for res, _, _, _ in self.history_requests))
        self.choose("4h")
        self.expect_history("4h")
        subscriptions = self.subscribed("BTCUSD", "candlestick_4h")
        requests = self.requests["4h", "BTCUSD"]
        self.choose("8h")
        self.expect_history("8h")
        self.choose("4h")
        self.expect_history("4h")
        self.assertEqual(self.subscribed("BTCUSD", "candlestick_4h"), subscriptions)
        self.assertEqual(self.requests["4h", "BTCUSD"], requests)
        self.assertEqual(self.subscribed("BTCUSD", "ticker"), 1)

    def test_live_aggregated_ohlcv_rollover_and_price_freshness(self):
        self.open_terminal()
        expect(self.page.locator("#priceSource")).to_contain_text("REST snapshot")
        self.choose("8h")
        self.expect_history("8h")
        self.candle("4h", 114, volume=80, revision=2)
        self.candle("4h", 75, volume=1, revision=1)
        ts = self.now * 1_000_000
        self.emit({"type": "trades", "p": "109.5", "t": ts + 5})
        self.emit({"type": "trades", "p": "50", "t": ts + 4})
        self.emit({"type": "ticker", "ts": ts + 6, "d": [{"s": "BTCUSD", "ohlc": [100, 120, 90, 110]}]})
        self.emit({"type": "funding_rate", "ts": ts + 7, "fr": -0.04567})
        expect(self.page.locator("#connText")).to_have_text("Live")
        expect(self.page.locator("#price")).to_have_text("109.5")
        expect(self.page.locator("#priceSource")).to_contain_text("Live trade")
        expect(self.page.locator("#chgPct")).to_have_text("(+10.00%)")
        expect(self.page.locator("#fundingRate")).to_have_text("-0.0457%")
        expect(self.page.locator("#lgC")).to_have_text("114.0")
        expect(self.page.locator("#lgV")).to_have_text("122")
        self.set_time(self.now + 25)
        self.candle("4h", 112, volume=20)
        expect(self.page.locator("#lgC")).to_have_text("112.0")
        expect(self.page.locator("#lgV")).to_have_text("20")
        self.expect_history("8h", 91)
        self.sockets[-1].close()
        expect(self.page.locator("#priceSource")).to_contain_text("Last trade")

    def test_switch_cancels_old_history_and_keeps_new_live_updates(self):
        self.open_terminal()
        self.hold.add(("1m", "BTCUSD"))
        with self.page.expect_request(lambda req: "resolution=1m" in req.url):
            self.choose("1m")
        self.choose("15m")
        self.expect_history("15m")
        self.history(self.held.pop(("1m", "BTCUSD")))
        self.candle("1m", 501)
        expect(self.page.locator("#lgC")).to_have_text("101.0")

        self.set_time(self.now + 21)
        self.hold.add(("15m", "BTCUSD"))
        with self.page.expect_request(lambda req: "resolution=15m" in req.url):
            self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.candle("15m", 120, volume=500)
        expect(self.page.locator("#lgC")).to_have_text("120.0")
        with self.page.expect_response(lambda response: "resolution=15m" in response.url):
            self.history(self.held.pop(("15m", "BTCUSD")))
        expect(self.page.locator("#lgC")).to_have_text("120.0")

    def test_backward_scroll_and_reconnect_repair_history(self):
        self.open_terminal()
        chart = self.page.locator("#chart").bounding_box()
        center_y = chart["y"] + chart["height"] / 2
        self.page.mouse.move(chart["x"] + chart["width"] * 0.25, center_y)
        with self.page.expect_response(lambda response: "resolution=5m" in response.url, timeout=5000):
            self.page.mouse.down()
            self.page.mouse.move(chart["x"] + chart["width"] * 0.7, center_y, steps=10)
            self.page.mouse.up()
        self.expect_history("5m", 144)
        _, _, first_start, _ = self.history_requests[0]
        _, _, _, backfill_end = self.history_requests[1]
        self.assertEqual(first_start, backfill_end + 1)

        self.set_time(self.now + 940)
        with self.page.expect_response(lambda response: "resolution=5m" in response.url):
            self.sockets[-1].close()
        self.expect_history("5m", 148)
        self.assertEqual(len(self.sockets), 2)
        self.assertEqual(self.subscribed("BTCUSD", "candlestick_5m"), 2)
        self.emit({"type": "trades", "p": "107.5", "t": self.now * 1_000_000})
        expect(self.page.locator("#connText")).to_have_text("Live")
        expect(self.page.locator("#price")).to_have_text("107.5")

    def test_empty_market_preserves_selection_and_does_not_claim_live(self):
        self.empty.add("EMPTY")
        self.page.goto(BASE_URL + "/?symbol=EMPTY", wait_until="domcontentloaded")
        expect(self.page.locator("#foot")).to_contain_text("No candles in the loaded range.")
        expect(self.page.locator("#symName")).to_have_text("EMPTY")
        expect(self.page.locator("#price")).to_have_text("—")
        expect(self.page.locator("#connText")).not_to_have_text("Live")
        expect(self.page.get_by_role("button", name="Load earlier candles")).to_be_enabled()

    def test_live_candle_gap_recovers_without_a_socket_reconnect(self):
        self.open_terminal()
        self.set_time(self.now + 640)
        with self.page.expect_response(lambda response: "resolution=5m" in response.url):
            self.candle("5m", 112, volume=300)
        self.expect_history("5m", 75)
        expect(self.page.locator("#lgC")).to_have_text("112.0")
        expect(self.page.locator("#lgV")).to_have_text("300")
        self.assertEqual(len(self.sockets), 1)

    def test_catalog_refreshes_and_heartbeat_does_not_keep_prices_live(self):
        self.page.set_viewport_size({"width": 800, "height": 1024})
        self.open_terminal()
        self.assertLessEqual(self.page.locator("body").evaluate("el => el.scrollWidth"), 800)
        market = self.page.get_by_role("button", name="Select market")
        market.click()
        expect(self.page.locator("#marketStatus")).to_contain_text("4 markets")
        market.click()
        self.emit({"type": "trades", "p": "109.5", "t": self.now * 1_000_000})
        expect(self.page.locator("#connText")).to_have_text("Live")
        self.set_time(self.now + 330)
        self.emit({"type": "heartbeat", "ts_publish": self.now * 1_000_000})
        with self.page.expect_response(lambda response: "/v2/products" in response.url and "&after=" not in response.url):
            self.page.clock.fast_forward(45_000)
        expect(self.page.locator("#priceSource")).to_contain_text(re.compile("Last trade|REST snapshot"))
        expect(self.page.locator("#connText")).not_to_have_text("Live")
        self.assertGreaterEqual(self.requests["products", None], 2)

    def test_time_based_chart_types_reuse_history_and_stream(self):
        self.open_terminal()
        chooser = self.page.get_by_label("Chart type")
        history_count = len(self.history_requests)
        for kind in ("heikin-ashi", "line", "bar", "candlestick"):
            chooser.select_option(kind)
            self.expect_history("5m")
            expect(self.page.locator("#lgV")).to_have_text("42")
        self.assertEqual(history_count, len(self.history_requests))
        self.assertEqual(len(self.sockets), 1)
        chooser.select_option("heikin-ashi")
        expect(self.page.locator("#chartMethod")).to_contain_text("Synthetic Heikin Ashi OHLC")
        self.candle("5m", 125, volume=77)
        expect(self.page.locator("#lgC")).to_have_text("112.0")
        expect(self.page.locator("#lgV")).to_have_text("77")
        chooser.select_option("line")
        expect(self.page.locator("#lgC")).to_have_text("125.0")
        chooser.select_option("bar")
        self.page.reload(wait_until="domcontentloaded")
        self.expect_history("5m")
        expect(chooser).to_have_value("bar")

    def open_settings(self):
        self.page.get_by_role("button", name="Chart settings").click()
        dialog = self.page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        return dialog

    def test_renko_provisional_and_completed_recovery_use_separate_states(self):
        opening = self.now // 300 * 300
        self.closes["BTCUSD", "5m", opening - 600] = 121
        self.closes["BTCUSD", "5m", opening - 300] = 91
        self.open_terminal()
        self.page.get_by_label("Chart type").select_option("renko")
        dialog = self.open_settings()
        dialog.get_by_label("Sizing method").select_option("fixed")
        dialog.get_by_label("Absolute size").fill("10.1")
        dialog.get_by_role("button", name="Apply").click()
        expect(dialog.get_by_role("alert")).to_contain_text("exchange tick")
        dialog.get_by_label("Absolute size").fill("10")
        dialog.get_by_label("Show provisional brick").check()
        dialog.get_by_role("button", name="Apply").click()
        expect(self.page.locator("#eventStatus")).to_have_text("4 confirmed bricks")
        expect(self.page.locator("#eventLegend")).to_contain_text("Bearish brick · Open 101 · Close 91")
        self.candle("5m", 131)
        expect(self.page.locator("#eventLegend")).to_contain_text("Provisional brick · Open 101 · Close 111")
        expect(self.page.locator("#eventStatus")).to_have_text("4 confirmed bricks")
        self.closes["BTCUSD", "5m", opening] = 131
        self.set_time(opening + 305)
        with self.page.expect_response(lambda response: "resolution=5m" in response.url):
            self.sockets[-1].close()
        expect(self.page.locator("#eventStatus")).to_have_text("7 confirmed bricks")
        expect(self.page.locator("#eventLegend")).to_contain_text("Bullish brick · Open 121 · Close 131")
        self.assertEqual(len(self.sockets), 2)
        self.assertEqual(self.subscribed("BTCUSD", "candlestick_5m"), 2)
        self.page.reload(wait_until="domcontentloaded")
        expect(self.page.get_by_label("Chart type")).to_have_value("renko")
        expect(self.page.locator("#eventStatus")).to_have_text("7 confirmed bricks")

    def test_point_figure_renders_boxes_and_preserves_mobile_settings_and_switches(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.page.add_init_script("""
          const stroke = CanvasRenderingContext2D.prototype.stroke;
          window.boxColors = new Set();
          CanvasRenderingContext2D.prototype.stroke = function (...args) {
            if (this.strokeStyle === '#008512' || this.strokeStyle === '#a53c17') window.boxColors.add(this.strokeStyle);
            return stroke.apply(this, args);
          };
        """)
        opening = self.now // 300 * 300
        self.closes["BTCUSD", "5m", opening - 600] = 131
        self.closes["BTCUSD", "5m", opening - 300] = 91
        self.open_terminal()
        self.page.get_by_label("Chart type").select_option("point-figure")
        dialog = self.open_settings()
        dialog.get_by_label("Sizing method").select_option("fixed")
        dialog.get_by_label("X color").fill("#008512")
        dialog.get_by_label("O color").fill("#a53c17")
        dialog.get_by_label("Show price grid").uncheck()
        dialog.get_by_role("button", name="Apply").click()
        expect(self.page.locator("#eventStatus")).to_have_text("2 confirmed columns")
        expect(self.page.locator("#eventLegend")).to_contain_text("O column · 4 boxes · 121 to 91")
        self.page.wait_for_function("boxColors.size === 2")
        self.assertEqual(len(self.sockets), 1)
        self.assertLessEqual(self.page.locator("body").evaluate("el => el.scrollWidth"), 390)
        dialog = self.open_settings()
        expect(dialog.get_by_label("Show price grid")).not_to_be_checked()
        dialog.get_by_label("Underlying timeframe").select_option("15m")
        dialog.get_by_role("button", name="Apply").click()
        self.expect_history("15m")
        expect(self.page.locator("#chartMethod")).to_contain_text("15m source")
        self.page.get_by_role("button", name="Select market").click()
        self.page.get_by_role("searchbox", name="Search markets").fill("eth")
        self.page.locator('[data-symbol="ETHUSD"]').click()
        self.expect_history("15m")
        expect(self.page.locator("#symName")).to_have_text("ETHUSD")
        expect(self.page.locator("#eventStatus")).to_have_text("No confirmed columns in the loaded range.")
        dialog = self.open_settings()
        dialog.get_by_role("button", name="Reset to Defaults").click()
        expect(dialog.get_by_label("Sizing method")).to_have_value("percent")
        expect(dialog.get_by_label("Show price grid")).to_be_checked()
        dialog.get_by_role("button", name="Apply").click()
        expect(self.page.locator("#chartMethod")).to_contain_text("1% logarithmic")

    def test_algo_backtest_worker_journal_chart_export_and_reload(self):
        self.page.set_viewport_size({"width": 800, "height": 1000})
        opening = self.now // 180 * 180
        self.closes["BTCUSD", "3m", opening - 540] = 106
        self.open_terminal()
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        expect(self.page.locator("#strategyMarkets")).to_contain_text("BTCUSD")
        expect(self.page.locator("#strategyMarkets")).to_contain_text("RARE · Unavailable")
        self.page.get_by_role("button", name="Backtesting", exact=True).click()
        today = self.date(self.now + 19800).date().isoformat()
        self.page.get_by_label("First day (IST)").fill(today)
        self.page.get_by_label("Last day (IST)").fill(today)
        self.page.get_by_role("button", name="Run backtest").click()
        expect(self.page.locator("#replayStatus")).to_contain_text("Backtest saved", timeout=15000)
        self.page.locator("#algoNav").get_by_role("button", name="Trade Journal").click()
        expect(self.page.locator("#journalCount")).to_have_text("1 matching trade")
        with self.page.expect_download() as pending:
            self.page.get_by_role("button", name="Export CSV").click()
        self.assertEqual(pending.value.suggested_filename, "cryptoapp-journal.csv")
        self.page.get_by_role("button", name="View chart").first.click()
        expect(self.page.locator("#algoTradeDetails")).to_contain_text("EMA7 blue")
        expect(self.page.locator("#symName")).to_have_text("BTCUSD")
        expect(self.page.get_by_label("Chart type")).to_have_value("candlestick")
        self.page.get_by_role("button", name="Clear trade overlay").click()
        expect(self.page.locator("#algoTradeChart")).to_be_hidden()
        self.page.reload(wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        self.page.locator("#algoNav").get_by_role("button", name="Trade Journal").click()
        expect(self.page.locator("#journalCount")).to_have_text("1 matching trade")
        self.page.locator("#algoNav").get_by_role("button", name="Performance Analytics").click()
        expect(self.page.locator("#analyticsMetrics")).to_contain_text("Net profit factor")
        self.assertEqual(self.page.locator("#analyticsPlots figure").count(), 8)

    def test_algo_paper_brackets_restore_and_shared_socket(self):
        self.open_terminal()
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        self.page.locator("#algoNav").get_by_role("button", name="Live Paper Trading").click()
        self.page.get_by_role("button", name="Start paper trading").click()
        expect(self.page.locator("#paperStatus")).to_contain_text("Connected · Monitoring closed")
        boundary = (self.now // 180 + 1) * 180
        self.closes["BTCUSD", "3m", boundary - 180] = 106
        advance = boundary - self.now + 6
        self.now += advance
        self.page.clock.run_for(advance * 1000)
        self.emit({"type": "trades", "p": "103.5", "t": self.now * 1_000_000})
        self.page.locator("#algoNav").get_by_role("button", name="Open Positions").click()
        expect(self.page.locator("#positionsTable")).to_contain_text("BTCUSD", timeout=12000)
        self.assertEqual(len(self.sockets), 1)
        self.assertEqual(self.subscribed("BTCUSD", "trades"), 1)
        self.page.reload(wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        self.page.locator("#algoNav").get_by_role("button", name="Open Positions").click()
        expect(self.page.locator("#positionsTable")).to_contain_text("BTCUSD")
        self.page.locator("#algoNav").get_by_role("button", name="Live Paper Trading").click()
        self.page.get_by_role("button", name="Start paper trading").click()
        expect(self.page.locator("#paperStatus")).to_contain_text("Connected · Monitoring closed")
        self.page.get_by_role("button", name="Pause new entries").click()
        self.now += 1
        self.emit({"type": "trades", "p": "98.5", "t": self.now * 1_000_000})
        self.page.locator("#algoNav").get_by_role("button", name="Trade Journal").click()
        expect(self.page.locator("#journalTable")).to_contain_text("Stop-loss hit", timeout=8000)
        expect(self.page.locator("#journalCount")).to_have_text("1 matching trade")
