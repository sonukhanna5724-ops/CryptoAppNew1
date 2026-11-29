"""Versioned causal feature registry, UTC aggregation and market regime estimates."""
import calendar
from dataclasses import dataclass
from datetime import datetime, timezone

import numpy as np

from . import indicators as ta
from .exchange import DAY, NATIVE
from .math_models import log_returns

MINUTE = 60
CONTEXT = 720  # two completed 4h closes, including any partial interval
FRAMES = {**NATIVE, "8h": 8 * 3600, "12h": 12 * 3600, "3d": 3 * DAY, "1M": None}


def bucket_start(timestamp, frame):
    if frame == "1M":
        date = datetime.fromtimestamp(timestamp, timezone.utc)
        return calendar.timegm((date.year, date.month, 1, 0, 0, 0))
    offset = 4 * DAY if frame == "1w" else 0
    return ((timestamp - offset) // FRAMES[frame]) * FRAMES[frame] + offset


def bucket_end(start, frame):
    if frame == "1M":
        date = datetime.fromtimestamp(start, timezone.utc)
        year, month = divmod(date.year * 12 + date.month, 12)
        return calendar.timegm((year, month + 1, 1, 0, 0, 0))
    return start + FRAMES[frame]


def aggregate(rows, source, target, as_of):
    """Return only complete, contiguous groups closed by as_of."""
    step = NATIVE[source]
    groups = {}
    for row in rows:
        t = row["started"]
        if t + step <= as_of:
            groups.setdefault(bucket_start(t, target), {})[t] = row
    result = []
    for start, members in sorted(groups.items()):
        end = bucket_end(start, target)
        if end > as_of:
            continue
        timeline = range(start, end, step)
        if len(members) != len(timeline) or any(t not in members for t in timeline):
            continue
        values = [members[t] for t in timeline]
        volumes = [r["volume"] for r in values]
        result.append({"started": start, "ended": end, "open": values[0]["open"],
                       "high": max(r["high"] for r in values), "low": min(r["low"] for r in values),
                       "close": values[-1]["close"],
                       "volume": None if None in volumes else sum(volumes)})
    return result


def _lag(values, count):
    result = np.full(len(values), np.nan)
    if len(values) > count:
        result[count:] = values[:-count]
    return result


def _completed_return(close, starts, step):
    result = np.full(len(close), np.nan)
    ends = starts + MINUTE
    closes = np.flatnonzero(ends % step == 0)
    for previous, current in zip(closes[:-1], closes[1:]):
        if ends[current] - ends[previous] == step:
            result[current:current + step // MINUTE] = np.log(close[current] / close[previous])
    return result


def _matrix(rows):
    starts = np.asarray([row["started"] for row in rows], dtype=np.int64)
    high, low, close, volume = (np.array([row[key] for row in rows], dtype=float)
                               for key in ("high", "low", "close", "volume"))
    changes = log_returns(close)
    average_range = ta.atr(high, low, close)
    _, _, macd_histogram = ta.macd(close)
    lower, middle, upper = ta.bollinger(close)
    k, d = ta.stochastic(high, low, close)
    vol_mean, vol_std = ta.sma(volume, 30), ta.rolling(volume, 30, np.std)
    realized = ta.rolling(changes, 30, np.std)
    obv = ta.obv(close, volume)
    values = {
        "ret_1": changes,
        "ret_1_lag": _lag(changes, 1),
        "ret_5": np.log(close / _lag(close, 5)),
        "ret_15": np.log(close / _lag(close, 15)),
        "ema_gap": ta.ema(close, 12) / ta.ema(close, 26) - 1,
        "sma_gap": close / ta.sma(close, 20) - 1,
        "rsi": ta.rsi(close) / 100,
        "macd_norm": macd_histogram / close,
        "atr_frac": average_range / close,
        "adx": ta.adx(high, low, close) / 100,
        "bands_position": ta.ratio(close - middle, upper - lower, default=0),
        "stochastic_k": k / 100,
        "stochastic_d": d / 100,
        "vwap_gap": close / ta.rolling_vwap(high, low, close, volume) - 1,
        "obv_impulse": ta.ratio(obv - _lag(obv, 10), 10 * vol_mean, default=0),
        "realized_vol": realized,
        "ret_z": ta.ratio(changes - ta.sma(changes, 30), realized, default=0),
        "volume_z": ta.ratio(volume - vol_mean, vol_std, default=0),
        "context_1h": _completed_return(close, starts, 3600),
        "context_4h": _completed_return(close, starts, 14400),
        "vol_ratio": ta.ratio(realized, ta.sma(realized, 120), default=1),
    }
    return values


FEATURES = (
    "ret_1", "ret_1_lag", "ret_5", "ret_15", "ema_gap", "sma_gap", "rsi",
    "macd_norm", "atr_frac", "adx", "bands_position", "stochastic_k", "stochastic_d",
    "vwap_gap", "obv_impulse", "realized_vol", "ret_z", "volume_z",
    "context_1h", "context_4h", "vol_ratio",
)


def regime(values):
    if values["vol_ratio"] > 2.8 or abs(values["ret_z"]) > 4:
        return "abnormal", min(1.0, max(values["vol_ratio"] / 5, abs(values["ret_z"]) / 6))
    if abs(values["bands_position"]) > 0.5 and values["volume_z"] > 1.5:
        return "breakout", min(1.0, abs(values["bands_position"]))
    if values["vol_ratio"] > 1.5:
        return "high volatility", min(1.0, values["vol_ratio"] / 2.8)
    if values["vol_ratio"] < 0.65:
        return "low volatility", min(1.0, 1 - values["vol_ratio"])
    if values["adx"] >= 0.25:
        return ("bullish trend" if values["ema_gap"] >= 0 else "bearish trend"), values["adx"]
    if abs(values["bands_position"]) >= 0.35 and values["adx"] < 0.2:
        return "mean reverting", min(1.0, abs(values["bands_position"]))
    return "sideways", 1 - values["adx"]


@dataclass(frozen=True)
class Snapshot:
    as_of: int
    first_candle: int
    last_candle: int
    close: float
    values: dict
    regime: str
    strength: float


def snapshots(rows):
    """Stream chronological rows with only past feature data and reset after a gap."""
    group = []
    previous = None
    for row in rows:
        started = row["started"]
        if group and started != previous + MINUTE:
            yield from _snapshots(group)
            group.clear()
        if row["volume"] is None:
            if group:
                yield from _snapshots(group)
                group.clear()
        else:
            group.append(row)
        previous = started
    if group:
        yield from _snapshots(group)


def _snapshots(rows):
    if len(rows) < 481:
        return
    series = _matrix(rows)
    for index, row in enumerate(rows):
        values = {name: float(series[name][index]) for name in FEATURES}
        if all(np.isfinite(value) for value in values.values()):
            label, strength = regime(values)
            yield Snapshot(row["started"] + MINUTE, rows[0]["started"], row["started"],
                           row["close"], values, label, float(strength))


def observed_market_features(store, symbol, as_of):
    """Forward research metadata, with both exchange time and receipt time bounded."""
    def latest(kind, at, max_age):
        event = store.latest_event(symbol, kind, at * 1_000_000)
        if event is None or at * 1_000_000 - event["event_us"] > max_age * 1_000_000:
            return None
        return event["payload"]

    quote = latest("ob_l1", as_of, 15)
    book = latest("order_book", as_of, 15)
    ticker = latest("ticker", as_of, 30)
    prior_ticker = latest("ticker", as_of - 300, 30)
    funding = latest("funding_rate", as_of, 120)
    prior_funding = latest("funding_rate", as_of - 8 * 3600, 120)
    spread = imbalance = oi_change = funding_change = None
    if quote:
        spread = (quote["ask"] - quote["bid"]) / ((quote["ask"] + quote["bid"]) / 2)
    if book and book["checksum_validated"]:
        bid = sum(float(size) for _, size in book["bids"])
        ask = sum(float(size) for _, size in book["asks"])
        if bid + ask > 0:
            imbalance = (bid - ask) / (bid + ask)
    if ticker and prior_ticker:
        current, prior = ticker.get("open_interest"), prior_ticker.get("open_interest")
        if current is not None and prior is not None and prior > 0:
            oi_change = current / prior - 1
    if funding and prior_funding:
        funding_change = funding["rate_percent"] - prior_funding["rate_percent"]
    return {"spread": spread, "book_imbalance": imbalance, "oi_change_5m": oi_change,
            "funding_change_8h_pp": funding_change}
