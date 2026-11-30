"""Terminal navigation and display tests. Sample rows are restricted to Playwright routes."""
import os
import unittest

from playwright.sync_api import expect, sync_playwright


BASE = os.environ.get("CRYPTOAPP_TEST_URL", "http://127.0.0.1:8060")
START = 1796002200


class KronosBrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch(executable_path=os.environ.get("CRYPTOAPP_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(error))
        self.page.route("https://api.india.delta.exchange/v2/**",
                        lambda route: route.fulfill(json={"success": True, "result": []}))
        self.page.route_web_socket("wss://public-socket.india.delta.exchange/", lambda _: None)
        self.page.route("https://fonts.googleapis.com/**", lambda route: route.abort())

    def test_research_forecast_shows_sample_frequency_and_preserves_terminal_navigation(self):
        market = {"symbol": "BTCUSD", "frame": "5m", "price": 101, "forecastPrice": 104, "upSample": .75,
                  "downSample": .25, "calibrated": None, "expectedReturn": .03, "riskScore": .5, "signal": "NO TRADE",
                  "status": "Research only · no passing walk-forward calibration"}
        state = {"state": "ready", "error": None, "frame": "5m", "horizon": 1, "frames": ["5m", "6h"],
                 "horizons": [1, 3], "now": START + 9, "markets": [market]}
        forecast = {"id": "fixture", "reference": 101, "generated": START + 8, "entry": START + 300, "ends": START + 600,
                    "reason": market["status"], "version": "test fixture", "samples": 8,
                    "expectedReturn": .03, "volatility": .013, "downside": -.02, "upside": .05,
                    "upSample": .75, "downSample": .25, "flatSample": 0, "forecastPrice": 104, "signal": "NO TRADE",
                    "historical": [{"time": START - 300, "open": 100, "high": 102, "low": 99, "close": 101}],
                    "forecast": [{"time": START, "open": 101, "high": 106, "low": 100, "close": 104, "q10": 102, "q90": 107}]}
        self.page.route("**/api/kronos/status", lambda route: route.fulfill(json={"service": "kronos"}))
        self.page.route("**/api/kronos/markets**", lambda route: route.fulfill(json=state))
        self.page.route("**/api/kronos/detail**", lambda route: route.fulfill(json={
            "symbol": "BTCUSD", "forecast": forecast, "evaluation": None,
            "journal": [{"prediction": forecast, "outcome": {"status": "resolved", "actualPrice": 103}}]}))
        self.page.goto(BASE, wait_until="domcontentloaded")
        self.page.get_by_role("button", name="Algo Trading", exact=True).click()
        expect(self.page.get_by_role("heading", name="EMA 7-12-30 Crossover")).to_be_visible()
        self.page.get_by_role("link", name="Kronos AI Scanner").click()
        expect(self.page.locator("#service")).to_contain_text("Backend scanner")
        expect(self.page.locator("#markets")).to_contain_text("75.00% samples")
        expect(self.page.locator("#markets")).to_contain_text("NO TRADE")
        self.page.get_by_role("button", name="BTCUSD", exact=True).click()
        expect(self.page.locator("#chart canvas").first).to_be_visible()
        self.page.get_by_text("Signal journal", exact=True).click()
        expect(self.page.locator("#journal")).to_contain_text("103")
        expect(self.page.get_by_role("link", name="Open live chart")).to_have_attribute("href", "../?symbol=BTCUSD")
        self.assertLessEqual(self.page.locator("body").evaluate("body => body.scrollWidth"), 390)
        self.assertEqual(self.errors, [])

    def test_unavailable_backend_never_fabricates_market_rows(self):
        self.page.route("**/api/kronos/markets**", lambda route: route.fulfill(status=503, json={}))
        self.page.goto(BASE + "/kronos/?runtime=server")
        expect(self.page.locator("#service")).to_have_text("Kronos service unavailable")
        expect(self.page.locator("#markets tr")).to_have_count(0)
        self.assertEqual(self.errors, [])

    def test_static_terminal_starts_with_an_on_device_scan_control(self):
        self.page.route("**/api/kronos/status", lambda route: route.fulfill(status=404, json={}))
        self.page.goto(BASE + "/kronos/")
        expect(self.page.get_by_role("button", name="Start scanner")).to_be_visible()
        expect(self.page.locator("#service")).to_contain_text("Browser scanner ready to start")
        expect(self.page.locator("#markets tr")).to_have_count(0)
        self.assertEqual(self.errors, [])

    def test_changing_tab_visibility_does_not_pause_a_running_worker(self):
        self.page.add_init_script("""
            window.workerCalls = [];
            window.simulatedHidden = false;
            Object.defineProperty(document, 'hidden', {get: () => window.simulatedHidden});
            window.Worker = class extends EventTarget {
                postMessage({id, method}) {
                    workerCalls.push(method);
                    const state = workerCalls.includes('start') ? 'ready' : 'idle';
                    const value = {state, frames: ['5m'], frame: '5m', horizons: [3], horizon: 3, markets: []};
                    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data: {id, value}})));
                }
            };
        """)
        self.page.goto(BASE + "/kronos/?runtime=browser")
        self.page.get_by_role("button", name="Start scanner").click()
        expect(self.page.get_by_role("button", name="Pause scanner")).to_be_visible()
        self.page.evaluate("""() => {
            window.simulatedHidden = true;
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        self.assertNotIn("pause", self.page.evaluate("window.workerCalls"))
        self.page.evaluate("""() => {
            window.simulatedHidden = false;
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        self.assertEqual(self.page.evaluate("window.workerCalls.filter(call => call === 'start').length"), 1)
        self.page.get_by_role("button", name="Pause scanner").click()
        self.assertIn("pause", self.page.evaluate("window.workerCalls"))
