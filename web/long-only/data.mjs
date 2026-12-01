import { getPublicBook, getTickers, number } from "../market-data.mjs";
import { fundingHistory, history } from "../algo/data.mjs";
import { LEVERAGE, STEP } from "./strategy.mjs";

export const futures = (products, now) => [...products.values()]
  .filter((p) => ["perpetual_futures", "futures"].includes(p.type) && (!Number.isFinite(p.expires) || p.expires > now))
  .map((p) => {
    const c = p.contract, tick = Number(p.tick), perpetual = p.type === "perpetual_futures";
    const spec = { ...c, symbol: p.symbol, coin: p.asset, tick, launch: p.launch,
      expires: p.expires, perpetual, marginRate: c.margin,
      quantityStep: c.quantityStep ?? 1, minimumQuantity: c.minimumQuantity ?? 1, minNotional: c.minNotional ?? 0 };
    let disabled = "";
    if (c.status !== "operational" || c.reduceOnly) disabled = "Contract trading unavailable";
    else if (!p.asset || c.notional !== "vanilla" || c.unit !== p.asset || c.quote !== c.settle ||
        !["USD", "INR"].includes(c.settle)) disabled = "Unsupported contract or settlement currency";
    else if (![tick, c.multiplier, c.margin, c.maintenance, c.maxQuantity, c.maxNotional,
      spec.quantityStep, spec.minimumQuantity].every((n) => Number.isFinite(n) && n > 0) ||
        c.maintenance >= c.margin || !(Number.isFinite(spec.minNotional) && spec.minNotional >= 0) ||
        (perpetual && !(Number.isInteger(c.fundingStep) && c.fundingStep >= 3600 && c.fundingStep % 3600 === 0))) {
      disabled = "Missing verified margin, funding or lot metadata";
    } else if (c.margin > 1 / LEVERAGE + 1e-12) disabled = "20× leverage unavailable";
    return { ...spec, disabled };
  }).sort((a, b) => a.symbol.localeCompare(b.symbol));

export function liveQuote(raw) {
  const ask = number(raw.q?.[0]), bid = number(raw.q?.[2]);
  const mark = number(raw.m), time = number(raw.ts) / 1e6, close = number(raw.ohlc?.[3]);
  if (!(bid > 0 && ask >= bid && Number.isFinite(time))) return null;
  return { bid, ask, mark, time, price: close > 0 ? close : (bid + ask) / 2 };
}

export async function fundingEstimate(symbol, signal) {
  const ticker = await getTickers(symbol, signal);
  return number(ticker?.funding_rate) / 100;
}

export async function orderDepth(symbol, signal) {
  const book = await getPublicBook(symbol, signal);
  const levels = (side) => (side ?? []).map((r) => ({ price: number(r.price ?? r.limit_price), quantity: number(r.size) }))
    .filter((r) => r.price > 0 && r.quantity > 0);
  const asks = levels(book?.sell).sort((a, b) => a.price - b.price);
  const bids = levels(book?.buy).sort((a, b) => b.price - a.price);
  if (!asks.length || !bids.length || asks[0].price < bids[0].price) throw new Error("Two-sided order book unavailable");
  return { asks, bids };
}

export function depthFill(levels, quantity) {
  let left = quantity, value = 0;
  for (const level of levels) {
    const take = Math.min(left, level.quantity);
    value += take * level.price;
    left -= take;
    if (left < 1e-9) return value / quantity;
  }
  return null;
}

const historyRequests = new Map();

export async function confirmedHistory(spec, from, to, signal) {
  signal?.throwIfAborted();
  const start = Number.isFinite(spec.launch) ? Math.max(from, Math.ceil(spec.launch / STEP) * STEP) : from;
  const key = [spec.symbol, start, to].join(":");
  let request = historyRequests.get(key);
  if (!request) {
    request = { controller: new AbortController(), consumers: 0 };
    historyRequests.set(key, request);
    request.result = history(spec, start, to, request.controller.signal).finally(() => {
      if (historyRequests.get(key) === request) historyRequests.delete(key);
    });
  }
  request.consumers++;
  let abort;
  try {
    if (!signal) return await request.result;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([request.result, cancelled]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
    if (--request.consumers === 0 && historyRequests.get(key) === request) {
      historyRequests.delete(key);
      request.controller.abort();
    }
  }
}

export async function ratesFor(spec, from, to, signal) {
  if (!spec.perpetual) return new Map();
  // The exchange's funding history may be empty on a short request.
  const rates = await fundingHistory(spec, Math.max(3600, from - 3 * 86400), to, signal);
  return new Map([...rates].filter(([time, rate]) => time >= from && time <= to && time % spec.fundingStep === 0 &&
    Number.isFinite(rate)));
}
