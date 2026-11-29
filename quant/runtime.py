"""Bounded worker schedules, locking and graceful restart behavior."""
import logging
import threading
import time
from uuid import uuid4

from .collector import backfill, stream_forever
from .config import SYMBOL
from .engine import collect_feedback, publish_shadow
from .exchange import DeltaError, DeltaREST
from .model import train_candidates

LOG = logging.getLogger(__name__)


def _catalog(rest, store, now):
    try:
        products = rest.products()
        if not any(p.symbol == SYMBOL for p in products):
            raise DeltaError("BTCUSD absent from refreshed catalog")
        store.product_catalog(products, now)
        store.health("catalog", "current", now)
    except DeltaError as exc:
        store.health("catalog", "retrying", now, str(exc))


def worker(store, config, stop, once=False):
    owner = uuid4().hex
    if not store.lease("collector", owner, int(time.time()), 300):
        raise RuntimeError("Another collector holds the current database lease")
    rest = DeltaREST()
    reconnect = threading.Event()
    now = int(time.time())
    last_catalog = now
    last_backfill = last_prune = 0
    thread = None

    def index_lookup():
        with store.connection() as db:
            row = db.execute("SELECT index_symbol FROM products WHERE symbol=?", (SYMBOL,)).fetchone()
        return row["index_symbol"] if row else None

    try:
        _catalog(rest, store, now)
        if not once:
            thread = threading.Thread(target=stream_forever, args=(store, stop, index_lookup, reconnect), daemon=True)
            thread.start()
        while not stop.is_set():
            now = int(time.time())
            if not store.lease("collector", owner, now, 300):
                raise RuntimeError("Collector lease lost")
            if now - last_catalog >= 900:
                _catalog(rest, store, now)
                last_catalog = now
            elapsed = now - last_backfill
            if elapsed >= 30 or (reconnect.is_set() and elapsed >= 15):
                reconnect.clear()
                try:
                    counts = backfill(rest, store, config.lookback_days, now, stop)
                    store.health("backfill", "current", int(time.time()))
                    LOG.info("Delta REST candles reconciled %s", counts)
                except DeltaError as exc:
                    store.health("backfill", "retrying", int(time.time()), str(exc))
                    LOG.warning("Delta REST backfill interrupted: %s", exc)
                last_backfill = int(time.time())
            if once:
                break
            try:
                stamped = int(time.time())
                collect_feedback(store, config, stamped, rest)
                publish_shadow(store, config, stamped)
            except Exception:
                LOG.exception("Quant research step failed")
                store.health("inference", "retrying")
            if now - last_prune >= 3600:
                store.prune(now, config.event_days, max(90, config.lookback_days))
                last_prune = now
            stop.wait(12)
    finally:
        stop.set()
        if thread:
            thread.join(8)
        store.release_lease("collector", owner)


def train_loop(store, config, stop, repeat=False):
    owner = uuid4().hex
    while not stop.is_set():
        started = int(time.time())
        if not store.lease("training", owner, started, 1200):
            raise RuntimeError("Another process holds the model-training lease")
        try:
            identifiers, summary = train_candidates(store, started, config.lookback_days)
            status = "completed" if identifiers else "insufficient_data"
            store.training_run(started, int(time.time()), SYMBOL, status, summary)
            LOG.info("BTCUSD %s %s", status, summary)
        except Exception as exc:
            store.training_run(started, int(time.time()), SYMBOL, "failed", {"error": type(exc).__name__})
            LOG.exception("Model training failed")
            if not repeat:
                raise
        finally:
            store.release_lease("training", owner)
        if not repeat:
            break
        stop.wait(config.train_minutes * 60)
