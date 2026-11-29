# Run Quant AI Signals

Use Python 3.12 and Git. From the repository root:

```sh
git switch feature/quant-ai-signals
python3.12 -m venv .venv
.venv/bin/python -m pip install --require-hashes -r quant/requirements.txt
```

Use `.venv\Scripts\python.exe` on Windows. Start these commands from the repository root in separate terminals. By default they share `.quant-data/signals.sqlite3`.

```sh
.venv/bin/python -m quant serve --host 127.0.0.1 --port 8060
.venv/bin/python -m quant worker
.venv/bin/python -m quant train
```

Open [http://127.0.0.1:8060](http://127.0.0.1:8060) and select **Quant AI Signals** below the chart. The worker is independent of the browser and first backfills BTCUSD. Training checks the available history and exits with a recorded insufficient-data result if needed. After confirming history, use `python -m quant train --repeat` in the same virtual environment to run the scheduled separate trainer, or schedule the one-shot command in an external process manager. `python -m quant worker --once` performs a catalog refresh and bounded historical collection without starting the stream.

| Variable | Default | Meaning |
| --- | --- | --- |
| `QUANT_DB` | `.quant-data/signals.sqlite3` | Database shared by server, worker and trainer |
| `QUANT_LOOKBACK_DAYS` | 14 | Rolling minute collection and training window, 1–90 days |
| `QUANT_EVENT_DAYS` | 2 | Short-lived public trade, book and quote retention |
| `QUANT_STALE_SECONDS` | 150 | Closed-candle age threshold for research |
| `QUANT_TRAIN_MINUTES` | 1440 | Training interval when using `--repeat` |
| `QUANT_PAPER_CAPITAL` | 10000 | Starting virtual USD balance |
| `QUANT_PAPER_RISK_BPS` | 50 | Virtual equity risk per position, in basis points |
| `QUANT_PAPER_EXPOSURE_PCT` | 20 | Maximum virtual notional as a percent of equity |

Use the same capital and risk settings for all processes sharing a database. A different virtual account configuration should use a new database. The program requires no Delta credentials.

## API and tests

The same-origin API exposes `GET /api/quant/v1/health`, `signals?symbol=BTCUSD`, `markets?q=bitcoin`, `models` and `paper`. API responses are uncached. The static chart also runs with the original static server. Its Quant section reports unavailable when the API is absent.

```sh
.venv/bin/python -m pip install playwright
.venv/bin/python -m playwright install chromium
.venv/bin/python -m unittest discover -s tests -v
node --check web/app.js
node --check web/quant.js
```

Set `CRYPTOAPP_CHROMIUM` to an installed Chromium executable to skip downloading a test browser. Tests use temporary SQLite files and deterministic exchange fixtures. They never share the research database.

## Codex Cloud preview

Start the collector and trainer as above. For the integrated browser use a free port and bind the terminal server to all interfaces.

```sh
.venv/bin/python -m quant serve --host 0.0.0.0 --port 8066
curl -fsS http://127.0.0.1:8066/api/quant/v1/health
```

Open `http://127.0.0.1:8066/#quant-signals` inside the Cloud Browser. A tablet needs a configured owner-only HTTP preview or access to the integrated browser. A local Cloud URL reaches only the Cloud machine. Treat Cloud as a development session.

## Future persistent host or AWS Lightsail

Plan a private HTTPS origin serving both web assets and the API. Give the collector, trainer, serving process and database directory separate process and file permissions as appropriate. Put a hardened reverse proxy or production-serving adapter in front of the API because the bundled Python HTTP server is for local or controlled preview use. Apply request limits and private access controls at that boundary. Use one collector and trainer per SQLite database with persistent local storage. Permit outbound HTTPS and WSS to Delta India's public hosts. Set service restarts, time synchronization, disk and worker budgets, and checks for heartbeat, minute coverage, and stale forecasts. Store a backup outside the filesystem failure domain. Use SQLite's online backup API or `sqlite3 database.sqlite3 '.backup backup.sqlite3'` for a live database and test the restore. Preserve or migrate UTC keys, immutable forecast/outcome identities, model digests, and lease semantics when adopting PostgreSQL.

The existing server-specific deployment scripts are outside this milestone. Any future Lightsail integration should use independently approved infrastructure and a private preview before production release.
