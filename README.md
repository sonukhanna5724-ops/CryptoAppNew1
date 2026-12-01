# CryptoAppNew1

A read-only charting terminal powered by public Delta Exchange India market data. The browser app needs no build step, exchange account or credentials.

```sh
python3 -m http.server 8060 --bind 127.0.0.1 --directory web
```

Open [http://127.0.0.1:8060](http://127.0.0.1:8060) on the computer running the command. Choose a market, one of 15 timeframes and a chart type. **Chart settings** appears for Renko and Point & Figure. The terminal remembers your choices in the browser.

Open **Stochastic Quant AI** to run a research scanner in a visible browser tab. The journal stays in that browser. The static edition uses public Delta India data and leaves all decisions at **NO TRADE** while models are under research.

- [Kronos AI Scanner browser setup, Python service and backtesting](docs/KRONOS_SCANNER.md)
- [Long Only Algo Trading startup, risk rules and backtests](docs/LONG_ONLY_ALGO.md)
- [Short Only Algo Trading startup, execution rules and storage](docs/SHORT_ONLY_ALGO.md)
- [Algo Trading, paper operation, journal and backtest methodology](web/ALGO_TRADING.md)
- [Stochastic Quant AI browser operation, validation and optional Node service](docs/STOCHASTIC_QUANT_AI.md)
- [Market selection, intervals and feed recovery](web/README.md)
- [Chart construction, settings, compatibility and Cloud previews](web/ADVANCED_CHARTING.md)

## Tests

Run the deterministic calculations and market-data unit tests with Node.js 24 or newer.

```sh
node --test tests/test_*.mjs
```

Run the browser suite with the terminal server running. Install Playwright in a virtual environment and use either its Chromium build or an existing Chromium executable.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install playwright
python -m playwright install chromium
python -m unittest discover -s tests -v
```

`CRYPTOAPP_TEST_URL` overrides the default test URL. Set `CRYPTOAPP_CHROMIUM` to the path of an installed Chromium when using it. The tests stub Delta market data in Chromium and exercise the real charting bundle.
