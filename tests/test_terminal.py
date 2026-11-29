"""Browser regression tests using the real chart bundle and simulated public Delta feeds."""
import json
import os
import re
import time
import unittest
from collections import Counter
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.environ.get("CRYPTOAPP_TEST_URL", "http://127.0.0.1:8060")
STEP = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600}
WINDOW = {"1m": (2, 120), "5m": (6, 72), "15m": (18, 72), "1h": (72, 72)}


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
        self.start = int(time.time()) // 3600 * 3600
        self.requests = Counter()
        self.sockets = []
        self.commands = []
        self.hold = set()
        self.held = {}
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(error))
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        self.page.route("https://api.india.delta.exchange/v2/**", self.rest)
        self.page.route_web_socket("wss://socket.india.delta.exchange/", self.socket)

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def rest(self, route):
        url = urlsplit(route.request.url)
        if url.path == "/v2/history/candles":
            query = parse_qs(url.query)
            res, symbol = query["resolution"][0], query["symbol"][0]
            self.requests[res, symbol] += 1
            if res in self.hold:
                self.hold.remove(res)
                self.held[res] = route
            else:
                self.history(route, res)
        else:
            symbol = url.path.rsplit("/", 1)[1]
            self.requests["ticker", symbol] += 1
            self.respond(route, {"symbol": symbol, "open": 90, "close": 100, "funding_rate": "0.0123"})

    def history(self, route, res, missing=0):
        step = STEP[res]
        count = WINDOW[res][1] - missing
        rows = [
            {"time": self.start - i * step, "open": 100, "high": 105, "low": 99, "close": 101, "volume": 42}
            for i in range(count)
        ]
        self.respond(route, rows)

    @staticmethod
    def respond(route, data):
        route.fulfill(json={"success": True, "result": data}, headers={"Access-Control-Allow-Origin": "*"})

    def socket(self, socket):
        self.sockets.append(socket)
        socket.on_message(lambda msg: self.commands.append(json.loads(msg)))

    def emit(self, data):
        self.sockets[-1].send(json.dumps({"symbol": "BTCUSD", **data}))

    def candle(self, res, close, offset=0, volume=75, revision=1):
        t = self.start + offset
        self.emit({
            "type": "candlestick_" + res, "candle_start_time": t * 1_000_000,
            "last_updated": t * 1_000_000 + revision, "open": 100, "high": max(105, close),
            "low": 99, "close": close, "volume": volume,
        })

    def open_terminal(self, query=""):
        self.page.goto(BASE_URL + "/" + query, wait_until="domcontentloaded")
        self.expect_history("5m")
        expect(self.page.locator("#tv-attr-logo")).to_be_visible()

    def expect_history(self, res):
        hours, count = WINDOW[res]
        expect(self.page.locator("#foot")).to_have_text(f"Last {hours}h of {res} candles ({count}) · IST")

    def choose(self, res):
        self.page.get_by_role("button", name=res, exact=True).click()

    def test_timeframes_and_mobile_symbol_override(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.open_terminal("?symbol=ETHUSD")
        expect(self.page.locator("#symName")).to_have_text("ETHUSD")
        expect(self.page.locator("#fundingRate")).to_have_text("0.0123%")
        expect(self.page.locator("#lgC")).to_have_text("101.0")
        self.assertLessEqual(self.page.locator("body").evaluate("(el) => el.scrollWidth"), 390)
        manifest = self.page.request.get(BASE_URL + "/manifest.webmanifest").json()
        self.assertEqual(manifest["display"], "standalone")
        self.assertTrue(self.page.request.get(BASE_URL + "/" + manifest["icons"][0]["src"]).ok)

        for res in ("1m", "15m", "1h", "5m", "1h"):
            self.choose(res)
            self.expect_history(res)
            expect(self.page.get_by_role("button", name=res, exact=True)).to_have_attribute("aria-pressed", "true")
            self.assertGreater(self.requests[res, "ETHUSD"], 0)

        self.page.reload(wait_until="domcontentloaded")
        self.expect_history("1h")
        self.assertTrue(any(
            channel["name"] == "candlestick_1h" and channel["symbols"] == ["ETHUSD"]
            for cmd in self.commands if cmd["type"] == "subscribe"
            for channel in cmd["payload"]["channels"]
        ))

    def test_live_price_ticker_and_rolling_candle(self):
        self.open_terminal()
        expect(self.page.locator("#price")).to_have_text("100.0")
        self.assertTrue(any(cmd["type"] == "enable_heartbeat" for cmd in self.commands))
        self.emit({"type": "all_trades_snapshot", "trades": [{"price": "110.5", "timestamp": 200}]})
        expect(self.page.locator("#price")).to_have_text("110.5")
        self.emit({"type": "all_trades", "price": "111.5", "timestamp": 201})
        self.emit({"type": "all_trades", "price": "50", "timestamp": 199})
        self.emit({"type": "v2/ticker", "open": 100, "close": 110, "funding_rate": -0.04567})
        self.candle("5m", 113, volume=1200)
        expect(self.page.locator("#connText")).to_have_text("Live")
        expect(self.page.locator("#price")).to_have_text("111.5")
        expect(self.page.locator("#chgPct")).to_have_text("(+10.00%)")
        expect(self.page.locator("#fundingRate")).to_have_text("-0.0457%")
        expect(self.page.locator("#lgC")).to_have_text("113.0")
        expect(self.page.locator("#lgV")).to_have_text("1.2K")

        self.candle("5m", 114, offset=300, volume=25)
        self.candle("5m", 75, offset=300, revision=0)
        expect(self.page.locator("#lgC")).to_have_text("114.0")
        expect(self.page.locator("#lgV")).to_have_text("25")
        self.expect_history("5m")

    def test_timeframe_switch_and_history_overlap(self):
        self.open_terminal()
        self.hold.add("1m")
        self.choose("1m")
        self.choose("15m")
        self.expect_history("15m")
        self.assertIn("1m", self.held)
        self.history(self.held.pop("1m"), "1m")
        self.candle("1m", 501)
        expect(self.page.locator("#lgC")).to_have_text("101.0")

        self.hold.add("15m")
        # Wait for the browser to send the resync request before publishing a fresh candle.
        with self.page.expect_response(lambda response: "/v2/tickers/" in response.url):
            self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.assertIn("15m", self.held)
        self.candle("15m", 120)
        expect(self.page.locator("#lgC")).to_have_text("120.0")
        self.history(self.held.pop("15m"), "15m", missing=1)
        expect(self.page.locator("#foot")).to_have_text("Last 18h of 15m candles (71) · IST")
        expect(self.page.locator("#lgC")).to_have_text("120.0")

    def test_reconnect_resubscribes_and_resyncs(self):
        self.open_terminal()
        self.emit({"type": "all_trades", "price": "104", "timestamp": 300})
        expect(self.page.locator("#connText")).to_have_text("Live")
        self.sockets[-1].close()
        expect(self.page.locator("#connText")).to_have_text(re.compile("Reconnecting"))
        expect(self.page.locator("#connText")).to_have_text("Waiting for live data…")
        self.assertEqual(len(self.sockets), 2)
        with self.page.expect_response(lambda response: "/v2/history/candles" in response.url):
            self.emit({"type": "all_trades", "price": "105", "timestamp": 301})
        expect(self.page.locator("#connText")).to_have_text("Live")
        expect(self.page.locator("#price")).to_have_text("105.0")
        self.expect_history("5m")
        self.assertEqual(self.requests["5m", "BTCUSD"], 2)
