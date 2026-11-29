# Quant AI Signals architecture

## Repository audit

The development branch starts at GitHub `main` commit `b965fd1`. That revision has a static TradingView Lightweight Charts 4.2 web terminal with 1m, 5m, 15m and 1h buttons and a `?symbol=` URL override. It also has a separate Plotly Dash viewer, an offline HTML exporter, public Delta helpers and a legacy static deployment. The separate multi-market feature branch is outside this base. The existing chart, Dash tools and deployment scripts stay in place. There was no model backend, indicator library, test suite or data store on `main`. TA-Lib was unavailable in the Cloud Python environment. The research code uses a numerically tested NumPy implementation of the initial indicators.

The chart's live browser feed and the independent collector share the Delta India data source. The collector uses the documented compact public WebSocket and REST rather than depending on a tab. It keeps exchange timestamps, receipt times, and provenance. The chart's existing delivery path remains static and usable without the collector. [Delta India API](https://docs.delta.exchange/)

## Processes and ownership

| Process | Responsibility |
| --- | --- |
| `python -m quant serve` | Serve the existing terminal and a same-origin read-only Quant API. |
| `python -m quant worker` | Refresh catalog metadata, collect BTCUSD public events, recover and reconcile closed candles, record research predictions and resolve matured outcomes. |
| `python -m quant train` | Fit and calibrate versioned BTCUSD challenger models in a separate process. |

SQLite holds exchange candles, short-lived market events, catalog metadata, worker status, feature snapshots, model artifacts, training evaluations, shadow predictions and their immutable outcomes. Schema versions support forward migrations. WAL allows concurrent reads while workers write. Back up with SQLite's online backup API. A PostgreSQL migration would replace the storage adapter and SQL migrations while preserving candle identity, UTC units, unique model/prediction keys and separate predictions/outcomes.

## Milestone scope

The initial milestone covers BTCUSD ingestion and shadow research. It deliberately gates off actionable signals. The dashboard distinguishes catalog discovery, monitored data, historical evaluation and forward research. Promotion, expanded training coverage and production hosting follow the requirements in the implementation report once their prerequisites are validated.
