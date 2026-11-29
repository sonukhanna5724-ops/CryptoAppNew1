# CryptoAppNew1

A read-only trading terminal with a searchable Delta Exchange India catalog, 15 chart timeframes and live candlesticks from public market data. The primary terminal is a static TradingView Lightweight Charts app. The Plotly Dash dashboard, offline HTML chart exporter, and market-data command-line tools are also available.

```sh
python3 -m http.server 8060 --bind 127.0.0.1 --directory web
```

Open [http://127.0.0.1:8060](http://127.0.0.1:8060). Use [`?symbol=ETHUSD`](http://127.0.0.1:8060/?symbol=ETHUSD) for a different Delta Exchange India contract.

- [Local setup, optional dependencies, and test commands](SETUP.md)
- [Feature inventory and audit](FEATURES.md)
- [Web terminal and attribution](web/README.md)
- [Requirements for a future deployment](deploy/README.md)
