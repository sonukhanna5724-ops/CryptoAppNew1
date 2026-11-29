"""Bounded experimental statistics. None of these hypotheses activate a model."""
import numpy as np


def log_returns(prices):
    return np.diff(np.log(prices), prepend=np.nan)


def block_bootstrap_mean(values, block=5, draws=400, seed=712):
    """Moving-block bootstrap interval for a time-ordered sample mean."""
    count = len(values)
    if count < 2 * block or not 1 <= block <= 1000 or not 20 <= draws <= 2000:
        return None
    values = np.asarray(values, dtype=float)
    rng = np.random.default_rng(seed)
    count_blocks = (count + block - 1) // block
    offsets = np.arange(block)
    means = []
    for _ in range(draws):
        starts = rng.integers(0, count - block + 1, size=count_blocks)
        sample = values[(starts[:, None] + offsets).ravel()[:count]]
        means.append(np.mean(sample))
    return [float(value) for value in np.quantile(means, [0.025, 0.975])]


def gaussian_return_mle(prices):
    values = log_returns(np.asarray(prices, dtype=float))[1:]
    if len(values) < 2 or not np.all(np.isfinite(values)):
        raise ValueError("Need at least two finite log returns")
    return float(np.mean(values)), float(np.std(values, ddof=0))


def gbm_paths(initial, log_drift, volatility, steps, paths, seed=712):
    """Discrete steps of a GBM hypothesis using per-step log-return parameters."""
    if not 0 < initial or not 0 <= volatility or not 1 <= steps <= 500 or not 1 <= paths <= 10_000:
        raise ValueError("Simulation exceeds research limits")
    innovations = np.random.default_rng(seed).normal(log_drift, volatility, (paths, steps))
    return initial * np.exp(np.cumsum(innovations, axis=1))


def ou_fit(values):
    """Estimate the AR(1) representation. Return no OU hypothesis for non-reverting fits."""
    values = np.asarray(values, dtype=float)
    if len(values) < 4 or not np.all(np.isfinite(values)) or np.var(values[:-1]) == 0:
        return None
    x = np.column_stack([np.ones(len(values) - 1), values[:-1]])
    intercept, speed = np.linalg.lstsq(x, values[1:], rcond=None)[0]
    if not 0 < speed < 1:
        return None
    residual = values[1:] - (intercept + speed * values[:-1])
    return {"kappa": float(-np.log(speed)), "level": float(intercept / (1 - speed)),
            "innovation_sigma": float(np.std(residual))}
