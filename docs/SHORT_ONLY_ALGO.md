# Short Only Algo Trading

Short Only uses the terminal's existing Long Only dashboard, indicators, money management and execution infrastructure. It has its own ₹100,000 paper portfolio, settings, position limits, journal and backtest reports. The shared public Delta Exchange India WebSocket subscribes once per symbol and channel even when both strategies run. The ATR scanners also share identical in-flight public candle requests. The two simulated portfolios do not represent balances on an exchange account.

## Open the workspace

Run from the repository root:

```sh
python3 -m http.server 8060 --bind 127.0.0.1 --directory web
```

On that computer, open `http://127.0.0.1:8060/` in a current Chromium browser and select **Short Only Algo Trading**. A remote tablet needs an authenticated HTTPS connection to the terminal. Click **Start strategy** to warm the closed candles and start paper trading. Use **Pause new entries** to continue monitoring existing stops. **Stop safely** drains open positions under their existing protection. Emergency closes ask for confirmation and require a fresh executable ask. Reopening the terminal restores open positions and starts their protection in paused-entry mode.

**Restart Strategy** pauses new entries and cancels pending entry work after confirmation. It closes open shorts using fresh executable asks with modeled slippage, tick rounding and fees. It archives the previous journal and starts scanning automatically with ₹1,00,000 capital and ₹400 base margin. Existing risk settings carry over. A saved maximum margin below ₹400, missing or stale asks, failed price recovery, or a failed storage write can prevent the restart.

Find earlier sessions under **Performance and trade journal → Trading Session History**. The archive stores confirmed funding and unresolved settlement timestamps under the original session ID. Pending funding is marked as provisional and does not delay the restart. If the first background check cannot settle every period, select **Reconcile funding** when more data is available. Delayed funding updates the archived session only. CSV and JSON exports include pending timestamps in UTC seconds.

For a **Portfolio backtest**, choose an IST date range and starting capital. Leave the symbol field blank for all eligible markets, or enter symbols such as `BTCUSD,ETHUSD`. Results appear in the **Report** selector. The worker processes one day at a time. You can cancel the run from the dashboard.

## Rules

- A fully closed 3-minute candle must have a fresh bearish 7/12 EMA crossover and close below EMA 30. There is no additional EMA slope check. Crossovers rejected by the trend filter cannot be reused.
- A qualified short opens at the next executable opportunity. Paper entries sell into visible bid depth. The buy-to-close stop monitors live asks and trades. Actual simulated fills include adverse tick rounding and configured slippage.
- Wilder ATR uses period 14. The stop starts at actual entry plus twice the signal candle's ATR. After successive completed candles, it is the lesser of the current stop and the new close plus that same distance. The stop is the sole normal exit. EMA crossings serve entry qualification.
- Each short uses ₹400 base margin and 20× leverage, so the intended starting value is ₹8,000 before contract rounding. The portfolio supports ten positions and at most one per instrument. It rejects contracts that lack verified 20×, margin, lot, or settlement metadata. Supported instruments are eligible linear USD and INR Delta India futures. Contracts with unsupported P&L or settlement formulas are shown as unavailable.
- The estimated loss includes adverse price movement, trading fees, GST, slippage and a funding reserve. The simulated stop fill must sit below the estimated isolated short liquidation price after the configured buffer. The estimate uses maintenance margin and cost reserves, and can differ from exchange liquidation rules. Gaps can exceed planned loss.
- Two consecutive confirmed net losses can double the margin for subsequent shorts. Available funds, the configurable maximum level and margin, and the drawdown gate constrain admissions. Existing sizes and margins stay fixed. Breakeven interrupts the loss count. A profitable trade resets the streak, and positive cumulative realized net P&L restores the configured base margin.
- Realized linear short price P&L equals `(entry − exit) × quantity × contract multiplier × INR conversion`. Fees use both executed notionals. Slippage is already reflected in fill prices and is reported separately. Positive funding is credited to shorts; negative funding is a debit. Missing funding keeps the trade and later realized results pending so the escalation sequence stays chronological.

## Replay and persistence

Backtests enter on the next eligible candle open. Highs are checked against the active short stop before using the candle close to lower it. A gap through the stop uses the opening price with execution costs. Where the historical feed cannot provide intrabar timing, same-time outcomes follow symbol order. Reconnection uses closed minute highs and opens to recover missed stops. Reconstructed trades are labeled and partial offline minutes remain unverifiable.

The browser uses **cryptoapp-short-only**, IndexedDB schema version 1. Its **state** store holds the settings and paper portfolio, including consumed signals, open positions, trailing-stop history and finalized or unsettled trades. Its **runs** store holds backtests and archived paper portfolios. Restart commits the archive and fresh portfolio in one transaction. Short Only has separate browser Web Locks for paper execution and archive reconciliation. The existing **cryptoapp-long-only** schema and strategy records are used as before. The historical **history** store in that database contains only public candles and can be reused by both backtests.

Export CSV for the complete trade journal, including each trailing-stop update. Export JSON for the full performance report, including settings, risk events, the equity and drawdown curves, and any open positions. Internally, and in CSV, direction `-1` means short. Clearing browser site data removes local journals.

Paper execution depends on the browser and public feed. Closing or suspending the page can interrupt it. The replay relies on historical candle ranges, present contract metadata, session INR conversion, modeled spread and slippage, and published funding. There is no exchange order client in this workspace.

## Coverage and files

- `web/long-only/app.mjs` mounts both workspaces with independently scoped controls, reports and configuration. `web/index.html` and `web/algo/algo.mjs` add the new navigation.
- `web/long-only/strategy.mjs`, `data.mjs`, `portfolio.mjs`, `paper.mjs` and `replay.mjs` handle directional signals, market requests, sizing, costs, stops, recovery and simulation.
- `web/algo/wire.mjs` and `web/app.js` share the market feed. `web/long-only/store.mjs` manages both databases and CSV exports.
- `tests/test_short_only.mjs` covers short-side formulas, fund and slot limits, journal ordering, and independent books. `tests/test_long_only_browser.py` exercises both workspaces, restart and reconnect protection, shared subscriptions and separate reports. `README.md` links to the setup guide.

```sh
node --test tests/test_*.mjs
CRYPTOAPP_TEST_URL=http://127.0.0.1:8060 CRYPTOAPP_CHROMIUM=/usr/bin/chromium \
  python3 -m unittest discover -s tests -p test_long_only_browser.py -v
```
