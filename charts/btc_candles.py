# /// script
# requires-python = ">=3.9"
# dependencies = ["plotly>=5.20"]
# ///
"""Bitcoin candlestick chart from Delta Exchange (public API, no login).

Writes a single self-contained HTML file with plotly.js embedded, so it opens offline.

    uv run charts/btc_candles.py                       # BTCUSD, 5m, last 24h
    uv run charts/btc_candles.py --hours 48 --resolution 15m --symbol ETHUSD
"""
import argparse
import json
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import plotly.graph_objects as go
from plotly.subplots import make_subplots

BASE = "https://api.india.delta.exchange"
IST = timezone(timedelta(hours=5, minutes=30))


def fetch_candles(symbol: str, resolution: str, hours: int) -> list[dict]:
    end = int(time.time())
    start = end - hours * 3600
    query = urllib.parse.urlencode(dict(symbol=symbol, resolution=resolution, start=start, end=end))
    req = urllib.request.Request(BASE + "/v2/history/candles?" + query, headers={"User-Agent": "CryptoAppNew1/0.1"})
    with urllib.request.urlopen(req, timeout=20) as r:
        body = json.load(r)
    if not body.get("success"):
        raise SystemExit(f"Delta API error: {body.get('error')}")
    return sorted(body["result"], key=lambda c: c["time"])  # API returns newest first


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--symbol", default="BTCUSD")
    p.add_argument("--resolution", default="5m")
    p.add_argument("--hours", type=int, default=24)
    p.add_argument("--out", default=None)
    a = p.parse_args()

    c = fetch_candles(a.symbol, a.resolution, a.hours)
    if not c:
        raise SystemExit("No candles returned; check the symbol and resolution.")
    x = [datetime.fromtimestamp(k["time"], IST) for k in c]
    o, h, l, cl, v = ([float(k[f] or 0) for k in c] for f in ("open", "high", "low", "close", "volume"))
    up = [cl[i] >= o[i] for i in range(len(c))]

    fig = make_subplots(rows=2, cols=1, shared_xaxes=True, row_heights=[0.78, 0.22], vertical_spacing=0.03)
    fig.add_trace(go.Candlestick(x=x, open=o, high=h, low=l, close=cl, name=a.symbol,
                                 increasing_line_color="#1baf7a", decreasing_line_color="#e34948"), row=1, col=1)
    fig.add_trace(go.Bar(x=x, y=v, name="Volume", showlegend=False,
                         marker_color=["#1baf7a" if u else "#e34948" for u in up], opacity=0.5), row=2, col=1)

    chg = cl[-1] - o[0]
    pct = f"{chg / o[0] * 100:+.2f}%" if o[0] else "—"
    fig.update_layout(
        title=f"{a.symbol} {a.resolution} candles, last {a.hours}h (Delta India) | last {cl[-1]:,.1f} "
              f"({chg:+,.1f}, {pct}) | high {max(h):,.1f} low {min(l):,.1f}",
        template="plotly_white", height=650, margin=dict(l=50, r=30, t=60, b=40),
        xaxis_rangeslider_visible=False, hovermode="x unified",
    )
    fig.update_yaxes(title_text="Price (USD)", row=1, col=1)
    fig.update_yaxes(title_text="Volume", row=2, col=1)
    fig.update_xaxes(title_text="Time (IST)", row=2, col=1)

    out = Path(a.out or f"charts/output/{a.symbol}_{a.resolution}_{a.hours}h.html")
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.write_html(out, include_plotlyjs=True, full_html=True)  # True = embed plotly.js -> works offline
    print(f"{len(c)} candles -> {out.resolve()} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
