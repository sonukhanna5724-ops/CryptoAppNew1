"""Quant AI Signals command line."""
import argparse
import logging
import signal
import threading

from .config import Config
from .store import Store


def main():
    parser = argparse.ArgumentParser(description="Quant AI Signals (read-only research)")
    commands = parser.add_subparsers(dest="command", required=True)
    server = commands.add_parser("serve")
    server.add_argument("--host", default="127.0.0.1")
    server.add_argument("--port", type=int, default=8060)
    collector = commands.add_parser("worker")
    collector.add_argument("--once", action="store_true", help="Run the historical backfill once")
    trainer = commands.add_parser("train")
    trainer.add_argument("--repeat", action="store_true", help="Retrain on the configured separate schedule")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = Config.load()
    store = Store(config.database)
    if args.command == "serve":
        from .api import serve
        serve(store, config, args.host, args.port)
    else:
        from .runtime import train_loop, worker
        stop = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        signal.signal(signal.SIGINT, lambda *_: stop.set())
        if args.command == "worker":
            worker(store, config, stop, args.once)
        else:
            train_loop(store, config, stop, args.repeat)


if __name__ == "__main__":
    main()
