import { FRAMES, getCandles, getExchangeSettings } from "../market-data.mjs";
import { COINS, STEP } from "./strategy.mjs";

export function discover(products) {
  // Match by public product metadata first, then by the native USD-linear settlement legs.
  return COINS.map((coin) => {
    const market = [...products.values()].filter((p) => p.asset === coin && p.type === "perpetual_futures" &&
      p.contract?.unit === coin && p.contract.quote === "USD" && p.contract.settle === "USD" && p.contract.notional === "vanilla")
      .sort((a, b) => a.symbol.localeCompare(b.symbol))[0];
    const c = market?.contract;
    const tick = Number(market?.tick);
    if (!c || ![c.multiplier, c.margin, c.maxQuantity, c.maxNotional, c.fundingStep, tick].every((n) => Number.isFinite(n) && n > 0) ||
        !Number.isInteger(c.maxQuantity) || !(c.fee >= 0 && c.fee < 1) || c.reduceOnly ||
        !Number.isFinite(market.launch)) return { coin, available: false };
    return { ...c, tick, increment: 1, coin, symbol: market.symbol, launch: market.launch, available: true };
  });
}

export async function exchangeFx(config, signal) {
  const settings = await getExchangeSettings(signal).catch((error) => {
    signal?.throwIfAborted();
    if (config.fx === null) throw error;
    return null;
  });
  const observedAt = Number(settings?.server_time) / 1e6;
  if (config.fx !== null) return { value: config.fx, source: "User-supplied INR per USD", observedAt };
  const value = Number(settings?.fiat_to_usd?.asset_to_fiat_value);
  if (!(value > 0)) throw new Error("Delta did not return the INR settlement conversion. Enter an INR per USD rate in settings.");
  return { value, source: "Delta India settlement conversion at session start", observedAt };
}

export function checkedBars(rows, step, through) {
  const bars = new Map();
  for (const bar of rows) {
    if (!Number.isInteger(bar.time) || bar.time % step !== 0 || bar.time + step > through ||
        ![bar.open, bar.high, bar.low, bar.close].every((p) => Number.isFinite(p) && p > 0) ||
        bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) continue;
    bars.set(bar.time, bar);
  }
  return [...bars.values()].sort((a, b) => a.time - b.time);
}

export function aggregate3m(rows, through) {
  const buckets = new Map();
  for (const row of checkedBars(rows, 60, through)) {
    const time = Math.floor(row.time / STEP) * STEP;
    const group = buckets.get(time) ?? [];
    group.push(row);
    buckets.set(time, group);
  }
  return [...buckets.entries()].filter(([time, rows]) => rows.length === 3 && time + STEP <= through)
    .map(([time, [a, b, c]]) => ({ time, open: a.open, high: Math.max(a.high, b.high, c.high),
      low: Math.min(a.low, b.low, c.low), close: c.close,
      volume: [a, b, c].some((r) => r.volume === null) ? null : a.volume + b.volume + c.volume }));
}

export async function history(spec, from, through, signal) {
  if (through <= from) return [];
  try {
    return checkedBars(await getCandles(spec.symbol, FRAMES["3m"], from, through - 1, signal), STEP, through);
  } catch (error) {
    if (!/bad_schema/.test(error.message)) throw error;
    return aggregate3m(await getCandles(spec.symbol, FRAMES["1m"], from, through - 1, signal), through);
  }
}

export async function minuteHistory(spec, from, through, signal) {
  if (through <= from) return [];
  return checkedBars(await getCandles(spec.symbol, FRAMES["1m"], from, through - 1, signal), 60, through);
}

export async function fundingHistory(spec, from, to, signal) {
  const rows = await getCandles("FUNDING:" + spec.symbol, FRAMES["1h"], Math.max(0, from - 3600), to, signal);
  return new Map(rows.map((r) => [r.time + 3600, r.close / 100]));
}
