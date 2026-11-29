# Algo Trading

Open **Algo Trading** beside **Charts**. This section uses virtual funds and public Delta Exchange India data. It runs in the browser. The chart terminal, market picker, 15 intervals and six chart types share the existing public feed.

The Cloud development preview shows the analytics panel after a capital-constrained run on public Delta India history across all five markets.

![Algo Trading preview with a genuine historical backtest](../docs/algo-trading-preview.jpg)

## Default strategy

EMA 7-12-30 Crossover uses genuine completed 3-minute OHLC candles. Each EMA is seeded with its first simple average and then updated with multiplier 2 / (period + 1). The strategy fetches up to 120 preceding bars for warm-up. A missing 3-minute bar resets the EMA sequence until it has enough actual contiguous observations.

A fresh bullish crossover requires EMA7 ≤ EMA12 on the preceding bar and EMA7 > EMA12 on the signal bar. Long entry additionally requires the signal close above EMA30. The short rules are symmetric. A rejected trend filter does not carry forward. The stop is the immediately preceding candle's low for long or high for short. It is frozen at entry. The target is three initial price-risk distances by default, with ticks rounded outward.

A live public trade that meets a stop or target triggers a simulated exit without waiting for the candle. An opposite crossover exits on a fresh price following the confirmed close even if the EMA30 entry filter fails. The exit updates realized P&L and recovery before any opposite entry is sized. Paused entries still permit stops, targets and crossover exits. A signal rejected by the portfolio is discarded. At a common timestamp the simulator processes exits before new entries, using BTC, ETH, SOL, RARE, EVAA as its tie order.

## Market specifications and sizing

The selector matches the public product catalog's underlying, contract unit, and USD quoting/settlement with linear perpetual contract metadata. A market with an ineligible contract, missing size information or reduce-only status shows as unavailable. Native 3m history was verified. The fallback for an exchange schema rejection aggregates only complete, UTC-aligned groups of three native 1m rows.

| Coin | Verified instrument | Underlying per contract | Price tick | Published position limit |
| --- | --- | ---: | ---: | ---: |
| BTC | BTCUSD | 0.001 | 0.5 | 125,000 |
| ETH | ETHUSD | 0.01 | 0.05 | 162,683 |
| SOL | SOLUSD | 1 | 0.0001 | 11,111 |
| RARE | RAREUSD | 100 | 0.00001 | 98,000 |
| EVAA | EVAAUSD | 1 | 0.0001 | 295,000 |

Each entry reserves the full allocation. Initial capital defaults to ₹10,00,000 with ₹5,00,000 reserved per position and at most two positions. The risk budget is 1% of allocation, or ₹5,000 initially. A 3:1 reward-to-risk ratio gives the initial ₹15,000 gross target budget. Rounded quantity can make actual risk and target earnings smaller. Quantity is the largest whole contract count that fits the monetary stop budget including modeled charges, reserved capital, the published position limit, and the published base maximum-leverage notional. The model uses the stricter of the contract's minimum initial margin and the user’s leverage cap, which defaults to 2×. Gap fills can exceed planned risk.

Each run records the public Delta INR settlement conversion available at its start or a rate explicitly entered in Settings. The observed public rate was ₹85 per USD. A single run uses that rate consistently to calculate INR amounts. Fees default to each contract’s public taker rate. Set an inclusive per-side fee override if your accounting should include additional taxes or charges. Slippage is modeled as an adverse adjustment and rounded at the price tick. It is shown separately from fees.

## Capital recovery and account reporting

After two consecutive stop exits with nonpositive net P&L, the next allocation doubles and the counter resets. Maximum level is six by default and a configurable allocation cap also applies. A profitable trade clears the counter. Allocation resets to its original value only when combined realized P&L becomes strictly positive after that profitable trade. A losing crossover breaks the sequence by default, with a setting to preserve it. Open positions retain their original quantity and allocation.

Capital-constrained runs reject a trade when cash remaining after current reservations and positive funding balances cannot cover its required allocation. Hypothetical runs add exactly the simulated shortfall and record the deposit separately. Cumulative realized P&L and drawdown exclude such deposits. The equity curve includes deposits, and the journal exports the entry allocation, actual planned risk, margin, notional and recovery events.

## Backtesting

1. Open **Strategy Settings** and review initial capital, risk, slots, reward, fees, slippage, funding mode and recovery caps.
2. Open **Backtesting**, choose the IST first and last day and select the coins. The maximum requested range is 90 days. Results use data only through the last closed candle.
3. Select **Run backtest**. The worker reports progress and supports cancellation. It considers the next candle open for a fresh signal. If the immediate next candle is missing, it drops that signal rather than filling later. Long positions with an opening stop gap use the actual historical open as the fill reference, with adverse slippage afterward.
4. Inspect the run in **Trade Journal** or **Performance Analytics**. Select **View chart** to see the EMA overlays, entry and exit markers, stop and target. Trades spanning more than a week open separate entry and exit windows. Any positions still open at the end remain open in the saved result and its ending equity.

When both brackets are touched in a 3m candle, the worker asks Delta for all three underlying 1m bars. If the order remains unknown, the simulation uses stop first and flags the trade. A fill reconstructed from OHLC is timestamped at the opening when an opening gap triggered it, or at the end of the observation interval when its exact intrabar time is unavailable. No blank candles are filled or priced. Gap and funding-observation counts appear alongside results.

## Live Paper Trading

1. Open **Live Paper Trading** and select **Start paper trading**. The application warms up the EMAs from public history and listens to public trade and funding updates over the chart's existing socket.
2. **Pause new entries** keeps monitoring existing positions. **Resume** admits future fresh entries. **Stop** suspends paper execution and keeps the account saved. Paper trading requires a visible connected tab. Position marks are identified as last marks when execution or quotes are stale. Public trade ticks are briefly ordered by exchange time across markets. A packet that arrives behind the processed stream does not create a backdated fill.
3. On reopening, positions are restored into a stopped session. Start to check the gap. For the latest three days, available closed 1m candles and verified 3m crossovers can reconstruct exits or approximate a funding observation. Partial minutes and unavailable prices cannot establish event order. Reconstructed fills are flagged. New entries are never replayed from offline periods.
4. **Open Positions → Square off** uses a fresh public trade as its simulated fill reference after confirmation. Square off all positions, then stop and reset. A confirmed reset archives the completed journal and creates an empty session the next time you start.

One tab can own the paper account at a time. The app uses Web Locks and requires a secure browser context, including normal HTTPS or localhost. If the browser does not provide that API, backtests and journal review remain available.

## Data quality, storage and limits

Funding is an estimate from published rates and nearby market prices at each contract’s scheduled UTC settlement. Historical replay uses the previous hourly rate candle and last available adjacent price. Missing observations are reported and carry no fabricated payment. This model uses today's published product metadata rather than reconstructing historical rule changes, tier schedules, tax schedules or historical INR rates. It does not model market depth, partial fills, liquidation, or exchange order priority. Slippage and next-open fills are modeling assumptions.

IndexedDB stores settings, paper state, independent runs and journals in the current browser origin. CSV exports every matching trade. JSON exports all recorded books and run metadata. Import restores records as a read-only archive for review, leaving the active paper account intact. Clearing browser data or changing browsers/origins can remove access to stored records. Browser storage is not synced to GitHub.

## Architecture and preview

| Component | Files |
| --- | --- |
| Market metadata, validated candles and shared feed | `market-data.mjs`, `algo/data.mjs`, `algo/wire.mjs` |
| EMA strategy and portfolio accounting | `algo/strategy.mjs`, `algo/portfolio.mjs` |
| Chronological worker replay and live paper execution | `algo/replay.mjs`, `algo/replay-worker.mjs`, `algo/paper.mjs` |
| Durable state, exports and analytics | `algo/storage.mjs`, `algo/analytics.mjs` |
| Terminal navigation, dashboards and chart overlay | `index.html`, `app.js`, `algo/algo.mjs`, `algo/algo.css` |

Run the static preview from the repository root.

```sh
python3 -m http.server 8069 --bind 127.0.0.1 --directory web
```

Open `http://127.0.0.1:8069/` on the same computer. Inside Codex Cloud, use the shared Chrome preview for this loopback address. An Android device needs a configured authenticated HTTP preview for the Cloud environment. The private hosted terminal has its own release.

- [Delta Exchange India API and public market endpoints](https://docs.delta.exchange/)
- [Delta funding settlement schedule](https://www.delta.exchange/support/solutions?articleId=80001183756&categoryId=80000464977&folderId=80000726949)
- [Delta funding rate calculation](https://www.delta.exchange/support/solutions?articleId=80001199725)
