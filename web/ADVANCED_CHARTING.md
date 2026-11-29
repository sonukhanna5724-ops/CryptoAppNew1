# Advanced charting

Use **Chart type** beside the timeframe toolbar to switch between Candlestick, Heikin Ashi, Line, OHLC Bar, Renko and Point & Figure. The selected market and underlying timeframe are shared. Use **Chart settings** to change Renko and Point & Figure construction. The underlying timeframe in that panel controls the same source interval as the top toolbar. The settings store the two chart styles separately. **Reset to Defaults** stages default settings for the current type. **Apply** saves the changes.

## Time-based charts

- Candlestick and OHLC Bar display exchange OHLC. Line draws the exchange close for each candle. The line chart legend includes the source candle's OHLC for context.
- Heikin Ashi close is the mean of the four exchange OHLC values. Its open is the mean of the prior synthetic open and close. The first open is the midpoint of the first exchange candle's open and close. High is the maximum of exchange high and synthetic open/close. Low is the corresponding minimum.
- The live exchange price above the chart remains independent of chart construction. Volume always comes from underlying exchange candles. Event-based charts omit the volume overlay because one candle can produce several bricks or boxes. The existing terminal has no other technical indicator overlays to migrate.

## Price grid and settings

Renko and Point & Figure default to 1% logarithmic sizing and Close Only. Use a preset or enter a custom percentage from 0.01% to 50%. Reversal accepts whole numbers from 1 to 100. The standard defaults are two bricks for Renko and three boxes for Point & Figure. The source candle limit is adjustable from 200 to 10,000. The total brick or box limit is adjustable from 500 to 25,000. If a single candle would exceed the limit, the engine rejects that advancement and displays the limit error.

- **Percentage** uses level `P × (1 + p)^n`. The first valid completed close is `P`, `p` is the entered percentage divided by 100, and `n` is the signed grid index. Downward movement divides by the growth factor. Exact threshold crossings count, allowing a small floating-point tolerance in grid-index space.
- **Fixed** uses `P + n × size`, anchored to the first valid completed close. The size must align to the exchange tick when the market's tick is available. For a given sizing method, candles with nonpositive or malformed prices are skipped.
- **ATR Renko** uses the first 14 valid completed candles. True range is the greatest of high minus low and the absolute gaps from high or low to the prior close. The first true range is high minus low. The grid starts at the 14th close with a fixed step equal to the mean true range times the chosen multiplier. This is an initialization method. The engine keeps that step for the rest of the replay.
- Percentage and ATR thresholds remain unrounded because independently rounding each level would distort their grids. Axis labels use enough precision to distinguish adjacent levels. The hero price uses the exchange tick format.

### Renko

A continuation adds a brick for every whole interval crossed from the last close. A reversal requires the configured number of intervals in the opposite direction from that close. Its first brick ends at the reversal threshold and opens one interval before that threshold. With 10-point bricks, a bullish brick from 100 to 110 can continue at 120 or reverse at 90. A move back to 100 qualifies for neither. A bearish reversal at 90 draws the brick from 100 to 90. Further movement in the same direction adds consecutive bricks. A single source candle can produce multiple bricks at the same original source timestamp.

When enabled, the provisional preview shows the first qualifying brick from a fresh forming source candle as a dashed outline. It disappears when the forming move fails to qualify, the feed goes stale, or the candle closes. Preview calculations leave the confirmed state untouched.

### Point & Figure

An X column adds boxes at higher levels. An O column adds boxes at lower levels. A reversal starts an opposite column one interval past the old extreme in the new direction, then adds every crossed box through the new extreme. With 10-point boxes and a three-box reversal, a column ending at 110 extends at 120. A move to 90 stays in the same column. A move to 80 starts an O column with boxes at 100, 90 and 80.

Columns retain their first and most recent plotted source candle timestamps. The active column can grow as additional candles close. Existing boxes and completed columns retain their levels. The price grid aligns X and O symbols by box level. At low zoom the renderer draws a subset of grid lines to keep the chart readable.

### Close Only and High–Low

Close Only tests the source close against the thresholds. High–Low tries continuation first using the high for an uptrend or low for a downtrend. It checks reversal with the other extreme only if continuation fails. A qualifying candle produces one directional leg. During initialization, if both extremes qualify, the close must have crossed the first threshold on one side to select a direction. Otherwise the engine skips that candle. These rules resolve ambiguity without assuming the market traded the high before the low or vice versa.

## Live data and event rendering

The terminal uses one public WebSocket for the selected symbol and native source resolution. It uses the same REST candle pages for charting, missed intervals and reconnect recovery. Both event charts advance only after REST has returned a source candle requested at or after its close. For an aggregate, the selected interval also has to have ended. Available source candles are combined across the verified time range. Empty intervals never get synthetic OHLCV.

While viewing an event chart, the terminal requests completed history shortly after the selected interval ends. Periodic reconciliation and reconnects use the same verified input. A confirmed source snapshot is held for the browser session. Normal stream ticks and revised versions of an already confirmed source candle do not change rendered history. Earlier-history loads can change the seed and replay the chart. If Delta returns a previously missing candle inside the processed range, a replay incorporates that real candle. A fresh session can also pick up corrections the exchange made after the original confirmation.

Lightweight Charts 4.2 custom series draw the bricks and separate X/O columns. The horizontal axis counts events, with equal spacing for each brick or column. Source candle opening times of the events appear in the crosshair and legend in IST. They do not represent an intrabar trade timestamp. Color, scrolling and zoom work with the regular chart controls. `renko.mjs` and `point-figure.mjs` expose structured grid indices, prices, direction and source times as pure data for future scanners.

## Published methodology and compatibility

- Prashant Shah's Renko notes describe discrete steps, two-brick reversals, High–Low continuation precedence and percentage sizing. The automated exercise reproduces the initial published placements when seeded at the example's round level of 100. This terminal seeds the grid from the observed close, so the example's literal first quote of 99.15 yields different thresholds and does not reverse at 99.90. [Renko Chart Analysis, Part I](https://definedge.com/media/Renko%20Chart%20Analysis_Part%20I.pdf) · [Definedge Renko construction](https://gurukul.definedgesecurities.com/shelf/renko-chart/chapters/construction)
- The initial published 10-point, three-box P&F exercise matches the automated test, including the first X extension to 2350 and the O reversal down to 2310. The terminal compounds percentage steps and follows the documented continuation-first High–Low convention. [Definedge P&F construction exercise](https://shelf.definedgesecurities.com/point-figure-chart/introduction-point-figure-chart/construction-exercise/) · [Box value, timeframe and settings](https://shelf.definedgesecurities.com/point-figure-chart/introduction-point-figure-chart/box-value-timeframe-chart-settings/)
- TradePoint's internal percentage rounding, seed selection and bar history were unavailable for parity tests. Those conventions can produce different levels or events. The implementation follows the explicit conventions above. [TradePoint charting documentation](https://www.definedgesecurities.com/new-features/tradepoint-desktop/)
- The terminal uses the documented Delta India REST intervals for history. The public stream also supports 12h. The terminal aggregates 12h from 6h for consistent history and live inputs, and aggregates 8h, 3D and calendar 1M as detailed in the [interval table](README.md). [Delta history API](https://docs.delta.exchange/#get-historical-ohlc-candles) · [Public candlestick stream](https://docs.delta.exchange/#candlesticks)

## Codex Cloud preview

Start the repository's static server inside the selected Cloud environment. Use an available owner-only HTTP Preview port and bind the server to all interfaces, for example port 8060 if that is the configured port.

```sh
python3 -m http.server 8060 --bind 0.0.0.0 --directory web
```

Use the preview URL shown for that port in Codex. If your Cloud environment editor offers **HTTP Previews**, add the app's port under **Edit Environment → HTTP Previews** and apply it to the chat. With the Cloud desktop, open the app inside its remote browser at the loopback URL. A tablet's own loopback address reaches only the tablet. The Cloud environment used for this feature had no configured HTTP preview portal. The existing hosted terminal is independent of this development branch.
