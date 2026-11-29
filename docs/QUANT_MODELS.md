# Quant model and validation policy

## Time and inputs

The BTCUSD training unit is a closed one-minute candle. A feature timestamp is the UTC close of that minute. The reference used for the barrier is its closing price. Historical labels start one minute after the feature timestamp to model ingestion and publication latency. Forward predictions are written before their first eligible candle starts, and skip cycles when a closed minute, consistent warmup, or compatible model is missing. Both the exchange timestamp and local receipt timestamp must be at or before feature time for optional live observations. Source data are never backfilled with dummy rows.

The versioned OHLCV registry includes log returns and lags, SMA and EMA gaps, Wilder RSI, ATR and ADX, MACD, Bollinger position, Stochastic %K/%D, rolling VWAP, OBV impulse, volatility, normalized returns and volume, and returns from completed 1h/4h candles. Smoothing starts with an arithmetic warmup seed. Flat RSI is defined as 50. Forward snapshots also record available spread, checksum-validated depth imbalance, 5m open-interest change and 8h funding-rate change. Those observations stay outside the learner until a sufficiently long, point-in-time history exists. Volume profiles require valid historical trade coverage and are deferred.

The registry of timeframe utilities supports the requested clock periods on complete source groups. UTC daily boundaries, Monday weeks, epoch-aligned 3D intervals and actual calendar months are explicit. Delta native REST 12h is unavailable, so 12h uses lower candles, as do 8h, 3D and 1M. The current worker persists BTCUSD 1m, 1h and 4h feeds and uses 5s on demand when resolving ambiguous outcomes. It does not subscribe to every chart timeframe. The existing terminal's chart buttons are separate from the model's 5m and 15m prediction horizons. [Delta candles](https://docs.delta.exchange/#get-historical-ohlc-candles)

## Outcomes and expected value

Long and short are modeled separately. The stop is three minute ATRs from the entry reference, bounded to 0.15%–4% of the price. The target is 1.5 times that distance, on the favorable side. There are three mutually exclusive outcomes. Target first, stop first, or neither by expiry. A stop crossed at the open fills at the adverse opening price in the simulation. Target gaps receive the barrier price. For ambiguous forward bars, the worker can fetch at most four unique one-minute groups of public 5s bars per cycle and uses them only if all twelve are present. Otherwise, including in initial historical training, the stop-first rule applies. A gap in the required future window leaves the observation unscored.

Multinomial logistic regression is the fixed, reproducible initial candidate. Each direction/horizon has its own artifact, trained on standardized inputs with L2 regularization. The calibration set selects a scalar softmax temperature using log loss. All three probabilities are normalized. Displayed influence ranks standardized contributions to the uncalibrated target-versus-stop logit contrast. These are associations. Regime labels are a deterministic heuristic on trend, volatility and volume inputs, with a score describing that rule's strength.

Expected return is
```
P(target) × gross target payoff + P(stop) × gross stop payoff
  + P(neither) × calibration-set mean gross expiry payoff
  − modeled round-trip cost
```
The modeled cost adds entry and exit taker fees, one full spread, two one-way slippage charges, and a conservative 10 bps per crossed 8h funding boundary. Offline defaults are 6 bps per side for fees, 2 bps full spread and 1 bp per side for slippage. Forward forecasts use the public product fee and a recent spread when available, and record whether that spread was observed. Funding is a conservative charge scenario independent of direction. Exact funding settlement histories and futures-specific execution fees are still required for production validation.

## Historical evaluation

The first 60% of eligible labeled rows train the final candidate, the next 20% calibrate it, and the last 20% score the untouched per-run holdout. Three expanding-window development tests stay before the holdout boundary. One minute of embargo separates previous label expiry from the next assessment boundary. No random splits are used. Probability metrics include log loss, multiclass Brier score, target reliability and class precision/recall. Paper-style backtests select nonoverlapping windows with positive modeled EV and at least 40% target probability, and report cost stress, compounded unit-notional returns, per-trade risk ratios, drawdown and block-bootstrap intervals. A smoothed frequency benchmark uses only each fold's training classes. The backtest is a research scenario. It uses a known close as its barrier reference, conservative stop/target gap rules, modeled costs, and no intrabar execution guarantees.

Repeated scheduled fits can reuse past holdout periods for research monitoring. Promotion will require separately locked, forward observations made after artifact creation and a preregistered multiple-comparison procedure. Neither the holdout nor the shadow results confer production eligibility.

## Versioned policy

`research-v1` reports offline checks for at least 80 nonoverlapping observations, target calibration error no greater than 0.12, Brier and log loss at most the frequency baseline, at least 30 selected trades, positive lower 95% payoff bound, drawdown at most 10%, and positive returns under doubled costs. The stored artifact is JSON with a SHA-256 digest and a feature version. Calibration and model artifacts are reproducible with pinned dependencies. Separate immutable forecasts and outcomes support forward validation.

This milestone has no champion, no automatic promotion or rollback, and no order execution. The API emits **NO TRADE** for all candidates. The historical and virtual results are experimental. Forward model promotion will require validated baselines, versioned statistical gates, controlled comparisons under a multiple-testing plan, regime stability, risk limits and sufficient live-observed paper outcomes.

## Virtual account

A paper position uses the first full post-emission minute's confirmed open, only if it falls within the original barriers. It also requires observed spread, positive modeled EV and at least 42% target probability. The ledger enforces one open position with starting capital, per-position risk and exposure limits configured by the operator. Settled P&L subtracts modeled costs once. Unavailable outcome data void the research position and leave realized P&L unscored. The mark displayed for open positions is gross and uses the latest sufficiently fresh closed candle.
