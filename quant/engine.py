"""Persist forward shadow forecasts and score them without rewriting inputs."""
import logging
from dataclasses import asdict

from .config import FEATURE_VERSION, SYMBOL
from .exchange import DeltaError
from .features import CONTEXT, observed_market_features, snapshots
from .labels import OUTCOMES, Barrier, barriers, estimated_cost, expected_value, gross_return, resolve
from .model import ENTRY_DELAY_SECONDS, infer
from .paper import close_position, open_eligible
from .store import digest, encoded

LOG = logging.getLogger(__name__)
MAX_OUTCOME_WAIT = 1800


def publish_shadow(store, config, now):
    rows = store.candles(SYMBOL, end=now - 60, limit=CONTEXT)
    if not rows or now - rows[-1]["started"] - 60 > config.stale_seconds:
        store.health("inference", "data_stale", now)
        return 0
    point = next(reversed(list(snapshots(rows))), None)
    if point is None or point.last_candle != rows[-1]["started"]:
        store.health("inference", "warming_up", now)
        return 0
    store.health("regime", point.regime, now)
    scheduled = (now // 60 + 1) * 60
    if scheduled != point.as_of + ENTRY_DELAY_SECONDS:
        store.health("inference", "awaiting_current_close", now)
        return 0
    artifacts = store.current_models(SYMBOL)
    if not artifacts:
        store.health("inference", "model_not_ready", now)
        return 0
    observation = observed_market_features(store, SYMBOL, point.as_of)
    quote = store.latest_event(SYMBOL, "ob_l1", now * 1_000_000)
    has_quote = quote is not None and now * 1_000_000 - quote["event_us"] <= 30_000_000
    spread = 0.0002
    if has_quote:
        bid, ask = quote["payload"]["bid"], quote["payload"]["ask"]
        spread = (ask - bid) / ((bid + ask) / 2)
        if spread >= 0.05:
            has_quote, spread = False, 0.0002
    written = 0
    with store.connection() as db:
        product = db.execute("SELECT taker_fee FROM products WHERE symbol=?", (SYMBOL,)).fetchone()
        fee = product["taker_fee"] if product else None
        fee = fee if fee is not None and 0 <= fee < 0.02 else 0.0006
        for (direction, horizon), model in artifacts.items():
            if (model["data_end"] >= point.as_of or model["trained"] >= scheduled or
                    model["feature_version"] != FEATURE_VERSION):
                continue
            try:
                probabilities, explanation = infer(model["artifact"], point)
            except (ValueError, KeyError, TypeError) as exc:
                LOG.warning("Skipped invalid artifact %s: %s", model["id"], type(exc).__name__)
                continue
            barrier = barriers(direction, point.close, point.values["atr_frac"])
            expires = scheduled + horizon * 60
            cost = estimated_cost(scheduled, expires, fee=fee, spread=spread)
            ev = expected_value(probabilities, barrier, model["artifact"]["neither_payoff"], cost)
            identity = digest(encoded([model["id"], scheduled]))[:24]
            provenance = encoded({"version": FEATURE_VERSION, "features": point.values, "closed_as_of": point.as_of,
                                  "first_candle_start": point.first_candle, "last_candle_start": point.last_candle,
                                  "regime_strength": point.strength, "entry_source": "last REST-closed minute",
                                  "observed_market_features": observation,
                                  "quote_event_us": quote["event_us"] if has_quote else None})
            written += db.execute(
                """INSERT OR IGNORE INTO predictions
                (id,model_id,symbol,direction,horizon,predicted,recorded,expires,entry,target,stop,p_target,p_stop,
                 p_neither,ev,cost,regime,spread_available,features,explanation) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (identity, model["id"], SYMBOL, direction, horizon, scheduled, now, expires, barrier.entry,
                 barrier.target, barrier.stop, *probabilities, ev, cost, point.regime, has_quote,
                 provenance, encoded(explanation)),
            ).rowcount
    store.health("inference", "shadow_only", now)
    return written


def collect_feedback(store, config, now, rest=None):
    with store.connection() as db:
        pending = db.execute(
            "SELECT p.* FROM predictions p LEFT JOIN outcomes o ON o.prediction_id=p.id "
            "WHERE o.prediction_id IS NULL AND p.predicted+60<=? ORDER BY p.predicted,p.horizon,p.id LIMIT 300",
            (now,),
        ).fetchall()
    if not pending:
        return 0
    start = pending[0]["predicted"]
    end = max(p["expires"] for p in pending)
    rows = store.candles(SYMBOL, start=start, end=min(now-60, end-60))
    by_time = {row["started"]: row for row in rows}
    fine_cache = {}

    def finer(timestamp):
        if timestamp not in fine_cache:
            if len(fine_cache) >= 4:
                return []
            fine = store.candles(SYMBOL, "5s", timestamp, timestamp + 55, limit=12)
            if len(fine) < 12 and rest is not None:
                try:
                    candles = rest.candles(SYMBOL, "5s", timestamp, timestamp + 55, now)
                except DeltaError:
                    candles = []
                if candles:
                    store.write_market(candles=candles)
                    fine = [asdict(candle) for candle in candles]
            fine_cache[timestamp] = fine
        return fine_cache[timestamp]

    resolutions = {}
    for p in pending:
        if p["expires"] <= now:
            window = [by_time[t] for t in range(p["predicted"], p["expires"], 60) if t in by_time]
            barrier = Barrier(p["direction"], p["entry"], p["target"], p["stop"])
            resolutions[p["id"]] = barrier, resolve(barrier, window, p["predicted"], p["horizon"], finer)

    resolved = 0
    with store.connection() as db:
        for p in pending:
            first = by_time.get(p["predicted"])
            # Restrict new positions to newly observed opens. Never enter historical shadow predictions on restart.
            if first is not None and now - p["predicted"] < 150:
                open_eligible(db, p, first, config)
            if p["id"] not in resolutions:
                continue
            barrier, outcome = resolutions[p["id"]]
            if outcome is None:
                if now - p["expires"] < MAX_OUTCOME_WAIT:
                    continue
                label, price, ambiguous, exited = "data_gap", None, False, p["expires"]
                gross = net = error = None
            else:
                label, price, ambiguous, exited = outcome
                gross = gross_return(barrier, price)
                net = gross - p["cost"]
                error = sum((p["p_" + value] - float(label == value)) ** 2 for value in OUTCOMES)
            inserted = db.execute(
                "INSERT OR IGNORE INTO outcomes VALUES (?,?,?,?,?,?,?,?,?)",
                (p["id"], label, exited, price, gross, net, error, ambiguous, now),
            ).rowcount
            if inserted:
                close_position(db, p, barrier, label, price, exited)
                resolved += 1
    return resolved
