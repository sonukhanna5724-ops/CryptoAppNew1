# /// script
# requires-python = ">=3.9"
# dependencies = ["dash>=2.17", "plotly>=5.20"]
# ///
"""Live candlestick chart (Dash) from Delta Exchange's public API, with no login.

Shows the last N hours of candles and refreshes every few seconds, so the current
candle moves live. Zoom and pan are kept across refreshes.

    uv run charts/live_dash.py                                    # BTCUSD 5m, last 6h, http://127.0.0.1:8050
    uv run charts/live_dash.py --symbol ETHUSD --hours 12 --refresh 3
    uv run charts/live_dash.py --host 0.0.0.0 --port 8050        # reachable from other machines
"""
import argparse
import json
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

import plotly.graph_objects as go
from dash import Dash, Input, Output, dcc, html, no_update
from plotly.subplots import make_subplots

BASE = "https://api.india.delta.exchange"
IST = timezone(timedelta(hours=5, minutes=30))
UP, DN = "#1baf7a", "#e34948"

p = argparse.ArgumentParser()
p.add_argument("--symbol", default="BTCUSD")
p.add_argument("--resolution", default="5m")
p.add_argument("--hours", type=float, default=6)
p.add_argument("--refresh", type=float, default=30,
               help="seconds between full REST resyncs (the forming candle streams live over WebSocket)")
p.add_argument("--host", default="127.0.0.1")
p.add_argument("--port", type=int, default=8050)
ARGS = p.parse_args()


def get(path: str) -> dict:
    req = urllib.request.Request(BASE + path, headers={"User-Agent": "CryptoAppNew1/0.1"})
    with urllib.request.urlopen(req, timeout=10) as r:
        body = json.load(r)
    if not body.get("success"):
        raise RuntimeError(body.get("error"))
    return body["result"]


def candles() -> list[dict]:
    end = int(time.time())
    start = end - int(ARGS.hours * 3600)
    query = urllib.parse.urlencode(dict(symbol=ARGS.symbol, resolution=ARGS.resolution, start=start, end=end))
    rows = get("/v2/history/candles?" + query)
    return sorted(rows, key=lambda c: c["time"])  # API returns newest first; last row is the forming candle


WS_URL = "wss://socket.india.delta.exchange" if "india" in BASE else "wss://socket.delta.exchange"
CARD = {"background": "#f4f3ef", "borderRadius": "10px", "padding": "10px 14px", "minWidth": "110px"}
LBL = {"fontSize": "12px", "color": "#898781"}
VAL = {"fontSize": "17px", "fontWeight": 500, "fontVariantNumeric": "tabular-nums"}


def stat(label: str, field: str):
    return html.Div(style=CARD, children=[html.Div(label, style=LBL), html.Div("…", style=VAL, **{"data-f": field})])


# Live price panel. Its values are filled in the browser by assets/live_price.js over Delta's public WebSocket.
live_price = html.Div(
    id="live-price", **{"data-symbol": ARGS.symbol, "data-ws": WS_URL},
    style={"border": "1px solid #e1e0d9", "borderRadius": "12px", "padding": "14px 16px", "margin": "4px 0 14px"},
    children=[
        html.Div(style={"display": "flex", "alignItems": "center", "gap": "8px", "fontSize": "12px", "color": "#52514e"}, children=[
            html.Span(style={"width": "8px", "height": "8px", "borderRadius": "50%", "background": "#898781",
                             "display": "inline-block"}, **{"data-f": "dot"}),
            html.Span("Connecting…", **{"data-f": "status"}),
            html.Span("", className="lp-rate", style={"marginLeft": "auto"}, **{"data-f": "rate"}),
        ]),
        html.Div(style={"display": "flex", "alignItems": "baseline", "gap": "12px", "flexWrap": "wrap", "margin": "6px 0 10px"}, children=[
            html.Span(f"{ARGS.symbol} last trade", className="lp-label", style={"color": "#52514e"}),
            html.Span("…", className="lp-price", style={"fontSize": "40px", "fontWeight": 500, "fontVariantNumeric": "tabular-nums"},
                      **{"data-f": "price"}),
            html.Span("", className="lp-arrow", style={"fontSize": "20px"}, **{"data-f": "arrow"}),
            html.Span("", style={"fontSize": "16px"}, **{"data-f": "chg"}),
            html.Span("24h", style=LBL),
        ]),
        html.Div(className="lp-stats", style={"display": "flex", "gap": "10px", "flexWrap": "wrap"}, children=[
            stat("Mark price", "mark"), stat("Best bid", "bid"), stat("Best ask", "ask"), stat("Funding (8h)", "fr"),
        ]),
    ],
)

app = Dash(__name__, title=f"{ARGS.symbol} live", meta_tags=[
    {"name": "viewport", "content": "width=device-width, initial-scale=1, viewport-fit=cover"},
    {"name": "theme-color", "content": "#ffffff"},
    {"name": "mobile-web-app-capable", "content": "yes"},          # "Add to Home Screen" opens full-screen
    {"name": "apple-mobile-web-app-capable", "content": "yes"},
    {"name": "apple-mobile-web-app-title", "content": f"{ARGS.symbol} live"},
])
app.layout = html.Div(
    className="page",
    style={"fontFamily": "system-ui, sans-serif", "maxWidth": "1200px", "margin": "0 auto", "padding": "12px 16px"},
    children=[
        live_price,
        # Config read by assets/live_candle.js, which streams the forming candle into #chart.
        html.Div(id="live-candle-cfg", style={"display": "none"},
                 **{"data-symbol": ARGS.symbol, "data-ws": WS_URL, "data-res": ARGS.resolution}),
        html.Div(id="header", style={"display": "flex", "gap": "24px", "alignItems": "baseline", "flexWrap": "wrap"}),
        html.Div("Waiting for live candle…", className="candle-line",
                 style={"fontSize": "13px", "margin": "4px 0 0", "fontVariantNumeric": "tabular-nums"}, **{"data-f": "candle"}),
        # Height comes from assets/style.css (75vh on desktop, 62vh on phones).
        dcc.Graph(id="chart", config={"displaylogo": False, "responsive": True, "scrollZoom": False,
                                      "modeBarButtonsToRemove": ["select2d", "lasso2d", "autoScale2d"]}),
        html.Div(id="status", style={"fontSize": "12px", "color": "#898781"}),
        dcc.Interval(id="tick", interval=int(ARGS.refresh * 1000)),
    ],
)


@app.callback(Output("chart", "figure"), Output("header", "children"), Output("status", "children"),
              Input("tick", "n_intervals"))
def update(_):
    try:
        c = candles()
        if not c:
            raise ValueError(f"No {ARGS.resolution} candles returned for {ARGS.symbol}")
    except Exception as e:  # keep the page alive on a transient API or network error
        return no_update, no_update, f"Update failed at {datetime.now(IST):%H:%M:%S} IST: {e}. Retrying..."
    # Naive IST strings; live_candle.js builds new candle keys in exactly this format.
    x = [datetime.fromtimestamp(k["time"], IST).strftime("%Y-%m-%d %H:%M:%S") for k in c]
    o, h, l, cl, v = ([float(k[f] or 0) for k in c] for f in ("open", "high", "low", "close", "volume"))
    colors = [UP if cl[i] >= o[i] else DN for i in range(len(c))]

    fig = make_subplots(rows=2, cols=1, shared_xaxes=True, row_heights=[0.8, 0.2], vertical_spacing=0.02)
    fig.add_trace(go.Candlestick(x=x, open=o, high=h, low=l, close=cl, name=ARGS.symbol,
                                 increasing_line_color=UP, decreasing_line_color=DN), row=1, col=1)
    fig.add_trace(go.Bar(x=x, y=v, marker_color=colors, opacity=0.5, name="Volume"), row=2, col=1)
    fig.add_hline(y=cl[-1], line_dash="dot", line_width=1, line_color=colors[-1], row=1, col=1,
                  annotation_text=f"{cl[-1]:,.1f}", annotation_position="right")
    fig.update_layout(template="plotly_white", showlegend=False, xaxis_rangeslider_visible=False,
                      hovermode="x unified", margin=dict(l=44, r=58, t=10, b=30), dragmode="pan",
                      font=dict(size=11), uirevision="keep")  # keeps the user's zoom/pan between refreshes
    fig.update_yaxes(title_text="Price (USD)", row=1, col=1)
    fig.update_yaxes(title_text="Vol", row=2, col=1)

    chg = cl[-1] - o[0]
    pct = f"{chg / o[0] * 100:+.2f}%" if o[0] else "—"
    color = UP if chg >= 0 else DN
    header = [
        html.H2(f"{ARGS.symbol} · {ARGS.resolution} · last {ARGS.hours:g}h", style={"margin": "0", "fontWeight": 500}),
        html.Span(f"{cl[-1]:,.1f}", style={"fontSize": "28px", "fontWeight": 500}),
        html.Span(f"{chg:+,.1f} ({pct})", style={"color": color, "fontSize": "18px"}),
        html.Span(f"H {max(h):,.1f}  L {min(l):,.1f}", style={"color": "#52514e"}),
    ]
    status = (f"Delta Exchange India (public API) · {len(c)} candles · last candle streams live over WebSocket · "
              f"full resync every {ARGS.refresh:g}s (last {datetime.now(IST):%H:%M:%S} IST)")
    return fig, header, status


if __name__ == "__main__":
    print(f"Open http://{'127.0.0.1' if ARGS.host == '0.0.0.0' else ARGS.host}:{ARGS.port}")
    app.run(host=ARGS.host, port=ARGS.port, debug=False)
