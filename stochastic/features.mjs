import { logReturns, mean, variance, volatility } from "./math.mjs";

export const VERSION = "sq-minute-ohlcv-v1";
export const WINDOW = 90;
export const HORIZONS = [5, 15, 30, 60];
const MINUTE = 60;

export function contiguous(bars) {
  return bars.every((bar, i) => Number.isSafeInteger(bar.time) && bar.time % 60 === 0 && bar.open > 0 &&
    bar.low > 0 && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close) &&
    [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) && (!i || bar.time === bars[i - 1].time + MINUTE));
}

export function features(bars) {
  if (bars.length !== WINDOW || !contiguous(bars)) return null;
  const returns = logReturns(bars.map((bar) => bar.close));
  const v = volatility(bars);
  const sigma = v.ewma;
  if (!(sigma > 1e-7) || !Number.isFinite(sigma)) return null;
  const baseline = Math.max(v.historical, 1e-7);
  const tail = returns.slice(-15);
  const momentum = tail.reduce((s, x) => s + x, 0) / (baseline * Math.sqrt(tail.length));
  const direction = Math.sign(momentum);
  const persistence = tail.reduce((n, x) => n + Math.sign(x) * direction, 0) / tail.length;
  const center = mean(returns);
  const deviations = returns.map((x) => (x - center) / baseline);
  const skew = mean(deviations.map((x) => x ** 3));
  const kurtosis = mean(deviations.map((x) => x ** 4));
  const volumes = bars.map((r) => Number.isFinite(r.volume) && r.volume >= 0 ? Math.log1p(r.volume) : null);
  const validVolumes = volumes.filter((x) => x !== null);
  const volSD = validVolumes.length >= 45 ? Math.sqrt(variance(validVolumes)) : 0;
  const anomaly = volSD > 0 && volumes.at(-1) !== null ? (volumes.at(-1) - mean(validVolumes)) / volSD : 0;
  const regime = sigma / baseline > 1.35 ? "High volatility" : sigma / baseline < 0.7 ? "Low volatility" :
    momentum > 1.4 ? "Up trend" : momentum < -1.4 ? "Down trend" : "Range";
  return { vector: [momentum, persistence, Math.log(sigma), sigma / baseline, skew, kurtosis, anomaly, Number(volSD > 0)],
    regime, sigma, mean: center, standardError: baseline / Math.sqrt(returns.length), volatility: v,
    lastClose: bars.at(-1).close, featuresAt: bars.at(-1).time + MINUTE };
}

const precise = (x) => Number(x.toPrecision(14));
export function barriers(reference, sigma, horizon, tick, stop = 1, target = 1.5) {
  if (![reference, sigma, horizon, tick, stop, target].every((x) => Number.isFinite(x) && x > 0)) return null;
  const band = sigma * Math.sqrt(horizon);
  const toTick = (value, up) => precise((up ? Math.ceil(value / tick) : Math.floor(value / tick)) * tick);
  const long = { stop: toTick(reference * Math.exp(-stop * band), false), target: toTick(reference * Math.exp(target * band), true) };
  const short = { stop: toTick(reference * Math.exp(stop * band), true), target: toTick(reference * Math.exp(-target * band), false) };
  return long.stop > 0 && short.target > 0 &&
    long.stop < reference && long.target > reference && short.stop > reference && short.target < reference ? { long, short } : null;
}

// Each 1m bar is evaluated chronologically. An opening crossing is known first.
export function outcome(future, reference, levels, direction) {
  let result = 2, exit = future.at(-1).close, at = future.at(-1).time + MINUTE, ambiguous = false;
  const bought = direction === 1, entry = future[0].open;
  if ((bought ? entry <= levels.stop || entry >= levels.target : entry >= levels.stop || entry <= levels.target)) {
    return { result: 2, exit: entry, at: future[0].time, rawReturn: null, ambiguous: false, executable: false };
  }
  for (const bar of future) {
    const openStop = bought ? bar.open <= levels.stop : bar.open >= levels.stop;
    const openTarget = bought ? bar.open >= levels.target : bar.open <= levels.target;
    const stop = bought ? bar.low <= levels.stop : bar.high >= levels.stop;
    const target = bought ? bar.high >= levels.target : bar.low <= levels.target;
    if (openStop || openTarget || stop || target) {
      ambiguous = !openStop && !openTarget && stop && target;
      result = openStop || (!openTarget && stop) ? 1 : 0;
      exit = openStop ? bar.open : result === 1 ? levels.stop : levels.target;
      at = bar.time + (openStop || openTarget ? 0 : MINUTE);
      break;
    }
  }
  return { result, exit, at, rawReturn: direction * (exit / entry - 1), entry, ambiguous, executable: true,
    closeReturn: future.at(-1).close / reference - 1 };
}

export function expected(p, reference, levels, direction, timeout, costs) {
  const gain = direction * (levels.target / reference - 1);
  const loss = direction * (levels.stop / reference - 1);
  return p[0] * gain + p[1] * loss + p[2] * timeout - costs;
}

export function marketFeatures(quote, previous) {
  const relative = (now, before) => now > 0 && before > 0 ? Math.log(now / before) : null;
  return { spread: quote.spread, topDepthImbalance: quote.imbalance ?? null,
    turnoverChange: relative(quote.turnover, previous?.turnover),
    oiChange: relative(quote.openInterest, previous?.openInterest),
    fundingChange: quote.funding != null && previous?.funding != null ? quote.funding - previous.funding : null };
}
