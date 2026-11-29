# Live terminal

The terminal uses public Delta Exchange India market data directly from the browser. No exchange account is needed. The market picker follows the live product catalog across all cursor pages and refreshes it about every five minutes while the tab is visible. It supports search by symbol, instrument name, underlying asset and contract type. The picker uses one bulk request for last prices, rolling 24-hour changes and volumes, refreshed about every 45 seconds while open. Missing quotes use a dash. Quote snapshots show their status and refresh time.

## Chart resolutions

| Display | REST and WebSocket candle source |
| --- | --- |
| 1m, 3m, 5m, 15m, 30m | Native |
| 1h, 2h, 4h, 6h | Native |
| 8h | Aggregated from 4h |
| 12h | Aggregated from 6h |
| 1D | Native `1d` |
| 3D | Aggregated from `1d` |
| 1W | Native `1w` |
| 1M | Aggregated from `1d` across calendar months |

Delta's REST history endpoint rejected 8h, 12h, 3d and 1M in live checks. Its public stream supports 12h separately. The terminal uses 6h source candles for both 12h history and streaming so they share the same aggregation rules. [Delta Exchange India API documentation](https://docs.delta.exchange/#get-historical-ohlc-candles), [public candlestick stream](https://docs.delta.exchange/#candlesticks)

The chart displays timestamps in IST. Bucket boundaries follow Delta's UTC candle timestamps. 8h and 12h start on UTC day boundaries and their corresponding intervals. 3D uses consecutive three-day UTC buckets anchored to the Unix epoch. Native weeks start Monday UTC. 1M starts on the first day of each UTC calendar month. Aggregation uses the first open, maximum high, minimum low, last close and sum of the constituent volumes where available. A new bar appears when the exchange supplies its first genuine source candle. A range with no returned trades stays empty.

## Use and recovery

- Start the web terminal from the repository root with `python3 -m http.server 8060 --bind 127.0.0.1 --directory web` and open [http://127.0.0.1:8060](http://127.0.0.1:8060).
- The browser remembers your market and timeframe. A link with `?symbol=ETHUSD` opens that market directly.
- Scroll or pan back to get earlier history. **Load earlier candles** also works on touch devices and when an instrument has no recent candles. Drag or zoom to inspect the chart and double-click to refit recent candles.
- One public WebSocket carries the selected symbol and its source resolution. Live candle and volume updates go directly to the chart series. The price panel distinguishes live updates, last known values and REST snapshots.
- REST requests recover missing candles after reconnect or an observed interval gap and verify recent history once a minute while the tab is visible. The browser caches the last eight chart selections and respects the exchange's rate-limit cooldown.
- Trade candles can be sparse for newly listed or illiquid instruments. If Delta returns no rows, the chart shows an empty range and allows earlier history when available.

The checked-in [TradingView Lightweight Charts™ 4.2.0 bundle](https://www.npmjs.com/package/lightweight-charts/v/4.2.0) is the unmodified standalone build. Its [Apache 2.0 license](vendor/LICENSE) and [upstream attribution notice](vendor/NOTICE) ship alongside it. The chart logo and linked footer attribution remain visible.
