# Local setup

## Web terminal

Install Git and Python 3. Run these commands from a terminal.

```sh
git clone https://github.com/sonukhanna5724-ops/CryptoAppNew1.git
cd CryptoAppNew1
git switch feature/multi-market-timeframes
python3 -m http.server 8060 --bind 127.0.0.1 --directory web
```

On Windows, use `py -3` in place of `python3`. Open [http://127.0.0.1:8060](http://127.0.0.1:8060). The browser needs HTTPS access to `api.india.delta.exchange` and secure WebSocket access to `public-socket.india.delta.exchange`. Exchange access uses public market-data endpoints.

For a preview in Codex Cloud, start the same server on the environment's preview port and bind it to all interfaces. For port 8060, run the following command and open `http://127.0.0.1:8060` in the Cloud browser.

```sh
python3 -m http.server 8060 --bind 0.0.0.0 --directory web
```

## Plotly chart tools

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and use Python 3.9 or newer. The scripts declare their dependencies inline, and uv installs them on first run.

```sh
uv run charts/live_dash.py
uv run charts/btc_candles.py --symbol BTCUSD --resolution 5m --hours 24
```

Open [http://127.0.0.1:8050](http://127.0.0.1:8050) for Dash, or open `charts/output/BTCUSD_5m_24h.html` for the exported chart. Run either script with `--help` for its symbol, timeframe and other options.

## Market-data tools

Use the [Delta Exchange data guide](.agents/skills/delta-exchange-data/SKILL.md) for the Python and PowerShell commands. The Python history tool uses the standard library. Run the Python stream tool with `websocket-client` in an isolated environment:

```sh
uv run --with websocket-client .agents/skills/delta-exchange-data/scripts/stream_ws.py --channel v2/ticker:BTCUSD --seconds 15
```

## Regression tests

Use Node.js 20 or newer for the market-data tests. With the terminal running on port 8060, the browser tests exercise the same chart code against deterministic exchange responses. Set `CRYPTOAPP_TEST_URL` to test a different address. Where Chromium is already installed, set `CRYPTOAPP_CHROMIUM` to its executable path and skip the browser download.

```sh
node --test tests/test_market_data.mjs
uv run --with playwright playwright install chromium
uv run --with playwright -m unittest discover -s tests -v
```
