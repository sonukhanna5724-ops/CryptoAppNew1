"""Forecast summaries, cost accounting and chronological validation."""
import math
from statistics import mean, pstdev

from .market import contiguous


def quantile(values, q):
    ordered = sorted(values)
    index = (len(ordered) - 1) * q
    low = int(index)
    return ordered[low] + (ordered[math.ceil(index)] - ordered[low]) * (index - low)


def summarize(paths, reference, through, step):
    changes = [path[-1][3] / reference - 1 for path in paths]
    trade_changes = [path[-1][3] / path[1][0] - 1 for path in paths]
    candles = []
    for i, rows in enumerate(zip(*paths)):
        opening, high, low, closing = [quantile(list(xs), .5) for xs in zip(*rows)]
        closes = [row[3] for row in rows]
        candles.append({"time": through + step * i, "open": opening, "high": max(high, opening, closing),
                        "low": min(low, opening, closing), "close": closing,
                        "q10": quantile(closes, .1), "q90": quantile(closes, .9)})
    return {
        "reference": reference, "forecastPrice": mean([path[-1][3] for path in paths]),
        "expectedReturn": mean(changes), "tradeReturn": mean(trade_changes), "volatility": pstdev(changes),
        "upSample": sum(r > 0 for r in changes) / len(paths),
        "downSample": sum(r < 0 for r in changes) / len(paths),
        "flatSample": sum(r == 0 for r in changes) / len(paths),
        "downside": quantile(changes, .1), "upside": quantile(changes, .9), "forecast": candles,
    }


def funding_times(entry, exit_at, interval):
    return range((entry // interval + 1) * interval, exit_at + 1, interval)


def costs(fee, spread, slip, funding):
    return {"execution": 2 * fee + spread + 2 * slip, "funding": funding}


def net(side, gross, cost):
    return side * (gross - cost["funding"]) - cost["execution"]


def bucket(frequency):
    return min(4, int(frequency * 5))


def fit(rows):
    # Mutually exclusive positive, negative and flat outcomes. A uniform Dirichlet prior
    # tempers small samples. Sparse bins use the earlier unconditional distribution.
    bins = [[0, 0, 0] for _ in range(5)]
    total = [0, 0, 0]
    for row in rows:
        i = row["actual"]
        bins[bucket(row["upSample"])][i] += 1
        total[i] += 1

    def posterior(counts):
        return [(n + 1) / (sum(counts) + 3) for n in counts]

    baseline = posterior(total)
    return [posterior(counts) if sum(counts) >= 20 else baseline for counts in bins], baseline


def classify(summary, probability, cost, minimum_probability, edge):
    if probability is None or cost is None:
        return 0
    long = net(1, summary["tradeReturn"], cost)
    short = net(-1, summary["tradeReturn"], cost)
    if long > edge and probability[0] >= minimum_probability:
        return 1
    if short > edge and probability[1] >= minimum_probability:
        return -1
    return 0


def label(reference, close):
    return 0 if close > reference else 1 if close < reference else 2


def windows(rows, lookback, horizon, step, since):
    # Keep evaluation windows disjoint. Candle 0 after the anchor is a one-bar
    # execution delay. Entry is the next open, followed by horizon closed candles.
    last_exit = 0
    for i in range(lookback, len(rows) - horizon):
        history, future = rows[i - lookback:i], rows[i:i + horizon + 1]
        through = history[-1].time + step
        end = through + (horizon + 1) * step
        if through < max(since, last_exit):
            continue
        if contiguous(history + future, step, history[0].time, end):
            yield history, future, through, end
            last_exit = end


def metrics(rows, probabilities, decisions, step, horizon):
    if not rows:
        return None
    actual = [row["actual"] for row in rows]
    brier = mean(sum((p[i] - (i == a)) ** 2 for i in range(3)) for p, a in zip(probabilities, actual))
    log_loss = mean(-math.log(max(p[a], 1e-12)) for p, a in zip(probabilities, actual))
    accuracy = mean(max(range(3), key=p.__getitem__) == a for p, a in zip(probabilities, actual))
    calibration = []
    for side in range(3):
        for i in range(5):
            selected = [(p[side], a == side) for p, a in zip(probabilities, actual) if bucket(p[side]) == i]
            if selected:
                calibration.append({"side": side, "count": len(selected), "predicted": mean(x[0] for x in selected),
                                    "observed": mean(x[1] for x in selected)})
    ece = sum(x["count"] * abs(x["predicted"] - x["observed"]) for x in calibration) / (3 * len(rows))
    realized, path = [], []
    equity = peak = 1.0
    drawdown = 0.0
    for row, side in zip(rows, decisions):
        change = net(side, row["tradeActual"], row["cost"]) if side else 0.0
        realized.append(change)
        equity *= max(1 + change, 0)
        peak = max(peak, equity)
        drawdown = max(drawdown, (peak - equity) / peak)
        path.append([row["end"], equity])
    volatility = pstdev(realized)
    # Use the actual evaluation span, since incomplete windows can be skipped.
    span = max(step * (horizon + 1), rows[-1]["end"] - rows[0]["through"])
    sharpe = mean(realized) / volatility * math.sqrt(len(rows) * 365 * 86400 / span) if volatility else None
    losses = -sum(x for x in realized if x < 0)
    return {"windows": len(rows), "trades": sum(side != 0 for side in decisions), "accuracy": accuracy,
            "brier": brier, "logLoss": log_loss, "ece": ece, "calibration": calibration,
            "netReturn": equity - 1, "maxDrawdown": drawdown, "annualizedSharpe": sharpe,
            "profitFactor": sum(x for x in realized if x > 0) / losses if losses else None, "equity": path}


def walk_forward(rows, step, horizon, threshold, edge):
    # Thresholds are configured before evaluating and no sample labels overlap.
    # Keep the last evaluated block separate from the exploratory fold reports.
    first = len(rows) // 2
    width = (len(rows) - first) // 3
    if width < 1:
        raise ValueError("Insufficient contiguous labeled history for walk-forward evaluation.")
    reports = []
    calibrator = None
    for i in range(3):
        cut = first + i * width
        evaluation = rows[cut:cut + width] if i < 2 else rows[cut:]
        earlier = [r for r in rows[:cut] if r["end"] <= evaluation[0]["through"]]
        if not earlier:
            raise ValueError("No independent calibration history.")
        calibrator, reference = fit(earlier)
        calibrated = [calibrator[bucket(r["upSample"])] for r in evaluation]
        model = metrics(evaluation, calibrated, [classify(r, p, r["decisionCost"], threshold, edge)
                                                for r, p in zip(evaluation, calibrated)], step, horizon)
        frequency = metrics(evaluation, [reference] * len(evaluation), [0] * len(evaluation), step, horizon)
        raw = metrics(evaluation, [[r["upSample"], r["downSample"], r["flatSample"]] for r in evaluation],
                      [0] * len(evaluation), step, horizon)
        always_long = metrics(evaluation, [reference] * len(evaluation), [1] * len(evaluation), step, horizon)
        reports.append({"calibrationWindows": len(earlier), "from": evaluation[0]["through"],
                        "through": evaluation[-1]["end"], "kronos": model, "rawSamples": raw,
                        "frequencyNoTrade": frequency, "alwaysLong": always_long})
    last = reports[-1]
    model, baseline = last["kronos"], last["frequencyNoTrade"]
    gates = {"calibrationHistory": last["calibrationWindows"] >= 100, "heldOutWindows": model["windows"] >= 100,
             "heldOutTrades": model["trades"] >= 25, "brier": model["brier"] < baseline["brier"],
             "logLoss": model["logLoss"] < baseline["logLoss"], "calibrationError": model["ece"] <= .10,
             "afterCosts": model["netReturn"] > 0, "drawdown": model["maxDrawdown"] <= .15}
    return {"folds": reports, "gates": gates, "passed": all(gates.values()), "calibrator": calibrator,
            "through": last["through"], "threshold": threshold, "edge": edge}
