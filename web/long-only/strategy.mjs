import { emaSignal, indicatorState, STEP, WARMUP } from "../algo/strategy.mjs";

export { STEP, WARMUP };
export const LEVERAGE = 20;
export const LIMIT = 10;
export const ATR_LENGTH = 14;
export const sideName = (direction) => direction === -1 ? "Short" : "Long";
export const DEFAULTS = Object.freeze({ capital: 100000, baseMargin: 400, maxLevel: 7, maxMargin: 51200,
  drawdownLimit: 25, makerBps: 2, takerBps: 5, gstPercent: 18, slippageBps: 3, spreadBps: 8,
  fundingReserveBps: 5, liquidationBufferBps: 25, fx: null });
export const floor = (time) => Math.floor(time / STEP) * STEP;

export function configOf(raw) {
  const config = { ...DEFAULTS, ...raw };
  const bounds = [
    ["capital", 1, 1e9], ["baseMargin", 1, 1e7], ["maxMargin", config.baseMargin, 1e8], ["maxLevel", 0, 24],
    ["drawdownLimit", .1, 100], ["makerBps", 0, 200], ["takerBps", 0, 200], ["gstPercent", 0, 100],
    ["slippageBps", 0, 300], ["spreadBps", 0, 1000], ["fundingReserveBps", 0, 5000],
    ["liquidationBufferBps", 0, 400], ["fx", 1, 1000],
  ];
  for (const [key, min, max] of bounds) {
    if (key === "fx" && config.fx === null) continue;
    if (!Number.isFinite(config[key]) || config[key] < min || config[key] > max ||
        (key === "maxLevel" && !Number.isInteger(config[key]))) throw new Error(key + " must be between " + min + " and " + max + ".");
  }
  return config;
}

export function indicators() { return { ema: indicatorState(), atr: null, sum: 0, samples: 0 }; }

export function closedSignal(state, bar, now, direction = 1) {
  const previous = state.ema.previous;
  if (bar.time + STEP > now || (previous && bar.time <= previous.time)) return null;
  const closed = emaSignal(state.ema, bar, now);
  if (!previous || bar.time - previous.time !== STEP) {
    Object.assign(state, { atr: null, sum: 0, samples: 0 });
  } else {
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close));
    state.samples++;
    if (state.samples <= ATR_LENGTH) {
      state.sum += tr;
      if (state.samples === ATR_LENGTH) state.atr = state.sum / ATR_LENGTH;
    } else state.atr = (state.atr * (ATR_LENGTH - 1) + tr) / ATR_LENGTH;
  }
  return { time: bar.time + STEP, atr: state.atr, emas: closed.emas, crossover: closed.direction,
    qualified: closed.direction === direction && closed.permit && state.atr > 0, price: bar.close };
}
