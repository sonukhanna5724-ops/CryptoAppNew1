"""Historical, closed-candle walk-forward validation for one contract and profile."""
import argparse
from bisect import bisect_right
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import time

from .market import boundary, Delta, FRAMES, SYMBOL
from .model import Predictor, VERSION
from .research import costs, funding_times, label, summarize, walk_forward, windows
from .scanner import history, Settings
from .store import Store


def run(delta, store, model, settings, market, frame, horizon, since, end, progress=None):
    step = FRAMES[frame]
    if not market.linear or market.fee is None or not market.funding_step:
        raise ValueError("No supported fee or funding metadata for this contract.")
    if since < date("2025-09-10"):
        raise ValueError("Use evaluation dates after publication of both pinned checkpoints (2025-09-10 UTC onward).")
    bars = history(delta, store, market.symbol, frame, since - settings.lookback * step, end)
    rates = delta.funding(market.symbol, market.funding_step, since, end)
    rate_times = sorted(rates)
    records = []
    skipped_funding = 0
    for context, future, anchor, ends in windows(bars, settings.lookback, horizon, step, since):
        entry = anchor + step
        settlements = funding_times(entry, ends, market.funding_step)
        if any(t not in rates for t in settlements):
            skipped_funding += 1
            continue
        reference = context[-1].close
        paths = model.paths(market.symbol, context, step, horizon + 1, settings.samples)
        summary = summarize(paths, reference, anchor, step)
        previous_rate = bisect_right(rate_times, anchor) - 1
        known_funding = (rates[rate_times[previous_rate]] if previous_rate >= 0 and
                         anchor - rate_times[previous_rate] <= market.funding_step else None)
        decision_cost = costs(market.fee, settings.backtest_spread, settings.slippage,
                              (known_funding or 0) * len(settlements)) if known_funding is not None or not settlements else None
        records.append({key: summary[key] for key in ("tradeReturn", "upSample", "downSample", "flatSample")} |
                       {"through": anchor, "end": ends,
                        "actual": label(reference, future[-1].close), "tradeActual": future[-1].close / future[1].open - 1,
                        "decisionCost": decision_cost,
                        "cost": costs(market.fee, settings.backtest_spread, settings.slippage, sum(rates[t] for t in settlements))})
        if progress and len(records) % 20 == 0:
            progress(len(records))
    report = walk_forward(records, step, horizon, settings.probability, settings.edge)
    report.update({"model": VERSION, "symbol": market.symbol, "frame": frame, "horizon": horizon,
                   "lookback": settings.lookback, "samples": settings.samples, "windows": len(records),
                   "from": since, "requestedThrough": end, "missingFundingWindows": skipped_funding,
                   "fee": market.fee, "fundingInterval": market.funding_step, "slippage": settings.slippage,
                   "assumedSpread": settings.backtest_spread})
    return report


def date(value):
    return int(datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("symbol")
    ap.add_argument("frame", choices=FRAMES)
    ap.add_argument("horizon", type=int)
    ap.add_argument("--start", required=True, type=date)
    ap.add_argument("--end", required=True, type=date)
    ap.add_argument("--database", default=".kronos-data/research.sqlite")
    args = ap.parse_args()
    settings = Settings.load()
    step = FRAMES[args.frame]
    if not SYMBOL.fullmatch(args.symbol) or args.frame not in settings.frames or args.horizon not in settings.horizons:
        ap.error("Use a valid symbol and a configured frame/horizon.")
    begin = args.start // step * step
    end = min(args.end, boundary(time.time(), step))
    if begin >= end or (end - begin) // step > 30_000:
        ap.error("Choose a closed date range of up to 30,000 candles.")
    path = Path(args.database)
    path.parent.mkdir(parents=True, exist_ok=True)
    store, delta = Store(path), Delta()
    product = delta.products().get(args.symbol)
    if not product:
        ap.error("Symbol is outside the current live Delta India perpetual catalog.")
    model = Predictor(settings.device, settings.threads)
    report = run(delta, store, model, settings, product, args.frame, args.horizon, begin, end,
                 lambda n: print(f"Processed {n} independent windows", file=sys.stderr, flush=True))
    store.save_evaluation(args.symbol, settings.profile(args.frame, args.horizon), report)
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
