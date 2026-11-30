"""Serve the existing terminal and a read-only, same-origin Kronos API."""
import argparse
from dataclasses import asdict
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
import threading
from urllib.parse import parse_qs, urlsplit

from .market import FRAMES, SYMBOL
from .model import VERSION
from .scanner import Scanner, Settings
from .store import Store


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, scanner, **kwargs):
        self.scanner = scanner
        super().__init__(*args, **kwargs)

    def do_GET(self):
        self.route()

    def do_HEAD(self):
        self.route(head=True)

    def route(self, head=False):
        url = urlsplit(self.path)
        if not url.path.startswith("/api/"):
            return super().do_HEAD() if head else super().do_GET()
        scanner = self.scanner
        if url.path == "/api/kronos/status":
            with scanner.lock:
                reply = {"service": "kronos", "state": scanner.state, "error": scanner.error,
                         "model": VERSION, "frames": scanner.settings.frames, "horizons": scanner.settings.horizons}
            return self.json(200, reply, head)
        if url.path not in ("/api/kronos/markets", "/api/kronos/detail"):
            return self.json(404, {"error": "Unknown read-only route."}, head)
        params = parse_qs(url.query)
        settings = scanner.settings
        frame = params.get("frame", [settings.frames[0]])[0]
        try:
            horizon = int(params.get("horizon", [settings.horizons[0]])[0])
        except ValueError:
            horizon = 0
        if frame not in settings.frames or horizon not in settings.horizons:
            return self.json(400, {"error": "Frame or horizon is outside the configured scanner profiles."}, head)
        if url.path.endswith("/markets"):
            return self.json(200, scanner.view(frame, horizon), head)
        symbol = params.get("symbol", [""])[0]
        if not SYMBOL.fullmatch(symbol):
            return self.json(400, {"error": "Supply a valid Delta market symbol."}, head)
        profile = settings.profile(frame, horizon)
        journal = scanner.store.journal(symbol, profile)
        with scanner.lock:
            listed = symbol in scanner.catalog
        if not listed and not journal:
            return self.json(404, {"error": "The market is unavailable."}, head)
        forecast = journal[0]["prediction"] if journal else None
        if forecast:
            anchor = forecast["anchor"]
            history = scanner.store.candles(symbol, frame, anchor - settings.lookback * FRAMES[frame], anchor)
            forecast = {**forecast, "historical": [asdict(bar) for bar in history]}
        summarized = [{"prediction": {k: v for k, v in row["prediction"].items() if k not in {"historical", "forecast"}},
                       "outcome": row["outcome"]} for row in journal]
        evaluation = scanner.store.evaluation(symbol, profile, 2**62)
        return self.json(200, {"symbol": symbol, "forecast": forecast, "journal": summarized, "evaluation": evaluation}, head)

    def json(self, status, payload, head):
        body = json.dumps(payload, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8076)
    ap.add_argument("--database", default=".kronos-data/research.sqlite")
    ap.add_argument("--symbols", help="Optional comma-separated subset for a short research run")
    args = ap.parse_args()
    settings = Settings.load()
    path = Path(args.database)
    path.parent.mkdir(parents=True, exist_ok=True)
    symbols = args.symbols.split(",") if args.symbols else []
    if any(not SYMBOL.fullmatch(symbol) for symbol in symbols):
        ap.error("Use comma-separated Delta market symbols.")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    scanner = Scanner(settings, Store(path), symbols=symbols)
    handler = partial(Handler, directory=str(Path(__file__).resolve().parents[1] / "web"), scanner=scanner)
    with ThreadingHTTPServer((args.bind, args.port), handler) as service:
        thread = threading.Thread(target=scanner.run, name="kronos-scanner", daemon=True)
        thread.start()
        logging.info("Kronos research terminal listening at http://%s:%d/", args.bind, args.port)
        try:
            service.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            scanner.stop.set()
            thread.join(timeout=16)


if __name__ == "__main__":
    main()
