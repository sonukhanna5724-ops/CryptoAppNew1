"""Causal NumPy indicators with explicit warmup and Wilder smoothing."""
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


def rolling(values, period, reduce):
    values = np.asarray(values, dtype=float)
    result = np.full(len(values), np.nan)
    if len(values) >= period:
        result[period - 1:] = reduce(sliding_window_view(values, period), axis=1)
    return result


def sma(values, period):
    return rolling(values, period, np.mean)


def smoother(values, period, alpha):
    values = np.asarray(values, dtype=float)
    result = np.full(len(values), np.nan)
    size = 0
    total = 0.0
    previous = np.nan
    for index, value in enumerate(values):
        if not np.isfinite(value):
            size = 0
            total = 0.0
            previous = np.nan
        elif size < period:
            size += 1
            total += value
            if size == period:
                previous = total / period
                result[index] = previous
        else:
            previous += alpha * (value - previous)
            result[index] = previous
    return result


def ema(values, period):
    return smoother(values, period, 2 / (period + 1))


def wilder(values, period):
    return smoother(values, period, 1 / period)


def ratio(a, b, default=np.nan):
    a, b = np.asarray(a), np.asarray(b)
    result = np.full(np.broadcast_shapes(a.shape, b.shape), default, dtype=float)
    known = np.isfinite(a) & np.isfinite(b)
    np.divide(a, b, out=result, where=known & (b != 0))
    return np.where(known, result, np.nan)


def rsi(close, period=14):
    changes = np.diff(close, prepend=np.nan)
    gain = wilder(np.maximum(changes, 0), period)
    loss = wilder(np.maximum(-changes, 0), period)
    return 100 * ratio(gain, gain + loss, default=50 / 100)


def true_range(high, low, close):
    previous = np.roll(close, 1)
    previous[0] = np.nan
    return np.maximum(high - low, np.maximum(abs(high - previous), abs(low - previous)))


def atr(high, low, close, period=14):
    return wilder(true_range(high, low, close), period)


def adx(high, low, close, period=14):
    up = np.diff(high, prepend=np.nan)
    down = -np.diff(low, prepend=np.nan)
    plus = np.where(np.isfinite(up), np.where((up > down) & (up > 0), up, 0), np.nan)
    minus = np.where(np.isfinite(down), np.where((down > up) & (down > 0), down, 0), np.nan)
    smoothed_range = atr(high, low, close, period)
    pdi = ratio(wilder(plus, period), smoothed_range, default=0)
    mdi = ratio(wilder(minus, period), smoothed_range, default=0)
    return 100 * wilder(ratio(abs(pdi - mdi), pdi + mdi, default=0), period)


def macd(close):
    line = ema(close, 12) - ema(close, 26)
    signal = ema(line, 9)
    return line, signal, line - signal


def bollinger(close, period=20):
    center = sma(close, period)
    width = 2 * rolling(close, period, np.std)
    return center - width, center, center + width


def stochastic(high, low, close, period=14):
    lower = rolling(low, period, np.min)
    upper = rolling(high, period, np.max)
    k = 100 * ratio(close - lower, upper - lower, default=0.5)
    return k, sma(k, 3)


def rolling_vwap(high, low, close, volume, period=20):
    return ratio(sma((high + low + close) / 3 * volume, period), sma(volume, period))


def obv(close, volume):
    increments = np.sign(np.diff(close, prepend=close[0])) * volume
    return np.cumsum(increments)
