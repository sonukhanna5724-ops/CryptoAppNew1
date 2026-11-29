"""Isolated virtual ledger for shadow candidates, using confirmed post-emission bars."""
from .labels import estimated_cost, gross_return

MIN_TARGET_PROB = 0.42


def open_eligible(db, prediction, candle, config):
    if prediction["ev"] <= 0 or prediction["p_target"] < MIN_TARGET_PROB or not prediction["spread_available"]:
        return
    if candle["started"] != prediction["predicted"]:
        return
    entry = candle["open"]
    if not min(prediction["target"], prediction["stop"]) < entry < max(prediction["target"], prediction["stop"]):
        return
    if db.execute("SELECT 1 FROM paper_positions WHERE status='open'").fetchone():
        return
    realized = db.execute("SELECT coalesce(sum(pnl),0) FROM paper_positions WHERE status='closed'").fetchone()[0]
    equity = config.paper_capital + realized
    notional = min(equity * config.paper_exposure_pct / 100, equity * config.paper_risk_bps / 10_000 /
                   (abs(prediction["stop"] / entry - 1) + prediction["cost"]))
    if notional > 0:
        db.execute("""INSERT OR IGNORE INTO paper_positions
                   (prediction_id, opened, notional, entry, status) VALUES (?,?,?,?, 'open')""",
                   (prediction["id"], candle["started"], notional, entry))


def close_position(db, prediction, barrier, outcome, price, exited):
    entry = db.execute("SELECT * FROM paper_positions WHERE prediction_id=? AND status='open'",
                       (prediction["id"],)).fetchone()
    if entry is None:
        return
    if outcome == "data_gap":
        db.execute("UPDATE paper_positions SET status='void',closed=? WHERE prediction_id=?",
                   (exited, prediction["id"]))
        return
    # Reprice the assumed funding charge at the actual simulated holding time.
    horizon_funding = estimated_cost(prediction["predicted"], prediction["expires"], fee=0, spread=0, slippage=0)
    actual_funding = estimated_cost(entry["opened"], exited, fee=0, spread=0, slippage=0)
    cost = max(0, prediction["cost"] - horizon_funding + actual_funding)
    pnl = entry["notional"] * (gross_return(barrier, price, entry["entry"]) - cost)
    db.execute("UPDATE paper_positions SET status='closed',closed=?,pnl=?,costs=? WHERE prediction_id=?",
               (exited, pnl, cost * entry["notional"], prediction["id"]))
