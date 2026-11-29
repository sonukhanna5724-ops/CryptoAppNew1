export const STRATEGY = "EMA 7-12-30 Crossover";
export const STRATEGY_ID = "ema-7-12-30";
export const COINS = ["BTC", "ETH", "SOL", "RARE", "EVAA"];
export const STEP = 180;
export const WARMUP = 120;
export const DEFAULTS = Object.freeze({
  coins: COINS, capital: 1_000_000, allocation: 500_000, riskPct: 1, maxPositions: 2,
  reward: 3, feeBps: null, slippageBps: 3, maxLeverage: 2, mode: "constrained",
  maxLevel: 6, maxAllocation: 16_000_000, losingCross: "break", fx: null,
});

export function validate(config) {
  const numeric = [
    ["capital", 1, 1e10], ["allocation", 1, 1e10], ["riskPct", 0.01, 100], ["maxPositions", 1, 2, true],
    ["reward", 0.01, 25], ["feeBps", 0, 300], ["slippageBps", 0, 300], ["maxLeverage", 1, 10],
    ["maxLevel", 1, 6, true], ["maxAllocation", config.allocation, 1e10], ["fx", 1, 1000],
  ];
  for (const [key, min, max, integer] of numeric) {
    const v = config[key];
    if (["feeBps", "fx"].includes(key) && v === null) continue;
    if (!Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      throw new Error(`${key} must be within ${min}–${max}`);
    }
  }
  if (!Array.isArray(config.coins) || !config.coins.length || config.coins.some((coin) => !COINS.includes(coin))) {
    throw new Error("Select at least one supported coin.");
  }
  if (!["constrained", "hypothetical"].includes(config.mode) || !["break", "keep"].includes(config.losingCross)) {
    throw new Error("Choose a funding mode and losing-crossover policy.");
  }
  return { ...config, coins: COINS.filter((coin) => config.coins.includes(coin)) };
}

function seed() {
  return { count: 0, values: [0, 0, 0], previous: null };
}

const periods = [7, 12, 30];

export function emaSignal(state, candle, asOf = Infinity) {
  if (candle.time + STEP > asOf || candle.time <= (state.previous?.time ?? -Infinity)) return null;
  if (state.previous && candle.time !== state.previous.time + STEP) Object.assign(state, seed());
  const prior = state.previous;
  const last = state.values.slice();
  const count = ++state.count;
  periods.forEach((period, i) => {
    const acc = last[i] + candle.close;
    state.values[i] = count < period ? acc : count === period ? acc / period : last[i] + 2 / (1 + period) * (candle.close - last[i]);
  });
  state.previous = candle;
  if (count < 30) return { gap: !prior, emas: null, direction: 0 };
  const [fast, slow, trend] = state.values;
  const direction = count === 30 ? 0 : last[0] <= last[1] && fast > slow ? 1 : last[0] >= last[1] && fast < slow ? -1 : 0;
  return { emas: { fast, slow, trend }, direction, permit: direction * (candle.close - trend) > 0,
    stop: direction === 1 ? prior?.low : prior?.high, time: candle.time + STEP, candle };
}

export function indicatorState() { return seed(); }

export function emaOverlay(candles) {
  const state = seed();
  const rows = [];
  for (const candle of candles) {
    const result = emaSignal(state, candle);
    if (result?.emas) rows.push({ time: candle.time, ...result.emas });
  }
  return rows;
}
