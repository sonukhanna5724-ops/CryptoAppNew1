"""Scheduled REST backfills and a reconnecting, independently running public feed."""
import json
import logging
import time

from .config import SYMBOL
from .exchange import BookGap, Candle, DAY, DeltaError, Event, NATIVE, OrderBook, PUBLIC_SOCKET, event_time, parse_public

LOG = logging.getLogger(__name__)
PAGE = 900


def missing_ranges(start, end, step, present, budget=32):
    """Return newest-first disjoint, bounded ranges of missing aligned timestamps."""
    existing = set(present)
    ranges = []
    cursor = end
    while cursor >= start and len(ranges) < budget:
        if cursor in existing:
            cursor -= step
            continue
        low = cursor
        while low > start and low - step not in existing and (cursor - low) // step + 1 < PAGE:
            low -= step
        ranges.append((low, cursor))
        cursor = low - step
    return ranges


def backfill(rest, store, days, now, stop_event):
    counts = {}
    for resolution, depth in (("1m", days), ("1h", max(days, 40)), ("4h", max(days, 60))):
        step = NATIVE[resolution]
        end = (now // step - 1) * step
        start = end - (depth * DAY // step - 1) * step
        present = [row["started"] for row in store.candles(SYMBOL, resolution, start, end)]
        ranges = missing_ranges(start, end, step, present)
        # Reconcile the tail even if it was already present, since the exchange may revise a close.
        if not ranges or ranges[0][1] != end:
            ranges.insert(0, (max(start, end - 2 * step), end))
        total = 0
        for low, high in ranges:
            if stop_event.is_set():
                return counts
            rows = rest.candles(SYMBOL, resolution, low, high, now)
            store.write_market(candles=rows)
            total += len(rows)
        counts[resolution] = total
    return counts


def subscribe(socket, symbol, index_symbol):
    names = ("candlestick_1m", "candlestick_1h", "candlestick_4h", "trades",
             "ticker", "ob_l1", "ob_updates", "funding_rate")
    channels = [{"name": name, "symbols": [symbol]} for name in names]
    channels.append({"name": "mark_price", "symbols": [f"MARK:{symbol}"]})
    if index_symbol:
        channels.append({"name": "spot_price", "symbols": [index_symbol]})
    socket.send(json.dumps({"type": "enable_heartbeat"}))
    socket.send(json.dumps({"type": "subscribe", "payload": {"channels": channels}}))


def receive_stream(socket, store, stop, index_symbol, timeout_error, monotonic=time.monotonic, clock=time.time):
    book = OrderBook()
    candles, events = [], []
    last_heartbeat = last_flush = monotonic()
    last_book = last_status = 0.0
    book_retry_at = None
    book_channel = {"channels": [{"name": "ob_updates", "symbols": [SYMBOL]}]}
    try:
        while not stop.is_set():
            try:
                raw = socket.recv()
            except timeout_error:
                raw = None
            if raw == "":
                raise DeltaError("Delta closed the public socket")
            now = monotonic()
            received = int(clock() * 1_000_000)
            if book_retry_at is not None and now >= book_retry_at:
                socket.send(json.dumps({"type": "subscribe", "payload": book_channel}))
                book_retry_at = None
            if raw is not None:
                if len(raw) > 5_000_000:
                    raise DeltaError("Delta public message exceeds the size limit")
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                kind = message.get("type")
                if kind == "heartbeat" and event_time(message.get("ts_publish"), received):
                    last_heartbeat = now
                    if now - last_status >= 5:
                        store.health("websocket", "connected")
                        last_status = now
                elif (kind == "ob_updates" and message.get("sy", message.get("symbol")) == SYMBOL
                      and book_retry_at is None and (book.sequence is not None or message.get("action") != "update")):
                    try:
                        payload = book.apply(message)
                        timestamp = event_time(message.get("ts"), received)
                        if payload is not None and timestamp and now - last_book >= 2:
                            events.append(Event("order_book", SYMBOL, timestamp, received, payload))
                            last_book = now
                    except BookGap as exc:
                        store.health("order_book", "resync", detail=str(exc))
                        socket.send(json.dumps({"type": "unsubscribe", "payload": book_channel}))
                        book_retry_at = now + 5
                    else:
                        if payload is not None and last_book == now:
                            store.health("order_book", "sequenced")
                else:
                    try:
                        record = parse_public(message, SYMBOL, received, index_symbol)
                    except (TypeError, ValueError, AttributeError):
                        record = None
                    if isinstance(record, Candle):
                        candles.append(record)
                    elif isinstance(record, Event):
                        events.append(record)
            if now - last_heartbeat > 35:
                raise DeltaError("Delta heartbeat timeout")
            if now - last_flush >= 1 or len(events) + len(candles) >= 500:
                store.write_market(candles, events)
                candles.clear()
                events.clear()
                last_flush = now
    finally:
        if candles or events:
            store.write_market(candles, events)


def stream_forever(store, stop, index_lookup, reconnect):
    import websocket

    delay = 3
    while not stop.is_set():
        ws = None
        started = time.monotonic()
        try:
            index_symbol = index_lookup()
            store.health("websocket", "connecting")
            ws = websocket.create_connection(PUBLIC_SOCKET, timeout=6)
            subscribe(ws, SYMBOL, index_symbol)
            reconnect.set()
            receive_stream(ws, store, stop, index_symbol, websocket.WebSocketTimeoutException)
        except (DeltaError, OSError, websocket.WebSocketException) as exc:
            LOG.warning("Public feed interrupted: %s", type(exc).__name__)
            store.health("websocket", "reconnecting", detail=type(exc).__name__)
        finally:
            if ws is not None:
                ws.close(timeout=1)
        if time.monotonic() - started > 35:
            delay = 3
        stop.wait(delay)
        delay = min(60, delay * 2)
