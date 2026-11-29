"""Regression tests against the real web/API stack with local fixtures."""
import json
import os
import re
import tempfile
import threading
import time
import unittest
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

try:
    from playwright.sync_api import expect, sync_playwright
except ImportError:
    raise unittest.SkipTest("Install playwright to run the browser regressions")

from quant.api import Handler
from quant.config import Config
from quant.exchange import Product
from quant.store import Store, encoded
from test_quant import artifact, candle


class BrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=os.getenv("CRYPTOAPP_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(temp) / "db.sqlite3"
        self.config = Config(path, 2, 1, 150, 10_000, 1440)
        self.store = Store(path)
        self.now = int(time.time())
        self.stop_at = self.now // 60 * 60
        self.store.write_market([candle(self.stop_at - i * 60) for i in range(1, 70)])
        self.store.product_catalog([Product("BTCUSD", "perpetual_futures", "Bitcoin", None, 0.0006),
                                    Product("ETHUSD", "perpetual_futures", "Ethereum", None, 0.0006)], self.now)
        self.store.health("websocket", "connected", self.now)
        handler = partial(Handler, store=self.store, config=self.config)
        self.server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), handler))
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)
        self.root = f"http://127.0.0.1:{self.server.server_port}"
        self.context = self.browser.new_context(viewport={"width": 800, "height": 1024})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.errors = []
        self.sockets = []
        self.page.on("pageerror", lambda error: self.errors.append(error))
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        self.page.route("https://api.india.delta.exchange/v2/history/candles?*", self.exchange)
        self.page.route_web_socket("wss://socket.india.delta.exchange/", self.stream)

    def tearDown(self):
        self.assertEqual(self.errors, [])

    @staticmethod
    def exchange(route):
        query = parse_qs(urlsplit(route.request.url).query)
        step = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600}[query["resolution"][0]]
        end = int(query["end"][0]) // step * step
        rows = [{"time": end - i * step, "open": 100, "high": 104, "low": 99, "close": 103, "volume": 200}
                for i in range(72)]
        route.fulfill(json={"success": True, "result": rows}, headers={"Access-Control-Allow-Origin": "*"})

    def stream(self, socket):
        self.sockets.append(socket)
        socket.on_message(lambda _: None)

    def seed_forecast(self):
        report = {
            "nonoverlapping_observations": 10, "observations": 40,
            "prediction": {"brier": 0.5, "log_loss": 0.8, "target_ece": 0.3, "target_calibration": []},
            "frequency_baseline": {"brier": 0.4, "log_loss": 0.6},
            "backtest": {"trades": 0, "max_drawdown": None, "mean_ci95": None},
            "double_cost_stress": {"mean_return": None},
        }
        mdl = self.store.put_model("BTCUSD", "long", 5, "ohlcv-v1", "research-v1",
                                   self.stop_at - 600, self.stop_at - 1200, artifact(),
                                   {"holdout": report, "walk_forward": []})
        predicted = self.stop_at - 300
        with self.store.connection() as db:
            db.execute("INSERT INTO predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ("browser-shadow", mdl, "BTCUSD", "long", 5, predicted, predicted - 30, predicted + 300,
                        100, 102, 98, 0.700055, 0.200055, 0.09989, 0.004, 0.001, "sideways", 1,
                        encoded({"regime_strength": 0.8, "closed_as_of": predicted - 60}),
                        encoded([{"feature": "ret_1", "target_vs_stop": 0.2}])))
            db.execute("INSERT INTO outcomes VALUES (?,?,?,?,?,?,?,?,?)",
                       ("browser-shadow", "target", predicted + 60, 102, 0.02, 0.019, 0.14, 0, self.now))

    def test_baseline_chart_and_research_dashboard_remain_usable(self):
        self.page.goto(self.root + "/")
        expect(self.page.locator("#quantStatus")).to_have_text("MODEL NOT READY · Research only")
        expect(self.page.locator("#foot")).to_contain_text("5m candles")
        expect(self.page.locator("#tv-attr-logo")).to_be_visible()
        self.sockets[-1].send(json.dumps({"type": "all_trades", "symbol": "BTCUSD", "price": 105.5,
                                         "timestamp": self.now * 1_000_000}))
        expect(self.page.locator("#price")).to_have_text("105.5")
        self.page.get_by_role("button", name="1h", exact=True).click()
        expect(self.page.locator("#foot")).to_contain_text("1h candles")
        expect(self.page.locator("#quantPolicy")).to_contain_text("Champion: none")
        expect(self.page.locator("#quantEquity")).to_contain_text("first closed paper position")

    def test_shadow_filters_selection_chart_and_catalog_on_mobile(self):
        self.seed_forecast()
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.page.goto(self.root + "/#quant-signals")
        expect(self.page.locator("#quantRows tr")).to_contain_text("NO TRADE")
        cells = self.page.locator("#quantRows td").all_text_contents()
        self.assertAlmostEqual(sum(float(value.removesuffix("%")) for value in cells[4:7]), 100)
        self.page.locator("#quantHorizon").select_option("15")
        expect(self.page.locator("#quantRows tr")).to_have_count(0)
        self.page.locator("#quantHorizon").select_option("5")
        self.page.locator("#quantRows button").click()
        expect(self.page.locator("#quantChartNote")).to_have_text(re.compile("Shadow forecast.*target"))
        self.page.get_by_role("button", name="Clear chart levels").click()
        expect(self.page.locator("#quantChartNote")).to_be_empty()
        self.page.locator("#quantSearch").fill("Ethereum")
        expect(self.page.locator("#quantSymbol option")).to_have_count(2)
        self.page.locator("#quantSymbol").select_option("ETHUSD")
        expect(self.page.locator("#quantScannerStatus")).to_contain_text("No shadow predictions")
        self.assertLessEqual(self.page.locator("body").evaluate("el => el.scrollWidth"), 390)

    def test_api_unavailable_does_not_break_the_main_chart(self):
        self.page.route("**/api/quant/**", lambda route: route.fulfill(status=503, body="Unavailable"))
        self.page.goto(self.root + "/?symbol=ETHUSD")
        expect(self.page.locator("#quantStatus")).to_contain_text("Quant backend unavailable")
        expect(self.page.locator("#symName")).to_have_text("ETHUSD")
        expect(self.page.locator("#foot")).to_contain_text("5m candles")
        expect(self.page.locator("#lgC")).to_have_text("103.0")
