"""Local same-origin API and the existing static terminal."""
import json
import logging
import signal
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .config import POLICY_VERSION, SYMBOL
from .exchange import valid_symbol
from .policy import offline_checks
from .store import encoded

LOG = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parents[1] / "web"


def data_quality(store, now, stale):
    with store.connection() as db:
        row = db.execute("SELECT max(started),count(*) FROM candles WHERE symbol=? AND resolution='1m' AND final=1",
                         (SYMBOL,)).fetchone()
        checks = {r["component"]: dict(r) for r in db.execute("SELECT * FROM health")}
        cutoff = (now // 60 - 1) * 60
        recent = {x[0] for x in db.execute(
            "SELECT started FROM candles WHERE symbol=? AND resolution='1m' AND final=1 AND started BETWEEN ? AND ?",
            (SYMBOL, cutoff - 59 * 60, cutoff),
        )}
        available = {r["kind"]: {"latest": r["latest"] // 1_000_000} for r in db.execute(
            "SELECT kind,max(event_us) AS latest FROM market_events WHERE symbol=? AND event_us>=? GROUP BY kind",
            (SYMBOL, (now - 3600) * 1_000_000),
        )}
        catalog_count = db.execute("SELECT count(*) FROM products").fetchone()[0]

    close_time = None if row[0] is None else row[0] + 60
    age = None if close_time is None else max(0, now - close_time)
    good = age is not None and age <= stale and 60 - len(recent) <= 1
    ws = checks.get("websocket")
    socket = "waiting"
    if ws:
        socket = ws["status"] if now - ws["checked"] <= 45 else "stale"
    return {
        "symbol": SYMBOL, "monitoring": [SYMBOL], "catalog_count": catalog_count,
        "data_status": "current" if good else ("no_data" if age is None else "stale" if age > stale else "gaps"),
        "final_candles": row[1], "last_closed": close_time, "data_age_seconds": age,
        "missing_last_60_minutes": 60 - len(recent), "websocket": socket,
        "health": checks, "recent_feeds": available,
    }


def signal_rows(store, symbol, limit):
    with store.connection() as db:
        rows = db.execute(
            "SELECT p.id,p.model_id,p.symbol,p.direction,p.horizon,p.predicted,p.recorded,p.expires,p.entry,p.target,"
            "p.stop,p.p_target,p.p_stop,p.p_neither,p.ev,p.cost,p.regime,p.spread_available,p.explanation,p.features,"
            "o.outcome,o.exited,o.exit_price,o.brier,o.ambiguous FROM predictions p LEFT JOIN outcomes o "
            "ON o.prediction_id=p.id WHERE p.symbol=? ORDER BY p.predicted DESC,p.horizon,p.direction LIMIT ?",
            (symbol, limit),
        ).fetchall()
    result = []
    for row in rows:
        record = dict(row)
        provenance = json.loads(record.pop("features"))
        record.update({"mode": "SHADOW", "signal": "NO TRADE",
                       "regime_strength": provenance["regime_strength"], "features_as_of": provenance["closed_as_of"],
                       "risk_reward": abs(record["target"] - record["entry"]) / abs(record["entry"] - record["stop"]),
                       "explanation": json.loads(record["explanation"])})
        result.append(record)
    return result


def models_view(store):
    with store.connection() as db:
        models = db.execute(
            "SELECT id,symbol,direction,horizon,feature_version,policy_version,trained,data_end,evaluation "
            "FROM models WHERE symbol=? ORDER BY trained DESC,id DESC LIMIT 12", (SYMBOL,)
        ).fetchall()
        runs = db.execute("SELECT started,finished,status,detail FROM training_runs ORDER BY id DESC LIMIT 8").fetchall()
        outcomes = db.execute(
            """SELECT p.horizon,p.regime,count(o.brier) AS observed,avg(o.brier) AS brier,
                      avg(o.net_return) AS mean_net
               FROM predictions p JOIN outcomes o ON p.id=o.prediction_id
               WHERE o.brier IS NOT NULL GROUP BY p.horizon,p.regime ORDER BY p.horizon,p.regime"""
        ).fetchall()
    active = {value["id"] for value in store.current_models(SYMBOL).values()}
    source = []
    for row in models:
        record = dict(row)
        report = json.loads(record.pop("evaluation"))
        record.update({"state": "current challenger" if record["id"] in active else "research history",
                       "holdout": report["holdout"], "folds": len(report["walk_forward"]),
                       "offline_gates": offline_checks(report["holdout"])})
        source.append(record)
    return {
        "champion": None, "policy_version": POLICY_VERSION, "promotion": "Forward promotion is disabled in this milestone",
        "models": source, "trainings": [{**dict(r), "detail": json.loads(r["detail"])} for r in runs],
        "forward_results": [dict(row) for row in outcomes],
    }


def paper_view(store, capital):
    with store.connection() as db:
        equity = db.execute(
            "SELECT closed,pnl,costs FROM paper_positions WHERE status='closed' ORDER BY closed,prediction_id"
        ).fetchall()
        records = db.execute(
            "SELECT l.*,p.symbol,p.direction,p.target,p.stop,p.horizon,p.expires,o.outcome "
            "FROM paper_positions l JOIN predictions p ON p.id=l.prediction_id LEFT JOIN outcomes o "
            "ON p.id=o.prediction_id ORDER BY l.opened DESC LIMIT 25"
        ).fetchall()
        mark = db.execute(
            "SELECT close,started FROM candles WHERE symbol=? AND resolution='1m' AND final=1 "
            "ORDER BY started DESC LIMIT 1", (SYMBOL,)
        ).fetchone()
    net = sum(item["pnl"] for item in equity)
    costs = sum(item["costs"] for item in equity)
    profit = sum(max(0, item["pnl"]) for item in equity)
    loss = -sum(min(0, item["pnl"]) for item in equity)
    drawdown, high, balance = 0.0, capital, capital
    curve = []
    for item in equity:
        balance += item["pnl"]
        high = max(high, balance)
        drawdown = max(drawdown, (high - balance) / high)
        curve.append({"time": item["closed"], "equity": balance})
    positions = []
    for row in records:
        position = dict(row)
        position["unrealized"] = None
        if row["status"] == "open" and mark and int(time.time()) - (mark["started"]+60) <= 120:
            sign = 1 if row["direction"] == "long" else -1
            position["unrealized"] = sign * (mark["close"] / row["entry"] - 1) * row["notional"]
        positions.append(position)
    return {
        "mode": "virtual", "starting_capital": capital, "cash": capital + net,
        "closed_trades": len(equity), "net_pnl": net, "costs": costs, "max_drawdown": drawdown,
        "profit_factor": profit / loss if loss else None,
        "win_rate": sum(row["pnl"] > 0 for row in equity) / len(equity) if equity else None,
        "curve": curve[-250:], "positions": positions,
    }


def api_payload(path, query, store, config):
    root = "/api/quant/v1/"
    route = path.removeprefix(root)
    now = int(time.time())
    if route == "health":
        return {"mode": "research_only", "status": "MODEL NOT READY",
                "checked": now, **data_quality(store, now, config.stale_seconds)}
    if route == "signals":
        symbol = query.get("symbol", [SYMBOL])[0]
        if not valid_symbol(symbol):
            raise ValueError("Invalid market symbol")
        return {"symbol": symbol, "mode": "shadow", "signals": signal_rows(store, symbol, 120)}
    if route == "markets":
        needle = query.get("q", [""])[0].strip().lower()
        if len(needle) > 80:
            raise ValueError("Search exceeds 80 characters")
        with store.connection() as db:
            rows = db.execute(
                "SELECT symbol,kind,description,updated FROM products WHERE instr(lower(symbol),?)>0 "
                "OR instr(lower(coalesce(description,'')),?)>0 ORDER BY (symbol<>?), symbol LIMIT 80",
                (needle, needle, SYMBOL),
            ).fetchall()
        return {"markets": [{**dict(row), "coverage": "research" if row["symbol"] == SYMBOL else "catalog only"}
                            for row in rows]}
    if route == "models":
        return models_view(store)
    if route == "paper":
        return paper_view(store, config.paper_capital)
    raise KeyError("Unknown Quant API path")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, store, config, **kwargs):
        self.store = store
        self.config = config
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def list_directory(self, path):
        self.send_error(404)
        return None

    def do_GET(self):
        target = urlsplit(self.path)
        if not target.path.startswith("/api/quant/"):
            return super().do_GET()
        try:
            if not target.path.startswith("/api/quant/v1/"):
                raise KeyError
            payload = api_payload(target.path, parse_qs(target.query, max_num_fields=10), self.store, self.config)
            self.respond(200, payload)
        except KeyError:
            self.respond(404, {"error": "Unknown Quant API path"})
        except ValueError as exc:
            self.respond(400, {"error": str(exc)})
        except Exception:
            LOG.exception("Quant read failed")
            self.respond(503, {"error": "Quant data temporarily unavailable"})

    def respond(self, status, payload):
        body = encoded(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def serve(store, config, host, port):
    handler = partial(Handler, store=store, config=config)
    with ThreadingHTTPServer((host, port), handler) as server:
        LOG.info("Terminal at http://%s:%s", host, port)
        previous = signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            signal.signal(signal.SIGTERM, previous)
