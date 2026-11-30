"""Closed Delta India public candles and a rate-limited REST reader."""
from dataclasses import dataclass
import json
import math
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


REST = "https://api.india.delta.exchange/v2"
FRAMES = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
          "1h": 3600, "4h": 14400, "6h": 21600}
LOWER = {"3m": "1m", "5m": "1m", "15m": "5m", "30m": "15m",
         "1h": "30m", "4h": "1h", "6h": "1h"}
SYMBOL = re.compile(r"[A-Z0-9_.-]{1,64}")
PAGE = 1000
CLOSE_GRACE = 8


class DeltaError(RuntimeError):
    pass


class UnsupportedResolution(DeltaError):
    pass


def number(value):
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError, OverflowError):
        return None


def boundary(now, step):
    return (int(now) - CLOSE_GRACE) // step * step


@dataclass(frozen=True)
class Candle:
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float


def clean(rows, step, start, end):
    seen = {}
    conflicting = set()
    for row in rows:
        stamp = number(row.get("time"))
        values = [number(row.get(key)) for key in ("open", "high", "low", "close", "volume")]
        if stamp is None or stamp % step or not start <= stamp < end or None in values:
            continue
        opening, high, low, closing, volume = values
        if not (0 < low <= min(opening, closing) <= max(opening, closing) <= high and volume >= 0):
            continue
        bar = Candle(int(stamp), *values)
        if stamp in seen and seen[stamp] != bar:
            conflicting.add(stamp)
        seen[stamp] = bar
    return [bar for stamp, bar in sorted(seen.items()) if stamp not in conflicting]


def contiguous(rows, step, start, end):
    return len(rows) == (end - start) // step and all(
        bar.time == start + i * step for i, bar in enumerate(rows)
    )


def aggregate(rows, source_step, step, start, end):
    groups = {}
    for bar in rows:
        t = bar.time // step * step
        if start <= t and t + step <= end:
            groups.setdefault(t, []).append(bar)
    return [
        Candle(t, bars[0].open, max(x.high for x in bars), min(x.low for x in bars),
               bars[-1].close, sum(x.volume for x in bars))
        for t, bars in sorted(groups.items()) if contiguous(bars, source_step, t, t + step)
    ]


@dataclass(frozen=True)
class Contract:
    symbol: str
    fee: float | None
    funding_step: int | None
    linear: bool


def contract(row):
    fee = number(row.get("taker_commission_rate"))
    fee = fee if fee is not None and 0 <= fee < .02 else None
    funding = number((row.get("product_specs") or {}).get("rate_exchange_interval"))
    if funding is None or funding < 3600 or funding % 3600:
        funding = None
    quote = (row.get("quoting_asset") or {}).get("symbol")
    settle = (row.get("settling_asset") or {}).get("symbol")
    linear = (row.get("notional_type") == "vanilla" and quote in {"USD", "USDT", "INR"} and quote == settle
              and row.get("contract_unit_currency") == (row.get("underlying_asset") or {}).get("symbol")
              and (number(row.get("contract_value")) or 0) > 0)
    return Contract(row["symbol"], fee, int(funding) if funding is not None else None, linear)


def ticker(row, now):
    quotes = row.get("quotes") or {}
    bid = number(quotes.get("best_bid"))
    ask = number(quotes.get("best_ask"))
    stamp = number(row.get("timestamp"))
    funding = number(row.get("funding_rate"))
    observed = stamp / 1e6 if stamp is not None else None
    fresh = observed is not None and -10 <= now - observed <= 90
    spread = (ask - bid) / ((bid + ask) / 2) if bid is not None and ask is not None and 0 < bid <= ask else None
    return {"price": number(row.get("close")) if fresh else None, "time": observed, "fresh": fresh,
            "spread": spread if fresh else None, "turnover": number(row.get("turnover_usd")) if fresh else None,
            "funding": funding / 100 if funding is not None and fresh else None}


class Delta:
    def __init__(self):
        self.next_request = 0.0
        self.cooldown = 0.0

    def get(self, path, **params):
        delay = self.next_request - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        if time.monotonic() < self.cooldown:
            raise DeltaError("Delta API rate limit. Waiting for exchange cooldown.")
        self.next_request = time.monotonic() + .2
        request = Request(f"{REST}/{path}?{urlencode(params)}",
                          headers={"User-Agent": "CryptoAppNew1-Kronos/1", "Accept": "application/json"})
        try:
            with urlopen(request, timeout=12) as response:
                data = json.load(response)
        except HTTPError as error:
            if error.code == 429:
                reset = number(error.headers.get("X-Rate-Limit-Reset"))
                retry = number(error.headers.get("Retry-After")) or 0
                self.cooldown = time.monotonic() + max(1, reset / 1000 if reset is not None else 60, retry)
                raise DeltaError("Delta API rate limit. Waiting for exchange cooldown.") from error
            if error.code == 400 and path == "history/candles":
                detail = error.read(4096).decode("utf-8", "replace").lower()
                if "resolution" in detail and ("schema" in detail or "invalid" in detail):
                    raise UnsupportedResolution("Delta rejected this candle resolution.") from error
            raise DeltaError(f"Delta returned HTTP {error.code}.") from error
        except (URLError, TimeoutError, ValueError) as error:
            raise DeltaError("Delta request could not be completed.") from error
        if not data.get("success") or "result" not in data:
            raise DeltaError("Delta did not return public market data.")
        return data

    def products(self):
        markets, cursors = {}, set()
        params = {"states": "live", "contract_types": "perpetual_futures", "page_size": 500}
        while True:
            data = self.get("products", **params)
            for row in data["result"]:
                if row.get("state") == "live" and row.get("contract_type") == "perpetual_futures" and SYMBOL.fullmatch(row.get("symbol", "")):
                    markets[row["symbol"]] = contract(row)
            cursor = (data.get("meta") or {}).get("after")
            if not cursor:
                break
            if cursor in cursors:
                raise DeltaError("Delta repeated a product cursor.")
            cursors.add(cursor)
            params["after"] = cursor
        if not markets:
            raise DeltaError("Delta returned no live perpetual futures.")
        return markets

    def tickers(self, now):
        rows = self.get("tickers", contract_types="perpetual_futures")["result"]
        if not rows:
            raise DeltaError("Delta returned no perpetual tickers.")
        return {row["symbol"]: ticker(row, now) for row in rows if SYMBOL.fullmatch(row.get("symbol", ""))}

    def _pages(self, symbol, frame, start, end):
        step = FRAMES[frame]
        for low in range(start, end, step * PAGE):
            high = min(end, low + step * PAGE)
            yield from self.get("history/candles", symbol=symbol, resolution=frame, start=low, end=high - 1)["result"]

    def candles(self, symbol, frame, start, end):
        step = FRAMES[frame]
        try:
            return clean(self._pages(symbol, frame, start, end), step, start, end)
        except UnsupportedResolution:
            source = LOWER.get(frame)
            if source is None:
                raise
            lower = self.candles(symbol, source, start, end)
            return aggregate(lower, FRAMES[source], step, start, end)

    def funding(self, symbol, funding_step, start, end):
        if not funding_step:
            return {}
        # Delta publishes funding as percentage points in hourly history.
        start = (start - 3 * 86400) // 3600 * 3600
        through = (end + 3599) // 3600 * 3600
        rates = {}
        for row in self._pages("FUNDING:" + symbol, "1h", start, through):
            stamp, rate = number(row.get("time")), number(row.get("close"))
            if stamp is not None and rate is not None and (stamp + 3600) % funding_step == 0:
                rates[int(stamp) + 3600] = rate / 100
        return rates
