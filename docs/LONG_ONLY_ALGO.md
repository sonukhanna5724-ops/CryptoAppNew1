# Long Only Algo Trading

The **Long Only Algo Trading** tab runs one shared simulated portfolio on Delta Exchange India public futures data. It uses the terminal's existing market catalog, exchange clock, WebSocket, chart library, and validated candle reader. The existing EMA strategy retains its own portfolio, controls, and journal. The long-only strategy has its own browser database and no order client or credential handling.

## Start

From the repository root, run:

```sh
python3 -m http.server 8060 --bind 127.0.0.1 --directory web
```

Open `http://127.0.0.1:8060/` in a current Chromium browser on the machine running the server, then select **Long Only Algo Trading**. Use an authenticated HTTPS connection for a remote device. Browser paper trading uses Web Locks to prevent two tabs from writing the same portfolio. Production browser storage is local to its URL and profile.

- **Start strategy** begins catalog scanning, closed candle warm-up, and public WebSocket monitoring. **Pause new entries** leaves positions protected. **Stop safely** closes admission and keeps watching trailing stops until the portfolio is flat. **Emergency close** asks for confirmation and requires a fresh bid.
- **Restart Strategy** pauses new entries and cancels pending entry work. Confirm the dialog to close existing positions at fresh public bids with the normal paper slippage, tick rounding, fees and GST. The old session is archived with its final P&L. A new session starts automatically with ₹1,00,000 capital and ₹400 base margin. Configured escalation, drawdown, execution and liquidation safeguards carry over. A saved maximum margin below ₹400 blocks restart until the settings permit the restored base margin.
- Open **Trading Session History** under **Performance and trade journal** to see archived session IDs, start and end times in IST, final net P&L and trade counts. **View session report** opens the full journal and charts for that session. If funding is pending, select **Reconcile funding** once Delta has published the missing data. Choose **Current paper portfolio** to return to the active session. Some archives created before session timestamps were recorded have incomplete date fields.
- **Reset simulation** starts a fresh portfolio when stopped and flat. It archives the prior journal. To change the base margin or other settings, stop and close open positions, then use **Save settings**. Starting capital changes require a reset.
- To run a **Portfolio backtest**, choose dates in IST and optional comma-separated symbols. A blank symbol field uses all currently eligible instruments. The browser worker loads one day at a time, and long ranges can take time because requests are paced to respect Delta's rate limits. Saved runs and paper archives are available in the **Report** selector. CSV contains the complete journal and serialized stop history. JSON also includes the equity curve, settings, risk events and any open positions.
- Keep the terminal tab open for paper monitoring. If the browser suspends it or the socket disconnects, new entries wait for recovery. Reloading automatically resumes protection of saved open positions in paused-entry mode. Review the restored state and choose **Resume strategy** for future signals.

## Strategy and execution

| Default | Value |
| --- | --- |
| Starting capital | ₹100,000 |
| Base margin | ₹400, or 0.4% of starting capital at setup |
| Target notional | ₹8,000 at 20× before lot rounding |
| Position limit | Ten longs across the portfolio, one per instrument |
| Bars and trend | Closed 3-minute candles; EMA 7, 12 and 30 |
| Stop | 2 × Wilder ATR 14 taken from the signal candle |
| Entry order | First eligible execution window following a fresh 7-over-12 crossover above EMA 30 |
| Normal exit | Active ATR stop only |
| Safety limits | Maximum level 7, ₹51,200 per new position, pause new entries at 25% maximum drawdown |

The EMA calculation uses the existing SMA-seeded terminal implementation. ATR starts with the mean of the first 14 true ranges after an initial reference close and then applies Wilder smoothing. Inputs reset across missing buckets. REST closure is checked against the exchange clock, with a small delay after the boundary for publication. The live cycle requests every eligible contract and groups same-candle candidates by symbol for deterministic slot allocation. It leaves a gap when required data cannot be verified. Startup and reconnect warm-up cannot create historical paper entries.

Entry prices in paper mode use public ask depth, with a midpoint reference, configured residual slippage, and adverse tick rounding. Insufficient visible depth causes rejection. Open-position stops monitor both fresh trades and bids through the shared public WebSocket. A stop fill uses its triggering bid or observed trade, adjusted for modeled slippage and, for trades, half the assumed spread. There is no assumed fill at the stop if the market has already gapped through it. The fixed ATR distance is measured from the actual simulated entry and is unchanged for that trade. A later closed candle raises the stop only when its close minus the fixed distance is higher. Bearish crosses and EMA 30 breaches do not exit a position.

All operational perpetual and dated futures appear in the scanner. Entry eligibility requires a supported linear contract, compatible USD or INR denomination and settlement, public margin and lot metadata, and at least 20× isolated leverage at the intended tier. The engine uses Delta's session conversion for USD positions, with an optional manual INR-per-USD setting. Quantity is rounded down to the permitted increment. The engine checks actual notional, the position limit, available margin and costs, and distance from an estimated isolated liquidation boundary. The latter uses the published maintenance margin, reserved fees and funding, and an adjustable buffer. Exchange liquidation systems can differ. A close below the stop can create losses beyond the planned margin; any simulated loss is carried into portfolio equity.

The market simulator uses the configurable taker reference of 5 bps and 18% GST on each side's fee. At ₹8,000 and equal notionals that gives ₹9.44 round trip before spread, slippage and funding. The 2-bps maker input records the reference schedule; these simulated entries and exits use market execution. Fees, GST, slippage and signed funding are separate fields. Historical funding uses published settlement rates and the prior completed candle close as the settlement-price proxy. If a trade closes before funding can be verified, its net result and later closing-sequence results remain pending. New entries are blocked while relevant funding is uncertain. The paper engine retries settlements from Delta's public history.

## Escalation, recovery and historical execution

After every two consecutive confirmed net losses, the next entry's margin doubles if the available margin and configured limits allow it. Current positions keep their original margin, size and stop. A non-losing trade interrupts the sequence. A profitable trade restores the base margin only when cumulative settled realized P&L is strictly positive. The base margin remains fixed independently of equity. A missing settlement cannot change the loss sequence before it is recovered.

On feed loss, restart or a long quote gap, the paper engine checks recent closed 1-minute candles, reconstructs open and intrabar-stop events in chronological order, and updates trailing stops at completed 3-minute boundaries. Reconstructed exits are labeled. Partial offline minutes are unverifiable. An unrepaired gap on an open instrument pauses new entries. The replay has no intrabar tick history, so a 3-minute candle first evaluates the old stop against the open and low, then updates the stop at the close. Entries use the next available candle open and incur the configured historical spread and slippage. Unknown periods are reported. Simultaneous entries and ambiguously timed exits use symbol order. Backtests use the current contract catalog and contract specifications; assumptions about past spread, fee schedules, INR conversion and survivorship can affect results. Final open positions remain marked, and realized statistics exclude them.

### Storage

IndexedDB **cryptoapp-long-only**, schema version 1, has three object stores:

| Store | Records |
| --- | --- |
| `state` | Paper portfolio, current positions, consumed signals, loss state, settings and journal |
| `runs` | Backtests and archived paper portfolios |
| `history` | Complete, independently cached historical candle ranges |

The paper state is written atomically. Restart commits the archive, new settings and new portfolio in one transaction and preserves saved backtests and cached market history. The new session requires a qualifying candle closed after the restart. Any available indicator warm-up is reused. A stale bid, failed price recovery or failed storage write prevents the restart from committing. The current session stays paused and keeps monitoring its positions while market data permits.

Restart carries confirmed funding and unresolved settlement timestamps into the archived journal. It tries to reconcile the archive after the new session starts. Rates and prior minute closes are required for settlement. Available periods are recorded as they become verifiable, and the final net result stays pending until the remaining periods settle. Reconciliation only writes to the selected archive. The archive export includes unresolved timestamps in UTC seconds. Clearing browser data removes local journals; export files first.

### Tests

```sh
node --test tests/test_*.mjs
CRYPTOAPP_TEST_URL=http://127.0.0.1:8060 CRYPTOAPP_CHROMIUM=/usr/bin/chromium \
  python3 -m unittest discover -s tests -p 'test_long_only_browser.py' -v
```

A real-data smoke test can check that the live catalog and quote list populate, then run a BTCUSD backtest for a short completed date range. A portfolio replay is a simulation and public market data is its only price source.

### Implementation files

- `web/long-only/strategy.mjs`, `portfolio.mjs`, and `data.mjs` implement indicators, signals, position sizing, risk, trailing stops, funding, and contract checks.
- `web/long-only/paper.mjs`, `replay.mjs`, and `replay-worker.mjs` implement live simulation, reconnect recovery, and chronological backtests.
- `web/long-only/store.mjs`, `app.mjs`, and `style.css` provide persistence, CSV export, controls, and reports.
- `web/index.html`, `web/app.js`, `web/market-data.mjs`, `web/algo/wire.mjs`, and `web/algo/algo.mjs` connect terminal navigation, additive public contract metadata, and shared WebSocket subscriptions.
- `tests/test_long_only.mjs` and `tests/test_long_only_browser.py` cover core behavior and browser workflows. `README.md` links to this guide.
