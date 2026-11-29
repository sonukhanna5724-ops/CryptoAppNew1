"""Public Delta India protocol, validation and bounded REST access."""
import json
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

from .store import digest, encoded

REST = "https://api.india.delta.exchange/v2/"
PUBLIC_SOCKET = "wss://public-socket.india.delta.exchange/"
DAY = 86400
NATIVE = {
    "5s": 5, "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "1d": DAY, "1w": 7 * DAY,
}
SYMBOL_PATTERN = re.compile(r"[A-Z0-9][A-Z0-9_.-]{0,79}", re.ASCII)


def valid_symbol(symbol):
    return isinstance(symbol, str) and SYMBOL_PATTERN.fullmatch(symbol) is not None


def finite(value):
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


@dataclass(frozen=True)
class Product:
    symbol: str
    kind: str | None
    description: str | None
    index_symbol: str | None
    taker_fee: float | None


@dataclass(frozen=True)
class Candle:
    symbol: str
    resolution: str
    started: int
    open: float
    high: float
    low: float
    close: float
    volume: float | None
    source: str
    final: int
    event_us: int
    received_us: int


@dataclass(frozen=True)
class Event:
    kind: str
    symbol: str
    event_us: int
    received_us: int
    payload: dict

    @property
    def identity(self):
        return digest(encoded([self.event_us, self.payload]))


def make_candle(symbol, resolution, start, values, source, final, event_us, received_us):
    step = NATIVE[resolution]
    offset = 4 * DAY if resolution == "1w" else 0
    o, h, l, c, v = map(finite, values)
    if (start <= 0 or (start - offset) % step or None in (o, h, l, c) or
            min(o, h, l, c) <= 0 or h < max(o, l, c) or l > min(o, c) or
            (values[-1] is not None and (v is None or v < 0))):
        return None
    return Candle(symbol, resolution, start, o, h, l, c, v, source, final, event_us, received_us)


def rest_candle(symbol, resolution, row, received_us):
    start = row.get("time")
    if not isinstance(start, int) or (start + NATIVE[resolution]) * 1_000_000 > received_us:
        return None
    values = [row.get(k) for k in ("open", "high", "low", "close", "volume")]
    return make_candle(symbol, resolution, start, values, "rest", 1, received_us, received_us)


def event_time(value, received_us):
    if isinstance(value, int) and 1_230_768_000_000_000 <= value <= received_us + 5_000_000:
        return value
    return None


class DeltaError(RuntimeError):
    pass


class DeltaREST:
    def __init__(self, opener=urllib.request.urlopen):
        self._opener = opener
        self._lock = threading.Lock()
        self._next = 0.0
        self._limited_until = 0.0

    def _get(self, resource, **params):
        with self._lock:
            now = time.monotonic()
            if now < self._limited_until:
                raise DeltaError("Delta REST rate-limit cooldown")
            time.sleep(max(0, self._next - now))
            self._next = time.monotonic() + 0.22
            url = REST + resource
            if params:
                url += "?" + urllib.parse.urlencode(params)
            request = urllib.request.Request(url, headers={"User-Agent": "CryptoAppNew1-Quant/0.1",
                                                            "Accept": "application/json"})
            try:
                with self._opener(request, timeout=15) as response:
                    raw = response.read(24 * 1024 * 1024 + 1)
            except urllib.error.HTTPError as exc:
                if exc.code == 429:
                    wait = finite(exc.headers.get("X-Rate-Limit-Reset"))
                    retry = finite(exc.headers.get("Retry-After"))
                    seconds = max(1, wait / 1000 if wait is not None else 0, retry or 0)
                    self._limited_until = time.monotonic() + (seconds if wait or retry else 60)
                raise DeltaError(f"Delta REST HTTP {exc.code}") from exc
            except OSError as exc:
                raise DeltaError("Delta REST transport unavailable") from exc
        if len(raw) > 24 * 1024 * 1024:
            raise DeltaError("Delta REST response exceeds the configured size limit")
        try:
            data = json.loads(raw)
        except ValueError as exc:
            raise DeltaError("Malformed Delta REST response") from exc
        if not isinstance(data, dict) or data.get("success") is not True or "result" not in data:
            raise DeltaError("Delta REST returned an unsuccessful response")
        return data

    def products(self):
        products = {}
        seen = set()
        params = {"states": "live", "page_size": 500}
        for _ in range(30):
            data = self._get("products", **params)
            rows = data["result"]
            if not isinstance(rows, list):
                raise DeltaError("Invalid product catalog")
            for row in rows:
                if not isinstance(row, dict):
                    continue
                symbol = row.get("symbol")
                if row.get("state") != "live" or not valid_symbol(symbol):
                    continue
                index = (row.get("spot_index") or {}).get("symbol")
                products[symbol] = Product(symbol, row.get("contract_type"), row.get("description"),
                                           index, finite(row.get("taker_commission_rate")))
            cursor = (data.get("meta") or {}).get("after")
            if not cursor:
                return list(products.values())
            if cursor in seen:
                raise DeltaError("Repeated product pagination cursor")
            seen.add(cursor)
            params["after"] = cursor
        raise DeltaError("Product catalog exceeded page budget")

    def candles(self, symbol, resolution, start, end, now):
        if not valid_symbol(symbol) or resolution not in NATIVE or start > end:
            raise ValueError("Invalid historical candle query")
        if end - start >= 1000 * NATIVE[resolution]:
            raise ValueError("Query exceeds the candle page budget")
        rows = self._get("history/candles", symbol=symbol, resolution=resolution, start=start, end=end)["result"]
        if not isinstance(rows, list):
            raise DeltaError("Invalid historical candle response")
        received_us = now * 1_000_000
        candles = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            candle = rest_candle(symbol, resolution, row, received_us)
            if candle is not None and start <= candle.started <= end:
                candles[candle.started] = candle
        return [candles[t] for t in sorted(candles)]


class BookGap(DeltaError):
    pass


class OrderBook:
    """Maintain source levels between validated snapshots, with top-ten Delta CRC32."""
    def __init__(self):
        self.sequence = None
        self.bids = {}
        self.asks = {}

    def _levels(self, levels, updates):
        for value in updates:
            if not isinstance(value, list) or len(value) != 2 or not all(isinstance(x, str) for x in value):
                raise BookGap("Malformed order book level")
            price, size = value
            try:
                key, quantity = Decimal(price), Decimal(size)
            except InvalidOperation as exc:
                raise BookGap("Malformed order book number") from exc
            if not key.is_finite() or not quantity.is_finite() or key <= 0 or quantity < 0:
                raise BookGap("Invalid order book level")
            if quantity:
                levels[key] = (price, size)
            else:
                levels.pop(key, None)

    def apply(self, message):
        seq, action = message.get("seq"), message.get("action")
        if not isinstance(seq, int) or action not in ("snapshot", "update"):
            self.sequence = None
            raise BookGap("Missing order book sequence")
        if action == "snapshot":
            self.bids.clear()
            self.asks.clear()
        elif self.sequence is None or seq > self.sequence + 1:
            self.sequence = None
            raise BookGap("Order book sequence gap")
        elif seq <= self.sequence:
            return None

        try:
            self._levels(self.bids, message.get("b") or [])
            self._levels(self.asks, message.get("a") or [])
            if len(self.bids) > 10_000 or len(self.asks) > 10_000:
                raise BookGap("Order book depth limit")
            bids = [self.bids[k] for k in sorted(self.bids, reverse=True)[:10]]
            asks = [self.asks[k] for k in sorted(self.asks)[:10]]
            if bids and asks and Decimal(bids[0][0]) >= Decimal(asks[0][0]):
                raise BookGap("Crossed order book")
            checksum = message.get("cs")
            if checksum is not None:
                canonical = "|".join(",".join(":".join(level) for level in side) for side in (asks, bids))
                if not isinstance(checksum, int) or zlib.crc32(canonical.encode("ascii")) != checksum & 0xFFFFFFFF:
                    raise BookGap("Order book checksum mismatch")
        except BookGap:
            self.sequence = None
            raise
        self.sequence = seq
        return {"sequence": seq, "bids": bids, "asks": asks, "checksum_validated": checksum is not None}


def parse_public(message, symbol, received_us, index_symbol=None):
    """Return normalized REST-compatible events from the documented compact WebSocket."""
    kind, raw_symbol = message.get("type"), message.get("sy")
    time_value = message.get("t") if kind == "trades" else message.get("ts")
    timestamp = event_time(time_value, received_us)
    if timestamp is None:
        return None
    if kind == "spot_price" and raw_symbol == index_symbol and index_symbol:
        payload = {"index": index_symbol, "price": finite(message.get("p"))}
    elif kind == "mark_price" and raw_symbol == f"MARK:{symbol}":
        payload = {"price": finite(message.get("p"))}
    elif raw_symbol != symbol:
        return None
    elif kind in ("candlestick_1m", "candlestick_1h", "candlestick_4h"):
        resolution = kind.removeprefix("candlestick_")
        started = event_time(message.get("cst"), received_us)
        if started is None or started % 1_000_000 or not started <= timestamp < started + NATIVE[resolution] * 1_000_000:
            return None
        return make_candle(symbol, resolution, started // 1_000_000,
                           [message.get(k) for k in ("o", "h", "l", "c", "v")], "ws", 0, timestamp, received_us)
    elif kind == "trades":
        price, size = finite(message.get("p")), finite(message.get("s"))
        if price is None or price <= 0 or size is None or size <= 0:
            return None
        payload = {"price": price, "size": size, "buyer_role": message.get("r"),
                   "published_us": event_time(message.get("ts"), received_us)}
    elif kind == "ob_l1":
        bid, ask = finite(message.get("bp")), finite(message.get("ap"))
        if bid is None or ask is None or not 0 < bid <= ask:
            return None
        payload = {"bid": bid, "ask": ask, "bid_size": finite(message.get("bs")),
                   "ask_size": finite(message.get("as"))}
    elif kind == "funding_rate":
        payload = {"rate_percent": finite(message.get("fr")), "interval": message.get("fi"),
                   "next_us": message.get("nfr")}
    elif kind == "ticker":
        row = next((r for r in (message.get("d") or []) if r.get("s") == symbol), None)
        if row is None:
            return None
        oi = row.get("oi") or []
        payload = {"ohlc_24h": [finite(value) for value in (row.get("ohlc") or [])], "mark": finite(row.get("m")),
                   "open_interest": finite(oi[0]) if oi else None}
    else:
        return None
    if kind in ("mark_price", "spot_price") and not (payload["price"] or 0) > 0:
        return None
    if kind == "funding_rate" and payload["rate_percent"] is None:
        return None
    return Event(kind, symbol, timestamp, received_us, payload)
