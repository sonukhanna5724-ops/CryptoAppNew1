# Stochastic Quant AI

Stochastic Quant AI is a separate research workspace in CryptoAppNew1. It shares the public Delta Exchange REST reader and terminal navigation. The chart, chart WebSocket and the browser EMA paper strategy keep their existing execution paths.

## Run in the terminal tab

Open the existing private HTTPS terminal and select **Stochastic Quant AI**. A dedicated Web Worker scans the Delta India perpetual and futures catalog, rotates two eligible markets through deeper analysis per scan, and runs the same mathematics and candidate model training used by the optional Node service. The scan waits 90 seconds after each completed cycle. The worker has a separate read-only trade feed. It needs a current browser with Web Workers, Web Locks, Web Crypto and IndexedDB.

Keep the Stochastic Quant AI page visible. Hiding, leaving or suspending the page interrupts collection. Returning to it resumes collection unless you paused it. Only one browser tab on the same origin writes to the journal. The scanner rechecks current quotes and reconciles available candles after it resumes. A market can have no current forecast while it waits for its next turn, lacks sufficient contiguous data or fails screening.

Prices, model artifacts, predictions and outcomes are stored locally in IndexedDB. The worker keeps a rolling 30-day raw history window and a separate decision journal. Under the selected market's **Prediction journal**, use **Export recent journal** to save its latest 500 records and their outcomes as JSON. Clearing site data removes the local research. The journal is specific to this browser profile and terminal URL. Long interruptions limit the forward evidence the scanner can collect. Browser deployments keep candidate models in research or shadow evaluation. All decisions remain **NO TRADE**, and the dashboard labels Monte Carlo outputs as simulations.

For local static testing on a computer, run `python3 -m http.server 8060 --bind 127.0.0.1 --directory web` and open `http://127.0.0.1:8060/stochastic/` on that computer. Use HTTPS for a tablet accessing the terminal over a network. A static release uses the browser worker when a research service is unavailable. Use `?runtime=browser` to exercise it while running the optional local service.

## Run the optional persistent Node service

Use Node.js 24 or newer. The service uses built-in HTTP, WebSocket, worker threads and SQLite. It has no third-party package install or exchange credentials.

```sh
node stochastic/server.mjs
```

Open `http://127.0.0.1:8071/` on the computer running the service and select **Stochastic Quant AI**. The dashboard also opens at `/stochastic/`. The scanner starts with the service. Restart it after changing settings and send SIGINT or SIGTERM to stop it cleanly. The backend runs independently of open browser tabs.

On Codex Cloud, use `node --use-env-proxy --use-system-ca stochastic/server.mjs` so Node uses the environment’s configured proxy and trust store. A Cloud-local URL needs a Cloud desktop or an authenticated HTTP preview. For persistent private hosting, run one scanner per database, use a private reverse proxy with authentication, and mount durable storage. The service listens on loopback by default. It has no built-in account authentication.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SQ_BIND`, `SQ_PORT` | `127.0.0.1`, `8071` | Listener |
| `SQ_DATABASE` | `.stochastic-data/engine.sqlite` | Durable SQLite file |
| `SQ_ENABLED`, `SQ_WEBSOCKET` | `1`, `1` | Start scanner and its separate public trade feed. REST reconciliation also works without the feed. |
| `SQ_SCAN_SECONDS`, `SQ_BATCH` | 90, 6 | Delay between completed cycles and number of deep scans per cycle |
| `SQ_QUOTE_AGE` | 90 seconds | Freshness gate for quotes and active decisions |
| `SQ_HISTORY_DAYS`, `SQ_HISTORY_PAGE` | 30, 720 | History horizon and candles per history page |
| `SQ_TURNOVER_PERCENTILE` | 25 | Relative cutoff among compatible contracts with positive USD turnover |
| `SQ_MAX_SPREAD_BPS`, `SQ_MAX_COST_BPS` | 20, 55 | Maximum bid–ask spread and modeled round-trip costs |
| `SQ_SLIPPAGE_BPS` | 3 | Assumed adverse slippage per side |
| `SQ_PATHS`, `SQ_STEPS` | 384, 4 | Path count per resolution and coarse time steps per minute |
| `SQ_STOP_SIGMA`, `SQ_TARGET_SIGMA` | 1, 1.5 | Stop and target multiples of horizon log-volatility |
| `SQ_MIN_EV_BPS` | 5 | Minimum expected net return for a validated decision |
| `SQ_MODEL_REFRESH_MINUTES` | 720 | Minimum time between model checks per market and horizon |
| `SQ_AUTO_PROMOTE` | 0 | Allows promotion after all offline and forward gates when explicitly set to 1 |

The liquidity and execution settings are research controls. Their defaults have not been validated as profitable thresholds.

## Market data and scan breadth

Each cycle screens the current Delta India perpetual and futures catalog and its bulk tickers. It records contract metadata, normalized timestamps, last price, 24-hour turnover, volume, quotes, open interest and funding when present. Supported contracts are linear, denominated and settled in the same supported currency, and have sufficient tick, lot, fee and settlement metadata. Expiring or unsupported contracts are recorded as screened. The scan rotates the eligible markets by least recent processing time. When several have never been scanned, it starts with the most liquid.

A bounded subset per cycle receives 1-minute REST history, 10 levels of order-book depth per side, REST recent trades and public trade subscriptions. The separate WebSocket reconnects with backoff, resubscribes, and checks for a quiet connection. Closed REST data is the source for model inputs and labels. REST merges deduplicate by timestamp. Empty minutes remain empty. Backfilling extends the history by a page per eligible rotation, retries recent gaps, and repairs due outcomes when possible. Funding and trades retain their sources. Optional turnover, open interest, funding and depth context remains separate from OHLCV model inputs, as equivalent historical snapshots are needed to train on it.

The bounded rotation protects the API and comes with coverage latency. A selected contract can have current quotes while its last feature snapshot or short-horizon forecast has expired. Some instruments never accumulate 90 contiguous minutes. Broad screening applies to the live catalog. Because historical product snapshots build from the first run, retrospective research on the current catalog remains subject to survivorship bias. [Delta API](https://docs.delta.exchange/)

## Mathematics and labels

- The math library uses `ln(Pt/Pt−1)`, annualization over 365 days of continuous trading, Brownian increments with variance proportional to elapsed time, and the exact GBM transition. Itô’s lemma returns the drift, diffusion coefficient and quadratic variation rate for a twice-differentiable price function. The squared diffusion gives its quadratic variation per time unit.
- Rolling sample volatility, EWMA with decay 0.94, Parkinson and Garman–Klass use closed OHLC observations. The research report compares these estimators and a stationary variance-targeted GARCH(1,1) on later observations using QLIKE. A fixed small parameter grid fits GARCH only on the earlier segment. EWMA currently drives the barrier benchmark. Each asset’s GARCH comparison is a research diagnostic.
- A chronological Student-t versus Gaussian innovation comparison measures held-out likelihood and observed three-sigma tail frequency. Student-t degrees of freedom are selected on the earlier prefix. The scanner does not use Student-t, Merton jumps or a stochastic-volatility model for signals. Merton and stochastic volatility would require separate parameter estimation and forward model comparisons. Market regimes classify high and low relative volatility first, then normalized up/down momentum and range.
- Monte Carlo uses reproducibly seeded, finite-step lognormal paths. Drift is shrunk to 15% of the historical mean, with a shrunk drift-error draw per simulated path. It runs coarse and twice-finer grids and records their largest outcome-probability difference. Wilson intervals measure Monte Carlo sampling error only. Discrete monitoring can miss crossings between steps. Independent seeds mean the convergence difference also includes sampling noise. A difference above 10 percentage points blocks an actionable decision.
- Direction labels compare the horizon's terminal close with the decision reference and include **flat**. Barrier labels are **target first**, **stop first**, and **neither** for each side. Live observation begins at the next full UTC minute. Training reserves that same one-minute lag after its feature timestamp. A calibrated forecast also requires the quote to be near the feature close and that timing window to match. The label resolves after a complete, contiguous set of 1-minute candles. An opening gap through the initial brackets is treated as non-executable. If an intrabar stop and target both occur in the same minute and sequence is unknown, stop first is used for each candidate side and the result is flagged.
- The annualized figure describes one-minute volatility on a yearly scale. The horizon figure uses the square-root-of-time benchmark. Simulated expected return is the terminal price return. Calibrated net EV combines the three barrier probabilities and the training-only mean conditional timeout return. The planner subtracts round-trip taker fees, observed spread, estimated slippage and applicable funding once. The entry band includes quoted spread, slippage and a volatility allowance. Forward P&L requires the next observed opening price to be inside the band. Missing signed funding rates at an applicable settlement make hypothetical net P&L unavailable. Results use linear per-unit returns. They do not model portfolio leverage, market impact, liquidation, queue position or actual fills.
- Stop and target prices are aligned outward on the correct side of the exchange tick. **LONG** and **SHORT** require a validated champion and the execution and uncertainty gates. Artifacts carry their trained feature version, tick, barrier distances and decision floor. Incompatible settings suspend model decisions until a compatible artifact passes review. The scanner ranks qualifying decisions by estimated net EV over horizon volatility. A fresh model forecast can expire as soon as its quote ages out, before the observation horizon finishes. All Monte Carlo displays are marked simulated. Positions and orders are outside this service.

## Validation, shadow evaluation and promotion

Regularized multinomial logistic regression and shallow gradient-boosted decision stumps are candidates for direction, long barrier and short barrier models. The default baseline is the class distribution measured only on training rows. Standardization is fitted to each training split. Temperature scaling uses a separate calibration segment. Early purged walk-forward folds choose the model family. The final chronological holdout uses independent, non-overlapping labels with no training or calibration label crossing holdout boundaries. A newer candidate uses final holdout labels beginning after the prior candidate’s cutoff.

Reports show accuracy, multiclass Brier score, log loss, class reliability, regime breakdown, benchmark comparison, hypothetical net return, drawdown and moving-block bootstrap intervals. The holdout charges a conservative spread snapshot and slippage; comparable historical spreads cannot be reconstructed from OHLCV. Full cost and funding uncertainty is decisive for forward evidence.

Offline admission requires each prediction head to improve on the frequency reference for Brier and log loss, have enough independent samples and satisfy the calibration bound. It also requires two usable walk-forward folds for the selected candidate family, 25 hypothetical holdout fills, a positive lower bootstrap bound, and a drawdown less than 12% in additive per-unit returns.

Offline acceptance opens shadow evaluation. The policy requires 100 independent forward labels, comparison with the reference and acceptable directional and barrier calibration, 40 executable opportunities with paired costs, positive multiplicity-adjusted lower bounds and bounded drawdown. When a champion exists the challenger must also be non-inferior under paired net payoffs. Bonferroni adjustment covers the market and horizon family, three prediction heads and seven prespecified review looks. If the bootstrap cannot resolve the corrected significance threshold, promotion is blocked. Every decision uses real prices or an explicitly labeled simulation. Long/short ranking is conditional on demonstrated validation, not an estimate of guaranteed performance.

Scheduled worker jobs collect new history, retrain eligible pairs, and preserve the current champion until replacement. The registry stores model artifacts, dataset hashes, calibration reports, candidate decisions, and promotion or rollback events. Live drift checks can restore the previous validated artifact or remove the champion and return the pair to **NO TRADE**. Auto-promotion is off by default. This implementation has no real-data champion approved by the validation gates.

## Persistence and interfaces

The browser uses IndexedDB schema v1 for scanner state, per-market model metadata, raw candles, rates and trade samples, predictions and outcomes. Predictions use a symbol, horizon and feature-minute identity. The worker inserts prediction and outcome records in atomic checkpoints and checks SHA-256 model hashes before loading artifacts. Repeated identical market rejections can share one record within a 15-minute window. Market summaries and model journals are loaded on demand.

The optional Node service uses SQLite schema v1 with WAL and tables for markets, quotes, trades, OHLCV, funding-rate observations, training attempts, artifacts, transitions, predictions and outcomes. A market/horizon/feature-minute uniqueness condition prevents repeated decisions. Database triggers reject changes or deletion of immutable predictions, outcomes and artifacts. Outcomes are appended after resolution. Screened rows retain reasons without invented probability fields. Outcomes unresolved after three days are marked as unavailable. Quotes and raw trade retention follow the configured number of history days. Candles and model audit records remain durable. Back up with SQLite's supported backup mechanism or stop the runtime before copying its database files.

- `GET /api/stochastic/status` returns scan status and promotion policy.
- `GET /api/stochastic/markets` returns market scan rows and current forecasts without bulky paths.
- `GET /api/stochastic/detail?symbol=BTCUSD` returns market research, paths, outcomes and model summaries.
- `GET /api/stochastic/journal?symbol=BTCUSD&limit=48` returns the recorded decision snapshots and outcomes.
- The research service opens its own `trades` subscription on the existing public Delta India socket URL for the rotating batch. It sends subscribe, unsubscribe and heartbeat messages only. Its HTTP server accepts GET and HEAD.

## Tests

```sh
node --test tests/test_*.mjs
CRYPTOAPP_TEST_URL=http://127.0.0.1:8071 python3 -m unittest discover -s tests -v
```

The browser test suite uses Playwright Chromium. Deterministic fixtures exercise the mathematics, purging, data outages, read-only API, journal immutability, registry gates and rollback. Fixtures are isolated from the running market database. A real-data smoke test can start with `SQ_BATCH=2 SQ_HISTORY_PAGE=1000 SQ_PATHS=256` for a short first scan. A complete rolling training universe takes sustained API access, storage and sufficient forward evidence.
