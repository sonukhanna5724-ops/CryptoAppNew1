"""Browser checks for the additive Stochastic Quant AI workspace."""
import json
import math
import os
import time
import unittest
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("CRYPTOAPP_TEST_URL", "http://127.0.0.1:8071")


class StochasticWorkspaceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=os.environ.get("CRYPTOAPP_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(error))
        self.page.route("https://api.india.delta.exchange/v2/**",
                        lambda route: route.fulfill(json={"success": True, "result": []}))
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        self.page.route_web_socket("wss://public-socket.india.delta.exchange/", lambda _: None)

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def test_navigation_and_research_probabilities_stay_labeled(self):
        now = int(time.time())
        quote = {"symbol": "BTCUSD", "bid": 99.9, "ask": 100.1, "exchangeTime": now - 1, "turnover": 2_000_000}
        status = {"state": "Waiting", "feed": "Connected", "now": now, "catalogSize": 1,
                  "eligible": 1, "policy": "fixture", "autoPromotion": False, "lastFinished": now}
        research = {"probabilities": [.2, .35, .45], "up": .49, "down": .51, "intervals": [[.16, .24], [.30, .40], [.40, .50]],
                    "convergence": .03, "terminalMean": -.001, "estimatedEV": -.003,
                    "paths": [[100, 99, 100]], "distribution": [{"q": .05, "price": 98}, {"q": .95, "price": 102}]}
        plan = {"horizon": 5, "decision": "NO TRADE", "reason": "No validated champion", "mode": "Research", "rank": None,
                "reference": 100, "entryZone": [99.9, 100.1], "horizonVol": .003,
                "featuresAt": now - 5, "created": now, "expires": now + 360, "annualVol": .4,
                "levels": {"long": {"stop": 99, "target": 102}, "short": {"stop": 101, "target": 98}},
                "costs": {"fee": .001, "spread": .001, "slip": .0002, "fundingEstimate": 0},
                "research": {"long": research, "short": research}}
        states = {"reason": "Screen passed", "at": now}
        markets = {"status": status, "markets": [{"symbol": "BTCUSD", "asset": "BTC", "best": None,
                                                 "scan": states, "quote": quote, "forecasts": [plan]}]}
        self.page.route("**/api/stochastic/markets", lambda route: route.fulfill(json=markets))
        self.page.route("**/api/stochastic/detail?**", lambda route: route.fulfill(
            json={"market": {"symbol": "BTCUSD", "scan_state": states}, "quote": quote,
                  "latest": [plan], "research": [], "journal": []}))
        self.page.goto(BASE, wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        expect(self.page.get_by_role("heading", name="EMA 7-12-30 Crossover")).to_be_visible()
        self.page.get_by_role("button", name="Charts", exact=True).click()
        expect(self.page.get_by_label("Chart type")).to_be_visible()
        self.page.get_by_role("link", name="Stochastic Quant AI", exact=True).click()
        expect(self.page.locator("#marketStatus")).to_contain_text("0 active validated signals")
        self.page.get_by_role("button", name="BTCUSD").click()
        expect(self.page.locator("#forecastMetrics")).to_contain_text("Simulated target first")
        expect(self.page.locator("#forecastStatus")).to_contain_text("NO TRADE")
        expect(self.page.get_by_role("img", name="GBM research paths", exact=False)).to_be_visible()
        expect(self.page.get_by_role("link", name="Open live chart")).to_have_attribute("href", "../?symbol=BTCUSD")
        self.assertLessEqual(self.page.locator("body").evaluate("body => body.scrollWidth"), 390)

    def test_missing_backend_has_no_fake_table_rows(self):
        self.page.route("**/api/stochastic/markets", lambda route: route.fulfill(status=503, json={}))
        self.page.goto(BASE + "/stochastic/?runtime=server", wait_until="domcontentloaded")
        expect(self.page.locator("#service")).to_have_text("Research backend unavailable")
        expect(self.page.locator("#marketRows tr")).to_have_count(0)

    def test_browser_worker_scans_and_persists_journal_across_reload(self):
        def price(minute):
            return 100 + .55 * math.sin(minute / 13) + .25 * math.sin(minute / 4)

        def exchange(route):
            url = urlparse(route.request.url)
            now = int(time.time())
            ref = price((now - 2) // 60)
            result = []
            if url.path == "/v2/products":
                result = [{"symbol": "BTCUSD", "state": "live", "contract_type": "perpetual_futures",
                           "underlying_asset": {"symbol": "BTC"}, "tick_size": ".01",
                           "launch_time": "2020-01-01T00:00:00Z", "contract_unit_currency": "BTC",
                           "contract_value": ".001", "notional_type": "vanilla", "position_size_limit": 200000,
                           "initial_margin": ".5", "taker_commission_rate": ".0005",
                           "quoting_asset": {"symbol": "USD"}, "settling_asset": {"symbol": "USD"},
                           "product_specs": {"rate_exchange_interval": 28800}}]
            elif url.path == "/v2/tickers":
                result = [{"symbol": "BTCUSD", "timestamp": now * 1_000_000, "close": ref,
                           "quotes": {"best_bid": ref - .01, "best_ask": ref + .01},
                           "funding_rate": 0, "turnover_usd": 2_000_000}]
            elif url.path == "/v2/l2orderbook/BTCUSD":
                result = {"buy": [{"price": ref - .01, "size": 20}], "sell": [{"price": ref + .01, "size": 20}]}
            elif url.path == "/v2/history/candles":
                args = parse_qs(url.query)
                if args["symbol"] == ["BTCUSD"]:
                    start, end = int(args["start"][0]), int(args["end"][0])
                    for minute in range((start + 59) // 60, end // 60 + 1):
                        opening, closing = price(minute), price(minute + 1)
                        result.append({"time": minute * 60, "open": opening, "close": closing,
                                       "high": max(opening, closing) + .05, "low": min(opening, closing) - .05,
                                       "volume": 10 + minute % 3})
            route.fulfill(json={"success": True, "result": result}, headers={"Access-Control-Allow-Origin": "*"})

        pattern = "https://api.india.delta.exchange/v2/**"
        self.page.unroute(pattern)
        self.context.route(pattern, exchange)
        self.page.goto(BASE + "/stochastic/?runtime=browser", wait_until="domcontentloaded")
        expect(self.page.locator("#browserControls")).to_be_visible()
        self.page.get_by_role("button", name="BTCUSD", exact=True).click(timeout=15000)
        expect(self.page.locator("#forecastMetrics")).to_contain_text("Simulated target first", timeout=20000)
        expect(self.page.locator("#forecastStatus")).to_contain_text("NO TRADE")
        self.page.get_by_role("button", name="Pause scanner").click()
        expect(self.page.locator("#service")).to_contain_text("Paused")

        def export_journal():
            button = self.page.locator("#journalDownload")
            if not button.is_visible():
                button.locator("xpath=ancestor::details/summary").click()
            with self.page.expect_download() as waiting:
                button.click()
            with open(waiting.value.path(), encoding="utf-8") as downloaded:
                return json.load(downloaded)["predictions"]

        before = {row["id"] for row in export_journal() if row["data"].get("levels")}
        self.assertGreaterEqual(len(before), 4)
        self.page.get_by_role("button", name="Resume scanner").click()
        expect(self.page.get_by_role("button", name="Pause scanner")).to_be_enabled()
        self.page.reload(wait_until="domcontentloaded")
        self.page.get_by_role("button", name="BTCUSD", exact=True).click(timeout=15000)
        after = [row["id"] for row in export_journal()]
        self.assertTrue(before.issubset(after))
        self.assertEqual(len(after), len(set(after)))
