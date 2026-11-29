# Future deployment

The primary terminal is a static site. To host it, choose an independent static host and serve the contents of `web/` from an approved revision of [CryptoAppNew1](https://github.com/sonukhanna5724-ops/CryptoAppNew1), including `vendor/`, the manifest and icon. Use HTTPS and allow the frontend to connect to:

- `https://api.india.delta.exchange` for candles and ticker snapshots
- `wss://public-socket.india.delta.exchange` for streaming
- `https://fonts.googleapis.com` and `https://fonts.gstatic.com` for optional fonts, with system fonts as fallback

Use the host's normal static file serving and configure the desired domain, TLS and access rules. Verify the chart, timeframe changes, live price, funding, and attribution at the final URL. Keep the previously deployed revision available for rollback.

Hosting the optional Dash dashboard also requires Python with the script's Dash and Plotly dependencies, a production WSGI setup and outbound HTTPS access to the Delta REST API from the host. The dashboard's WebSocket connections to `wss://socket.india.delta.exchange` run in the viewer's browser.

Local and Codex Cloud previews use their own development server. Production infrastructure is deferred.
