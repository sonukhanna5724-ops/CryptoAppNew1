"""Chronological, purged logistic baseline and independent probability calibration."""
from dataclasses import dataclass

import numpy as np
from sklearn.linear_model import LogisticRegression
from threadpoolctl import threadpool_limits

from .config import FEATURE_VERSION, HORIZONS, POLICY_VERSION, SYMBOL
from .features import FEATURES, Snapshot, snapshots
from .labels import OUTCOMES, Barrier, barriers, estimated_cost, expected_value, gross_return, resolve
from .math_models import block_bootstrap_mean

SEED = 712
MIN_SAMPLES = 1600
TEMPERATURES = (0.5, 0.7, 0.85, 1.0, 1.15, 1.35, 1.6, 2.0, 2.6)
EMBARGO_SECONDS = 60
# Registered in advance. Test partitions never choose a feature set or a threshold.
EXPERIMENTS = {"regularized-logistic": {"C": 0.5, "features": FEATURES}}
ENTRY_DELAY_SECONDS = 60


@dataclass(frozen=True)
class Sample:
    snapshot: Snapshot
    barrier: Barrier
    timestamp: int
    ends: int
    outcome: int
    gross: float
    cost: float


def samples(rows, features, direction, horizon):
    by_time = {row["started"]: row for row in rows}
    result = []
    for point in features:
        start = point.as_of + ENTRY_DELAY_SECONDS
        window = [by_time.get(start + i * 60) for i in range(horizon)]
        if any(row is None for row in window):
            continue
        barrier = barriers(direction, point.close, point.values["atr_frac"])
        label, price, _, exited = resolve(barrier, window, start, horizon)
        result.append(Sample(point, barrier, start, start + horizon * 60, OUTCOMES.index(label),
                             gross_return(barrier, price), estimated_cost(start, exited)))
    return result


def partitions(rows, cal_at, test_at, stop_at=None):
    if not 0 < cal_at < test_at < (len(rows) if stop_at is None else stop_at) <= len(rows):
        raise ValueError("Invalid chronological partition")
    calibration_time = rows[cal_at].timestamp
    test_time = rows[test_at].timestamp
    train = [row for row in rows[:cal_at] if row.ends + EMBARGO_SECONDS <= calibration_time]
    calibration = [row for row in rows[cal_at:test_at] if row.ends + EMBARGO_SECONDS <= test_time]
    test = rows[test_at:stop_at]
    if not train or not calibration or not test:
        raise ValueError("Insufficient samples after purge and embargo")
    assert max(row.ends for row in train) < calibration[0].timestamp
    assert max(row.ends for row in calibration) < test[0].timestamp
    return train, calibration, test


def _matrix(rows, names):
    return np.array([[row.snapshot.values[key] for key in names] for row in rows], dtype=float)


def softmax(logits, temperature=1.0):
    if not np.isfinite(temperature) or temperature <= 0:
        raise ValueError("Invalid probability calibration")
    logits = np.asarray(logits, dtype=float) / temperature
    logits -= np.max(logits, axis=-1, keepdims=True)
    values = np.exp(logits)
    return values / values.sum(axis=-1, keepdims=True)


def log_loss(probabilities, labels):
    matrix = np.asarray(probabilities)
    return float(-np.log(matrix[np.arange(len(labels)), labels].clip(1e-12, 1)).mean())


def calibrate(logits, labels):
    return min(TEMPERATURES, key=lambda value: log_loss(softmax(logits, value), labels))


def _fit(train, calibration):
    spec = EXPERIMENTS["regularized-logistic"]
    names = spec["features"]
    train_x = _matrix(train, names)
    train_y = np.array([row.outcome for row in train])
    if len(train) < 150 or len(calibration) < 50 or min(np.bincount(train_y, minlength=3)) < 15:
        raise ValueError("Insufficient class support for training")
    center = train_x.mean(axis=0)
    scale = train_x.std(axis=0)
    scale[scale == 0] = 1.0
    classifier = LogisticRegression(C=spec["C"], max_iter=400, random_state=SEED)
    with threadpool_limits(limits=1):
        classifier.fit((train_x - center) / scale, train_y)
        logits = classifier.decision_function((_matrix(calibration, names) - center) / scale)
    cal_y = [row.outcome for row in calibration]
    if len(set(cal_y)) < 3:
        raise ValueError("Calibration requires all three outcome classes")
    neither = [row.gross for row in calibration if row.outcome == 2]
    return {
        "method": "regularized-logistic", "feature_version": FEATURE_VERSION, "names": names,
        "center": center.tolist(), "scale": scale.tolist(), "coef": classifier.coef_.tolist(),
        "intercept": classifier.intercept_.tolist(), "temperature": calibrate(logits, cal_y),
        "neither_payoff": float(np.mean(neither)),
        "baseline": ((np.bincount(train_y, minlength=3) + 1) / (len(train_y) + 3)).tolist(),
    }


def _scores(artifact, matrix):
    coefficients = np.asarray(artifact["coef"])
    normal = (matrix - artifact["center"]) / artifact["scale"]
    return softmax(normal @ coefficients.T + artifact["intercept"], artifact["temperature"])


def infer(artifact, snapshot):
    if artifact["feature_version"] != FEATURE_VERSION:
        raise ValueError("Feature version mismatch")
    names = artifact["names"]
    values = np.array([snapshot.values[name] for name in names], dtype=float)
    probabilities = _scores(artifact, values).tolist()
    if len(probabilities) != 3 or not all(np.isfinite(probabilities)):
        raise ValueError("Invalid model prediction")
    contrast = (np.asarray(artifact["coef"][0]) - artifact["coef"][1]) * (
        (values - artifact["center"]) / artifact["scale"]
    )
    influential = sorted(zip(names, contrast), key=lambda item: abs(item[1]), reverse=True)[:4]
    return probabilities, [{"feature": name, "target_vs_stop": float(value)} for name, value in influential]


def _probability_report(prob, truth):
    proof = np.eye(3)[truth]
    forecast = prob.argmax(axis=1)
    bins = []
    for first in range(0, 10):
        values = prob[:, 0]
        group = (values >= first / 10) & (values < (first + 1) / 10 if first != 9 else values <= 1)
        if group.any():
            bins.append({"n": int(group.sum()), "forecast": float(values[group].mean()),
                         "observed": float(proof[group, 0].mean())})
    scores = {}
    for index, label in enumerate(OUTCOMES):
        tp = int(((forecast == index) & (truth == index)).sum())
        predicted = int((forecast == index).sum())
        actual = int((truth == index).sum())
        scores[label] = {"precision": tp / predicted if predicted else None,
                         "recall": tp / actual if actual else None}
    return {"log_loss": log_loss(prob, truth), "brier": float(np.sum((prob - proof) ** 2, axis=1).mean()),
            "target_ece": sum(v["n"] * abs(v["forecast"] - v["observed"]) for v in bins) / len(truth),
            "target_calibration": bins, "classification": scores}


def trading_metrics(returns):
    size = len(returns)
    if not size:
        return {"trades": 0, "net_return": None, "mean_return": None, "max_drawdown": None,
                "sharpe_per_trade": None, "sortino_per_trade": None, "profit_factor": None,
                "win_rate": None, "mean_ci95": None}
    values = np.asarray(returns, dtype=float)
    # Compound sequential returns with unit notional for the research statistic.
    equity = np.cumprod(np.r_[1.0, 1 + values])
    peaks = np.maximum.accumulate(equity)
    average, sigma = float(values.mean()), float(values.std())
    losses = float(-values[values < 0].sum())
    downside = float(np.sqrt(np.mean(np.minimum(values, 0) ** 2)))
    return {
        "trades": size, "net_return": float(equity[-1] - 1), "mean_return": average,
        "max_drawdown": float((1 - equity / peaks).max()), "sharpe_per_trade": average / sigma if sigma else None,
        "sortino_per_trade": average / downside if downside else None,
        "profit_factor": float(values[values > 0].sum()) / losses if losses else None,
        "win_rate": float((values > 0).mean()),
        "mean_ci95": block_bootstrap_mean(values, block=min(10, max(2, size // 15))),
    }


def evaluate(artifact, rows):
    probabilities = _scores(artifact, _matrix(rows, artifact["names"]))
    truth = np.array([row.outcome for row in rows])
    benchmark = np.tile(artifact["baseline"], (len(rows), 1))
    result = {"observations": len(rows), "first": rows[0].timestamp, "last": rows[-1].timestamp,
              "prediction": _probability_report(probabilities, truth),
              "frequency_baseline": _probability_report(benchmark, truth)}
    by_regime = {}
    returns = []
    stressed = []
    predicted_ev = []
    next_allowed = 0
    independent = 0
    for row, prob in zip(rows, probabilities):
        tag = row.snapshot.regime
        stats = by_regime.setdefault(tag, {"observations": 0, "brier_sum": 0.0, "selected": []})
        stats["observations"] += 1
        stats["brier_sum"] += float(np.sum((prob - np.eye(3)[row.outcome]) ** 2))
        if row.timestamp < next_allowed:
            continue
        independent += 1
        next_allowed = row.ends
        ev = expected_value(prob, row.barrier, artifact["neither_payoff"],
                            estimated_cost(row.timestamp, row.ends))
        if ev > 0 and prob[0] >= 0.4:
            net = row.gross - row.cost
            returns.append(net)
            stressed.append(row.gross - 2 * row.cost)
            predicted_ev.append(ev)
            stats["selected"].append(net)
    result.update({"nonoverlapping_observations": independent, "backtest": trading_metrics(returns),
                   "double_cost_stress": trading_metrics(stressed),
                   "mean_selected_ev": float(np.mean(predicted_ev)) if predicted_ev else None,
                   "regimes": {tag: {"observations": stat["observations"],
                                     "brier": stat["brier_sum"] / stat["observations"],
                                     "trades": len(stat["selected"]),
                                     "mean_net_return": float(np.mean(stat["selected"])) if stat["selected"] else None}
                               for tag, stat in by_regime.items()}})
    return result


def train_candidates(store, now, lookback_days):
    rows = store.candles(SYMBOL, start=now - lookback_days * 86400, end=now - 60)
    points = list(snapshots(rows))
    if len(points) < MIN_SAMPLES:
        return [], {"reason": "insufficient contiguous feature rows", "rows": len(rows), "usable": len(points)}
    candidates = []
    issues = {}
    for direction in ("long", "short"):
        for horizon in HORIZONS:
            dataset = samples(rows, points, direction, horizon)
            key = f"{direction}/{horizon}m"
            if len(dataset) < MIN_SAMPLES:
                issues[key] = "insufficient labeled observations"
                continue
            size = len(dataset)
            try:
                folds = []
                # Expanding training windows, with early assessment blocks inside development only.
                for cal_frac, test_frac, end_frac in ((0.35, 0.45, 0.53), (0.43, 0.53, 0.61), (0.51, 0.61, 0.69)):
                    train, calibration, check = partitions(dataset, int(size * cal_frac), int(size * test_frac),
                                                           int(size * end_frac))
                    artifact = _fit(train, calibration)
                    folds.append(evaluate(artifact, check))
                train, calibration, holdout = partitions(dataset, int(size * 0.60), int(size * 0.80))
                artifact = _fit(train, calibration)
                evaluation = {"walk_forward": folds, "holdout": evaluate(artifact, holdout),
                              "training_count": len(train), "calibration_count": len(calibration),
                              "first_input": rows[0]["started"], "last_input": rows[-1]["started"],
                              "input_count": len(rows), "status": "research_only"}
                identifier = store.put_model(SYMBOL, direction, horizon, FEATURE_VERSION, POLICY_VERSION,
                                             now, max(row.ends for row in dataset), artifact, evaluation)
                candidates.append(identifier)
            except ValueError as exc:
                issues[key] = str(exc)
    return candidates, {"rows": len(rows), "usable": len(points), "issues": issues, "models": candidates}
