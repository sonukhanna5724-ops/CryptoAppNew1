import { FRAMES, getCandles, getDerivativeTickers, getProducts } from "../market-data.mjs";
import { compatible, ticker } from "../stochastic/core/exchange.mjs";
import { loadModel, paths } from "./browser-model.mjs";
import { openJournal } from "./browser-journal.mjs";
import { contiguous, summarize, validated } from "./browser-research.mjs";

const frames = ["5m", "1m", "3m", "15m", "30m", "1h", "4h", "6h"];
const horizons = [3, 1, 6];
const lookback = 96, samples = 8;
const fallback = { "3m": "1m", "5m": "1m", "15m": "5m", "30m": "15m", "1h": "30m", "4h": "1h", "6h": "1h" };
const clock = () => Math.floor(Date.now() / 1000);
const boundary = (frame, now) => Math.floor((now - 8) / FRAMES[frame].seconds) * FRAMES[frame].seconds;
const key = (symbol, frame, horizon) => [symbol, frame, horizon].join(":");
let model, catalog = new Map(), quotes = new Map();
let previousCatalog = 0, previousQuotes = 0;
let status = "idle", error = null, detail = null, timer, task, controller, load, lock, journal, progress = null;
let profile = { frame: frames[0], horizon: horizons[0] };
const latest = new Map(), attempts = new Map(), states = new Map();

const missingResolution = (error) => /bad_schema|invalid_resolution|unsupported_resolution/.test(error.message);

async function candles(symbol, frame, start, end, signal) {
  const step = FRAMES[frame].seconds;
  try {
    return validated(await getCandles(symbol, FRAMES[frame], start, end - 1, signal), start, end, step);
  } catch (cause) {
    const lower = fallback[frame];
    if (!lower || !missingResolution(cause)) throw cause;
    const rows = await candles(symbol, lower, start, end, signal);
    const source = FRAMES[lower].seconds, size = step / source;
    const result = [];
    for (let index = 0; index < rows.length;) {
      const from = Math.floor(rows[index].time / step) * step;
      let next = index + 1;
      while (next < rows.length && rows[next].time < from + step) next++;
      const bars = rows.slice(index, next);
      if (bars.length === size && contiguous(bars, from, from + step, source)) result.push({
        time: from, open: bars[0].open, close: bars.at(-1).close,
        low: Math.min(...bars.map((r) => r.low)), high: Math.max(...bars.map((r) => r.high)),
        volume: bars.reduce((sum, r) => sum + r.volume, 0),
      });
      index = next;
    }
    return result;
  }
}

async function resolve(symbol, frame, horizon, anchor, signal) {
  const pending = (await journal.recent(key(symbol, frame, horizon), 10))
    .filter(({ prediction, outcome }) => !outcome && prediction.ends <= anchor).slice(-2);
  for (const row of pending) {
    const { prediction } = row;
    const step = FRAMES[frame].seconds;
    const bars = await candles(symbol, frame, prediction.anchor, prediction.ends, signal);
    signal.throwIfAborted();
    if (contiguous(bars, prediction.anchor, prediction.ends, step)) {
      const actualPrice = bars.at(-1).close;
      await journal.write({ ...row, outcome: { status: "resolved", time: prediction.ends,
        actualPrice, actualReturn: actualPrice / prediction.reference - 1, paperNetReturn: null } }, false);
    } else if (anchor - prediction.ends > 3 * 86400) {
      await journal.write({ ...row, outcome: { status: "Missing closed Delta candles" } }, false);
    }
  }
}

function costs(market, quote, entry, ends) {
  if (!compatible(market, entry) || quote.spread == null) return null;
  const count = Math.floor(ends / market.contract.fundingStep) - Math.floor(entry / market.contract.fundingStep);
  if (count && quote.funding == null) return null;
  return { execution: 2 * market.contract.fee + Math.max(quote.spread, .0008) + .0006,
    funding: count * (quote.funding ?? 0) };
}

async function predict(symbol, frame, horizon, anchor, signal) {
  const step = FRAMES[frame].seconds, storageKey = key(symbol, frame, horizon);
  const id = storageKey + ":" + anchor;
  const prior = await journal.get(id);
  if (prior) { latest.set(storageKey, prior.prediction); return "ready"; }
  const quote = quotes.get(symbol);
  if (!quote?.trade || clock() - quote.exchangeTime > 90) return "Stale or unavailable Delta quote";
  const old = latest.get(storageKey) ?? (await journal.recent(storageKey, 1))[0]?.prediction;
  const from = anchor - lookback * step;
  const cached = old?.historical.filter((row) => row.time >= from && row.time < anchor) ?? [];
  const requested = cached[0]?.time === from ? cached.at(-1).time + step : from;
  let history = validated([...cached, ...await candles(symbol, frame, requested, anchor, signal)], from, anchor, step);
  if (!contiguous(history, from, anchor, step) && requested > from) {
    history = await candles(symbol, frame, from, anchor, signal);
  }
  signal.throwIfAborted();
  if (!contiguous(history, from, anchor, step)) return "Need " + lookback + " consecutive closed Delta candles";
  const estimates = await paths(model, symbol, history, step, horizon + 1, samples, signal);
  const summary = summarize(estimates, history.at(-1).close, anchor, step);
  signal.throwIfAborted();
  const generated = clock(), entry = anchor + step, ends = anchor + (horizon + 1) * step;
  const cost = costs(catalog.get(symbol), quote, entry, ends);
  const turnover = Math.max(0, quote.turnover ?? 0);
  const edge = cost ? Math.max(0, Math.abs(summary.tradeReturn - cost.funding) - cost.execution) : null;
  const riskScore = edge === null ? null : edge / Math.max(summary.volatility, .0001) * turnover / (turnover + 1000000);
  const prediction = { ...summary, symbol, frame, horizon, key: storageKey, id, anchor, entry, ends, generated, riskScore,
    cost, version: model.version, historical: history, samples, signal: "NO TRADE", calibrated: null,
    reason: generated < entry ? "Research only · browser probabilities uncalibrated" : "Forecast completed after its live window" };
  await journal.write({ prediction, outcome: null }, true);
  latest.set(storageKey, prediction);
  return "ready";
}

async function cycle(signal) {
  const now = clock();
  if (now - previousCatalog >= 1800) {
    const products = await getProducts(signal);
    const active = [...products].filter(([, m]) => m.type === "perpetual_futures");
    if (!active.length) throw new Error("Delta returned no live perpetual markets.");
    catalog = new Map(active);
    previousCatalog = now;
  }
  if (now - previousQuotes >= 18) {
    const all = await getDerivativeTickers(signal);
    quotes = new Map(all.filter((row) => catalog.has(row.symbol)).map((row) => [row.symbol, ticker(row, now)]));
    previousQuotes = now;
  }
  signal.throwIfAborted();
  const { frame, horizon } = profile, anchor = boundary(frame, now);
  const candidates = [...catalog.keys()].filter((symbol) => {
    const quote = quotes.get(symbol), last = attempts.get(key(symbol, frame, horizon));
    return quote?.trade > 0 && now - quote.exchangeTime <= 90 &&
      (!last || last.anchor < anchor || (states.get(key(symbol, frame, horizon)) !== "ready" && now - last.time > 45));
  });
  candidates.sort((a, b) => Number(b === detail) - Number(a === detail) ||
    (attempts.get(key(a, frame, horizon))?.time ?? 0) - (attempts.get(key(b, frame, horizon))?.time ?? 0) ||
    (quotes.get(b).turnover ?? 0) - (quotes.get(a).turnover ?? 0) || a.localeCompare(b));
  status = "ready";
  error = null;
  if (candidates.length) {
    const symbol = candidates[0], k = key(symbol, frame, horizon);
    attempts.set(k, { anchor, time: now });
    states.set(k, "Running Kronos inference");
    let result;
    try {
      await resolve(symbol, frame, horizon, anchor, signal);
      result = await predict(symbol, frame, horizon, anchor, signal);
    } catch (cause) {
      signal.throwIfAborted();
      result = cause.message?.includes("rate limit") ? "Waiting for Delta API cooldown" : "Inference or history unavailable";
      error = cause.message;
    }
    states.set(k, result);
  }
}

function schedule(signal, delay) {
  timer = setTimeout(() => {
    task = cycle(signal).catch((cause) => {
      if (!signal.aborted) { status = "data-error"; error = cause.message; }
    }).finally(() => { if (!signal.aborted) schedule(signal, 1300); });
  }, delay);
}

async function start() {
  if (controller) return;
  if (!navigator.locks) throw new Error("Use a current browser with Web Locks and WebAssembly SIMD.");
  controller = new AbortController();
  const current = controller;
  lock = navigator.locks.request("cryptoapp-kronos-browser", { ifAvailable: true }, async (grant) => {
    if (!grant) { status = "busy"; return; }
    const signal = current.signal;
    try {
      journal ??= await openJournal();
      status = "loading";
      load = model ? Promise.resolve(model) : loadModel((done, total) => { progress = { done, total }; }, signal);
      model = await load;
      signal.throwIfAborted();
      status = "ready";
      error = null;
      schedule(signal, 0);
      await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
      await task;
    } catch (cause) {
      if (!signal.aborted) { status = "model-unavailable"; error = cause.message; }
    } finally {
      clearTimeout(timer);
      if (controller === current) controller = null;
    }
  }).finally(() => { if (controller === current) controller = null; });
}

async function pause() {
  controller?.abort();
  clearTimeout(timer);
  await lock;
  status = "paused";
}

function markets(frame, horizon) {
  const now = clock(), anchor = boundary(frame, now);
  return { state: status, error, progress, runtime: "browser", frame, horizon, frames, horizons, now,
    markets: [...catalog.keys()].map((symbol) => {
      const quote = quotes.get(symbol), k = key(symbol, frame, horizon), estimate = latest.get(k);
      const live = quote && now - quote.exchangeTime <= 90;
      const current = status === "ready" && live && estimate?.anchor === anchor && now < estimate.entry && estimate.generated < estimate.entry;
      return { symbol, frame, price: live ? quote.trade : null, turnover: live ? quote.turnover : null,
        expectedReturn: current ? estimate.expectedReturn : null, forecastPrice: current ? estimate.forecastPrice : null,
        calibrated: null, upSample: current ? estimate.upSample : null, downSample: current ? estimate.downSample : null,
        riskScore: current && live ? estimate.riskScore : null, signal: "NO TRADE",
        status: !live ? "Stale or unavailable Delta quote" : current && status === "ready" ? estimate.reason :
          estimate && !current ? "No current forecast · waiting for next scan" : states.get(k) ?? "Waiting for scanner rotation" };
    }),
  };
}

async function call({ method, params }) {
  if (method === "start") { await start(); return {}; }
  if (method === "pause") { await pause(); return {}; }
  const frame = params.frame ?? frames[0], horizon = Number(params.horizon ?? horizons[0]);
  if (!frames.includes(frame) || !horizons.includes(horizon)) throw new Error("Unsupported scanner profile.");
  if (method === "markets") {
    profile = { frame, horizon };
    return markets(frame, horizon);
  }
  if (method !== "detail" || !/^[A-Z0-9_.-]{1,64}$/.test(params.symbol ?? "")) throw new Error("Invalid scanner request.");
  detail = params.symbol;
  const records = journal ? await journal.recent(key(detail, frame, horizon)) : [];
  return { symbol: params.symbol, forecast: records[0]?.prediction ?? null,
    evaluation: null, journal: records.map(({ prediction, outcome }) => {
      const { historical, forecast, ...summary } = prediction;
      return { prediction: summary, outcome };
    }),
  };
}

self.addEventListener("message", async ({ data }) => {
  try { self.postMessage({ id: data.id, value: await call(data) }); }
  catch (error) { self.postMessage({ id: data.id, error: error.message }); }
});
