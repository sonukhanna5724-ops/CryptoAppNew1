# Live terminal

The browser requests historical candles and ticker snapshots from the Delta Exchange India public REST API, and subscribes to public WebSocket trades, tickers and forming candles. The ticker includes the exchange's funding rate for supported symbols. History and ticker resync every 60 seconds and when the tab becomes visible.

| Timeframe | Window |
| --- | --- |
| 1m | 2 hours |
| 5m | 6 hours |
| 15m | 18 hours |
| 1h | 3 days |

The terminal displays times in IST. It defaults to `BTCUSD` and accepts a Delta Exchange India symbol via `?symbol=ETHUSD`. Hover the chart to inspect OHLC and volume. Pan or zoom to inspect a range and double-click to fit the window again. The layout adapts to phones and includes a manifest and icon for home-screen use.

Run `python3 -m http.server 8060 --bind 127.0.0.1 --directory web` from the repository root and open [http://127.0.0.1:8060](http://127.0.0.1:8060).

The checked-in [TradingView Lightweight Charts™ 4.2.0 bundle](https://www.npmjs.com/package/lightweight-charts/v/4.2.0) is the unmodified standalone production build. Its [Apache 2.0 license](vendor/LICENSE) and [upstream attribution notice](vendor/NOTICE) ship alongside it. The chart logo and linked footer attribution remain visible in the terminal.
