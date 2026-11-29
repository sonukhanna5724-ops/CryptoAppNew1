"""Directional triple-barrier outcomes and explicit single-count execution costs."""
from dataclasses import dataclass
from math import isclose

OUTCOMES = ("target", "stop", "neither")


@dataclass(frozen=True)
class Barrier:
    direction: str
    entry: float
    target: float
    stop: float


def barriers(direction, entry, atr_fraction):
    if direction not in ("long", "short") or entry <= 0 or atr_fraction < 0:
        raise ValueError("Invalid barrier inputs")
    distance = entry * min(0.04, max(0.0015, atr_fraction * 3.0))
    sign = 1 if direction == "long" else -1
    return Barrier(direction, entry, entry + sign * 1.5 * distance, entry - sign * distance)


def gross_return(barrier, exit_price, entry_price=None):
    entry = barrier.entry if entry_price is None else entry_price
    return (1 if barrier.direction == "long" else -1) * (exit_price / entry - 1)


def resolve(barrier, candles, start, horizon, higher_resolution=None):
    """Only grade complete minute timelines. Stop first for ambiguous OHLC."""
    if len(candles) != horizon or any(row["started"] != start + i * 60 for i, row in enumerate(candles)):
        return None
    for row in candles:
        outcome = _touch(barrier, row)
        if not outcome:
            continue
        status, price, ambiguous = outcome
        if ambiguous and higher_resolution:
            smaller = list(higher_resolution(row["started"]))
            if len(smaller) == 12 and all(t["started"] == row["started"] + index * 5
                                          for index, t in enumerate(smaller)):
                for sub in smaller:
                    touched = _touch(barrier, sub)
                    if touched:
                        return (*touched, sub["started"] + 5)
        return status, price, ambiguous, row["started"] + 60
    return "neither", candles[-1]["close"], False, start + horizon * 60


def _touch(b, row):
    if b.direction == "long":
        stop_gap = row["open"] <= b.stop
        target_gap = row["open"] >= b.target
        stop = row["low"] <= b.stop
        target = row["high"] >= b.target
    else:
        stop_gap = row["open"] >= b.stop
        target_gap = row["open"] <= b.target
        stop = row["high"] >= b.stop
        target = row["low"] <= b.target
    if stop_gap:
        return "stop", row["open"], False
    if target_gap:
        return "target", b.target, False
    if stop:
        return "stop", b.stop, target
    if target:
        return "target", b.target, False
    return None


def estimated_cost(start, end, fee=0.0006, spread=0.0002, slippage=0.0001, event_funding=0.001):
    """Round trip. Spread is one full spread and slippage is a one-way fraction."""
    if not 0 <= fee < 0.05 or not 0 <= spread < 0.05 or not 0 <= slippage < 0.05 or not 0 <= event_funding < 0.05:
        raise ValueError("Invalid cost inputs")
    settlements = max(0, end // 28800 - start // 28800)
    return 2 * fee + spread + 2 * slippage + settlements * event_funding


def expected_value(probabilities, barrier, neither_payoff, round_trip_cost):
    if len(probabilities) != 3 or any(not 0 <= p <= 1 for p in probabilities) or not isclose(sum(probabilities), 1, abs_tol=1e-8):
        raise ValueError("Invalid probability distribution")
    outcomes = (gross_return(barrier, barrier.target), gross_return(barrier, barrier.stop), neither_payoff)
    return sum(p * payoff for p, payoff in zip(probabilities, outcomes)) - round_trip_cost
