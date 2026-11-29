# Feature inventory

The independent release at `90d1e0c` is the baseline for the multi-market terminal.

| Surface | Current functionality |
| --- | --- |
| Web terminal | TradingView Lightweight Charts 4.2.0 candlesticks and color-coded volume, OHLC/volume crosshair legend, chart auto-fit and resize, pan/zoom and double-click reset, light responsive layout, mobile manifest/icon, and TradingView attribution. |
| Web market data | Searchable paginated Delta India live products with 24h market statistics, 15 timeframes, UTC-aligned aggregation, IST display, remembered market and timeframe, `?symbol=` links, incremental live candles and volume, backward history loading, reconnect and gap recovery. See [candle sources and boundaries](web/README.md#chart-resolutions). |
| Web price panel | Last trade, change direction and price color, 24-hour absolute and percentage change, live document title, connection status and reconnect. The terminal also displays funding for supported markets and timestamps REST ticker snapshots and live prices. |
| Plotly Dash | Separate server-rendered dashboard with configurable symbol, resolution, history, refresh interval, bind address and port. Includes Plotly candlesticks and volume, IST, window gain/high/low, last-price line, hover, zoom/pan persistence, live-candle countdown, trade direction and rate, mark, bid, ask, 24-hour change, 8-hour funding and reconnect. The Python server fetches public REST history. The browser streams trades, ticker and candles directly from Delta Exchange India. |
| Offline chart export | Configurable symbol, resolution, hours and output path. Writes an HTML file that embeds Plotly and displays candlesticks, volume, window change, high/low and IST. Fetching data requires exchange access. Opening the generated file works offline. |
| Historical data tools | Python and PowerShell helpers for public India and Global markets, resolution and date-range options, paged candles, chronological sorting, deduplication and CSV/JSON output. They support Delta's funding, mark-price, open-interest and index candle symbols. |
| Live data tools | Python and PowerShell helpers for public WebSocket channels, India/Global selection, symbol and message filters, heartbeat, timed captures and JSON lines output. The Python helper reconnects on interruption. |
| Technical analysis | OHLC, volume, high/low and period-change data were implemented. The baseline contained no calculated indicators such as moving averages or RSI, indicator settings, or strategy engine. |
| Trading | The baseline provided read-only market data. It contained no order entry, authenticated exchange requests, balances or positions. |
| Deployment | The baseline desktop launcher and static app remain available. Server-specific bootstrap, update and service files have been retired. The static site can be served anywhere from this repository, with the hosting requirements in [deploy/README.md](deploy/README.md). |

The source tree and available history contained no project-wide license file. The attributed, unmodified TradingView bundle is distributed with its own upstream license and notice.
