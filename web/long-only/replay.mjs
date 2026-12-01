import { confirmedHistory, ratesFor } from "./data.mjs";
import { cachedBars } from "./store.mjs";
import { STEP, WARMUP, floor, indicators, closedSignal } from "./strategy.mjs";
import { createBook, enter, exit, onPrice, trail, sample, applyFunding, stopHit, adversePrice } from "./portfolio.mjs";

export const DAY = 86400;
const compare = (a, b) => a.symbol.localeCompare(b.symbol);

export function engine(book, specs, fx) {
  const states = new Map(specs.map((spec) => [spec.symbol, { spec, input: indicators(), pending: null, previous: null }]));
  return { book, states, fx };
}

export function warm(state, bars, now) {
  for (const bar of bars) {
    closedSignal(state.input, bar, now);
    state.previous = bar;
  }
}

export function batch(replay, rows, at, ratesByMarket = new Map()) {
  const { book, states, fx } = replay;
  const ordered = [...rows].sort(compare);
  for (const { symbol, bar } of ordered) {
    const state = states.get(symbol), p = book.positions[symbol];
    if (!p) continue;
    if (state.previous && bar.time !== state.previous.time + STEP) {
      book.events.push({ time: at, type: "Open position crossed a historical price gap", symbol });
      book.priceGaps = (book.priceGaps ?? 0) + 1;
    }
    if (p.spec.perpetual && at % p.spec.fundingStep === 0 && at > p.entryTime) {
      const rate = ratesByMarket.get(symbol)?.get(at);
      const proxy = state.previous?.time === at - STEP ? state.previous.close : null;
      if (!applyFunding(book, symbol, at, rate, proxy, at) && !p.incompleteFunding) {
        p.incompleteFunding = true;
        book.fundingGaps++;
      }
    }
    if (stopHit(p, bar.open)) exit(book, symbol, bar.open, at, "ATR trailing stop", { reconstructed: true });
  }
  for (const { symbol, bar } of ordered) {
    const state = states.get(symbol);
    if (!state.pending) continue;
    const signal = state.pending;
    state.pending = null;
    if (signal.time !== at || book.priceGaps) continue;
    const result = enter(book, state.spec, signal, at, { reference: bar.open }, state.spec.settle === "INR" ? 1 : fx);
    if (result.reason) book.rejections[result.reason] = (book.rejections[result.reason] ?? 0) + 1;
  }
  for (const { symbol, bar } of ordered) {
    const p = book.positions[symbol];
    if (p && stopHit(p, adversePrice(p, bar))) exit(book, symbol, p.stop, at + STEP - 1, "ATR trailing stop", { reconstructed: true });
  }
  for (const { symbol, bar } of ordered) {
    const state = states.get(symbol);
    onPrice(book, symbol, bar.close, at + STEP);
    trail(book, symbol, bar, at + STEP);
    const direction = book.direction ?? 1;
    const result = closedSignal(state.input, bar, at + STEP, direction);
    state.pending = result?.qualified ? { ...result, direction } : null;
    state.previous = bar;
  }
  sample(book, at + STEP);
}

async function parallel(items, fn, signal) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, 5) }, async () => {
    while (index < items.length) {
      signal?.throwIfAborted();
      await fn(items[index++]);
    }
  }));
}

export async function replay({ config, specs, from, to, fx, id, direction = 1, progress, signal, load = confirmedHistory,
  cache = cachedBars, funding = ratesFor }) {
  from = floor(from); to = floor(to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error("Choose a date range with closed Delta candles.");
  const usable = specs.filter((p) => !p.disabled);
  if (!usable.length) throw new Error("No instruments meet the contract requirements.");
  const book = createBook(config, "Backtest", id, direction);
  Object.assign(book, { rejections: {}, start: from, end: to, fx, checkedMarkets: usable.length, priceGaps: 0, missingBars: 0 });
  const session = engine(book, usable, fx.value), rates = new Map();
  sample(book, from);
  let seeded = 0;
  await parallel(usable, async (spec) => {
    const rows = await cache(spec, from - WARMUP * STEP, from, signal, load);
    warm(session.states.get(spec.symbol), rows, from);
    progress?.({ message: "Warming indicators", done: ++seeded, total: usable.length });
  }, signal);
  for (let start = from; start < to; start += DAY) {
    const end = Math.min(start + DAY, to), buckets = new Map();
    let loaded = 0;
    await parallel(usable, async (spec) => {
      const rows = await cache(spec, start, end, signal, load);
      const expected = Math.max(0, (end - Math.max(start, Number.isFinite(spec.launch) ? Math.ceil(spec.launch / STEP) * STEP : start)) / STEP);
      book.missingBars += Math.max(0, expected - rows.length);
      for (const bar of rows) {
        const items = buckets.get(bar.time) ?? [];
        items.push({ symbol: spec.symbol, bar });
        buckets.set(bar.time, items);
      }
      progress?.({ message: "Loading closed candles", done: (start - from) / DAY * usable.length + ++loaded,
        total: Math.ceil((to - from) / DAY) * usable.length });
    }, signal);
    for (const [at, rows] of [...buckets].sort((a, b) => a[0] - b[0])) {
      signal?.throwIfAborted();
      for (const p of Object.values(book.positions)) {
        if (p.spec.perpetual && at % p.spec.fundingStep === 0 && !rates.has(p.symbol)) {
          const known = await funding(p.spec, from, to, signal).catch((error) => {
            signal?.throwIfAborted();
            if (!/not found|invalid_contract/i.test(error.message)) throw error;
            return new Map();
          });
          rates.set(p.symbol, known);
        }
      }
      batch(session, rows, at, rates);
    }
  }
  return book;
}
