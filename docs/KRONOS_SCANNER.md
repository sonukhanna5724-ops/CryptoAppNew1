# Kronos AI Scanner

Kronos AI Scanner is a research workspace within CryptoAppNew1. Its Python process serves the existing terminal and a read-only scanner API from the same origin. Charts, the EMA strategy and the browser-based Stochastic workspace keep their existing code and public feed connections. The scanner reads the same Delta Exchange India public feeds using REST and reconciles only completed candles.

## Browser edition for the private tablet link

Open **Kronos AI Scanner** and choose **Start scanner**. The first start downloads about 125 MiB of model and runtime files. Use a current Chromium browser with WebAssembly SIMD, Web Workers, Web Locks, Web Crypto and IndexedDB. Keep the scanner tab open. Switching tabs leaves the worker running while Chromium permits it. Android or Chrome can suspend or discard a background tab, and closing the page ends the browser scan. The worker rotates one symbol at a time in the selected timeframe and holding period and prioritizes the open market's next new candle. The page displays **Backend scanner** when it discovers the Python API. Use `?runtime=browser` to check the browser runner alongside a Python-hosted terminal.

The browser executes full-precision ONNX exports of the official tokenizer and pretrained Kronos-small attention and decoding graphs using ONNX Runtime Web 1.23.2. It uses a 96-candle context and eight reproducible sample paths across the existing eight resolutions, with holding periods of one, three and six candles. The random number generator differs from PyTorch. Each export is checked against the official graph on three sequence lengths and batch sizes, and the browser verifies each model chunk's SHA-256 digest. Shorter intervals and wider catalogs can outrun tablet compute. A missed window leaves the forecast archived. Browser runs show **NO TRADE** and labeled raw sample frequencies. The walk-forward calibration and its paper-signal gates remain available in the Python edition. The browser uses separate local journal storage and resolves prior records when that market and profile are revisited.

The hosted build includes the assets. To reproduce them locally, install the Python requirements below and Node.js with npm, then run:

```sh
python -m pip install onnx==1.19.1 onnxruntime==1.23.2
HF_HUB_DISABLE_XET=1 bash kronos_scan/build-browser.sh
python -m http.server 8060 --bind 127.0.0.1 --directory web
```

Open `http://127.0.0.1:8060/kronos/` on that machine. Publish the generated `web/kronos/assets/` along with the static terminal. The generated files are excluded from the application Git branch. A browser can reuse downloaded assets from its HTTP cache. Clearing site data also removes the local journal.

## Installation and startup

Use Python 3.11 or 3.12. From the repository root on a Linux host with no GPU:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.8.0
python -m pip install -r kronos_scan/requirements.txt
export HF_HOME="$PWD/.kronos-data/hf"
HF_HUB_DISABLE_XET=1 python -m kronos_scan.server
```

On CUDA-equipped systems, install the appropriate PyTorch 2.8 build and set `KRONOS_DEVICE=cuda:0`. The default uses two CPU threads. The first start downloads the public pretrained weights and tokenizer, roughly 115 MB in all. After the first successful load, `HF_HUB_OFFLINE=1` allows inference from the cached weights. Weight downloads and market data use ordinary HTTPS with certificate verification. The inference thread starts with this process, writes forecasts to SQLite and keeps scanning even with every browser closed. For unattended scanning, run the service on an always-on machine and keep the SQLite file and model cache on persistent storage. Configure an authenticated HTTPS proxy there. To use the existing private tablet URL, its Site also needs a private route to the backend API under `/api/kronos/`.

Open [http://127.0.0.1:8076/](http://127.0.0.1:8076/) on the computer running the service and select **Kronos AI Scanner**. A loopback address on a tablet refers to the tablet itself. For a tablet, open the HTTPS address of your authenticated reverse proxy or a configured Codex Cloud HTTP preview routed to this Python service. The bundled server binds to loopback by default and has no user authentication. The static terminal uses the browser inference edition when its model assets are present. Stop the local Python service with Ctrl+C.

Quick smoke test with two markets and a smaller CPU load:

```sh
KRONOS_FRAMES=5m,3m KRONOS_HORIZONS=1,3 KRONOS_SAMPLES=8 \
  python -m kronos_scan.server --symbols BTCUSD,ETHUSD
```

Omit `--symbols` for the full catalog. Choose one or two active profiles for faster coverage on a CPU. The scanner rotates liquid markets first on initial ties and then prioritizes those least recently processed per profile. Every live perpetual is listed, including contracts awaiting forecasts and those with unavailable data or cost specifications.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `KRONOS_FRAMES` | `5m,1m,3m,15m,30m,1h,4h,6h` | Ordered candle resolutions |
| `KRONOS_HORIZONS` | `3` | Comma-separated holding lengths, 1 to 24 candles, up to four choices |
| `KRONOS_LOOKBACK` | `192` | Contiguous closed candles, 32 to 512 |
| `KRONOS_SAMPLES` | `16` | Number of sampled paths, 8 to 64 |
| `KRONOS_SCAN_BATCH`, `KRONOS_SCAN_PAUSE` | `2`, `8` | Markets per cycle and pause between profile groups in seconds |
| `KRONOS_THREADS`, `KRONOS_DEVICE` | `2`, `cpu` | PyTorch compute |
| `KRONOS_MIN_PROBABILITY`, `KRONOS_MIN_EDGE_BPS` | `0.60`, `5` | Predeclared paper thresholds, effective only with matching held-out validation |
| `KRONOS_SLIPPAGE_BPS` | `3` | Adverse slippage per side |
| `KRONOS_BACKTEST_SPREAD_BPS` | `8` | Full bid–ask spread assumed for historical fills and minimum for live cost estimates |

## Data and timing

- Delta India's paginated live perpetual catalog and bulk tickers update independently of forecast availability. A quote expires after 90 seconds. Closed OHLCV is requested at the eight native resolutions, with bounded pagination and a cooldown on HTTP 429. Only if Delta explicitly rejects a resolution does the scanner aggregate a supported lower interval, requiring the complete set of source bars.
- Inputs must be complete, consecutive, grid-aligned UTC candles with finite OHLCV. Identical duplicates are ignored. Conflicting duplicates and gaps are left out. An eight-second close grace allows REST to settle. The cache requests only missing intervals, independent of the terminal's shorter chart cache. A 192-candle, 6-hour window requires 48 days of history.
- A live forecast observes candles closed through its anchor. The forecast covers one delay candle plus the configured holding period. The terminal forecast close is at the end of the holding period. A paper entry may be recorded only if inference finished before the following open. The journal later resolves from the closed Delta series. Missing closes or funding are tracked as unavailable. Displayed timestamps use IST. Candlesticks use UTC interval starts on the wire.
- A single background thread loads the model and processes bounded chunks of paths. The page polls the read-only API at five-second intervals. The profile rotation can miss a refresh boundary when many contracts share one CPU. Stale forecasts become non-actionable and the journal retains the archived forecast. There is no additional exchange WebSocket subscription.
- SQLite WAL stores candles, forecast records, resolved outcomes, and walk-forward reports. The default path is `.kronos-data/research.sqlite`. Use `--database` for another file. Backup with SQLite's backup API or stop the scanner before copying its files. Forecast IDs combine symbol, profile, and anchor. Closed candles used by a forecast remain cached, so its historical chart is reproducible without storing duplicate lookback windows in every journal record. The API displays the latest 36 journal entries per profile. Disk usage grows with historical coverage and forecasts.

## Forecast interpretation and validation

The [official Kronos implementation](https://github.com/shiyu-coder/Kronos/tree/67b630e67f6a18c9e9be918d9b4337c960db1e9a) uses the [Kronos-small checkpoint](https://huggingface.co/NeoQuasar/Kronos-small/tree/901c26c1332695a2a8f243eb2f37243a37bea320) and [Kronos-Tokenizer-base](https://huggingface.co/NeoQuasar/Kronos-Tokenizer-base/tree/0e0117387f39004a9016484a186a908917e22426). The vendored upstream model source retains its MIT license and only changes an import to resolve the bundled package. Each batched input produces one official predictor path. Replicated inputs preserve separate samples through the upstream API, which otherwise averages paths internally. Model sampling uses a reproducible per-market and per-window seed. PyTorch versions and compute devices can introduce numerical differences.

Mean terminal price, expected return from the last observed close, standard deviation of terminal returns, and 10th/90th percentiles use the distribution of those samples. Projected candles use median OHLC with valid high/low bounds. Close quantiles describe sample dispersion, and their realized coverage has not been calibrated. Raw up/down/flat frequencies are displayed as path frequencies. The risk score uses the positive side of modeled after-cost return divided by terminal-return volatility (floored at one basis point) and downweights low 24-hour turnover. It remains a research ranking. Zero is a valid score when estimated edge does not cover cost.

Run an independent evaluation for a configured symbol, candle size and holding period:

```sh
KRONOS_FRAMES=15m KRONOS_HORIZONS=3 python -m kronos_scan.backtest \
  BTCUSD 15m 3 --start 2026-11-01 --end 2026-11-29 > kronos-btc-report.json
```

Dates are UTC and the end date is exclusive. Windows are non-overlapping. Each calibration fold uses only earlier completed outcomes. The last fold is held out from threshold selection in a run. Use dates from 2025-09-10 UTC onward, after publication of both pinned checkpoint revisions. The calibrator uses five bins of positive path frequency, with Dirichlet smoothing across positive, negative and flat outcomes and a fallback to the historical base rate for sparse bins.

Paper decisions use only earlier funding at decision time. Realized simulation charges current published contract taker fees, assumed spread and slippage, and actual signed funding for settlements crossed while holding. Historical spread, fee schedules and order-book liquidity are not reconstructed. Missing actual funding excludes the affected windows and is counted in the report. The return baseline uses always-long execution with the same costs and an unconditional-frequency no-trade baseline for calibration. The report includes directional accuracy, calibration reliability data, Brier score, log loss, expected calibration error, net return, drawdown, annualized Sharpe, profit factor and equity. The UI shows final-fold metrics. The detailed JSON also includes the earlier folds.

Calibration and paper signals require a report from the exact model, sampling settings, symbol, frame, horizon, threshold and configured cost assumptions. Its holdout must include at least 100 calibration windows, 100 independent test windows and 25 trades, improve Brier and log loss over the unconditional baseline, and pass the calibration, after-cost return and drawdown gates. Reports older than 30 days or with mismatched fee/funding metadata are ineligible for new signals. Use a fresh forward period before drawing conclusions after threshold changes or repeated research. Scans without matching validation display **NO TRADE**. BUY and SELL classifications are research paper signals. The package has no authenticated exchange or order client.

## API and tests

`GET /api/kronos/status` reports model startup. `GET /api/kronos/markets?frame=5m&horizon=3` returns live catalog and current research. `GET /api/kronos/detail?symbol=BTCUSD&frame=5m&horizon=3` returns historical/projected candles, the profile journal and evaluation. The routes accept GET and HEAD.

```sh
python -m unittest discover -s tests -p test_kronos.py -v
node --test tests/test_*.mjs
CRYPTOAPP_TEST_URL=http://127.0.0.1:8076 CRYPTOAPP_CHROMIUM=/usr/bin/chromium \
  python -m unittest discover -s tests -p test_kronos_browser.py -v
```

The browser fixtures are confined to Playwright's test routes. To verify genuine inference, start the two-market smoke command above, then open the scanner, select BTCUSD, and check for historical and forecast candlesticks. The **NO TRADE** state is expected until enough validated evidence exists.
