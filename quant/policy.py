"""Pre-registered research checks. Forward promotion is intentionally unavailable."""
MIN_INDEPENDENT = 80
MIN_BACKTEST_TRADES = 30
MAX_TARGET_ECE = 0.12
MAX_DRAWDOWN = 0.10


def offline_checks(holdout):
    scores = holdout["prediction"]
    baseline = holdout["frequency_baseline"]
    trades = holdout["backtest"]
    interval = trades["mean_ci95"]
    return {
        "independent_observations": holdout["nonoverlapping_observations"] >= MIN_INDEPENDENT,
        "target_calibration": scores["target_ece"] <= MAX_TARGET_ECE,
        "predictive_benchmark": scores["brier"] <= baseline["brier"] and scores["log_loss"] <= baseline["log_loss"],
        "minimum_selected_trades": trades["trades"] >= MIN_BACKTEST_TRADES,
        "positive_net_payoff_interval": interval is not None and interval[0] > 0,
        "drawdown": trades["max_drawdown"] is not None and trades["max_drawdown"] <= MAX_DRAWDOWN,
        "double_cost_stress": (holdout["double_cost_stress"]["mean_return"] or 0) > 0,
    }
