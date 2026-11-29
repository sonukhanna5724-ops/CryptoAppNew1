import { STEP, WARMUP, emaSignal, indicatorState } from "./strategy.mjs";
import { applyFunding, bracket, closePosition, executeSignals, portfolio, sample } from "./portfolio.mjs";
import { fundingHistory, history, minuteHistory } from "./data.mjs";

export function timedExit(p, bar, minutes) {
  const coarse = bracket(p, bar);
  if (!coarse) return null;
  if (minutes?.length === 3 && minutes.every((m, i) => m.time === bar.time + 60 * i)) {
    for (const minute of minutes) {
      const finer = bracket(p, minute);
      if (finer) return { ...finer, time: minute.time + (finer.atOpen ? 0 : 59) };
    }
  }
  return { ...coarse, time: bar.time + (coarse.atOpen ? 0 : STEP - 1) };
}

export async function replay({ config, specs, from, to, fx, id, signal, progress,
    load = history, loadFunding = fundingHistory, loadMinutes = minuteHistory }) {
  const book = portfolio(config, "backtest", id);
  const feeds = [];
  for (const spec of specs) {
    signal?.throwIfAborted();
    const candles = await load(spec, Math.max(Math.ceil(spec.launch / STEP) * STEP, from - WARMUP * STEP), to, signal);
    if (candles.some((bar) => bar.time >= from)) {
      let funding = new Map();
      try { funding = await loadFunding(spec, from, to, signal); }
      catch { signal?.throwIfAborted(); }
      feeds.push({ spec, byTime: new Map(candles.map((bar) => [bar.time, bar])), state: indicatorState(), funding });
    }
    progress?.(`Loaded ${spec.symbol} · ${candles.length.toLocaleString()} closed candles`);
  }
  if (!feeds.length) throw new Error("Delta returned no candles for the selected markets and dates.");
  const gaps = Object.fromEntries(specs.map((s) => [s.symbol, 0]));
  const unfunded = {};
  sample(book, from - 1);
  for (let time = from - WARMUP * STEP; time < to; time += STEP) {
    if ((time - from) % (STEP * 128) === 0) {
      signal?.throwIfAborted();
      progress?.(`Replaying ${Math.max(0, Math.floor(100 * (time - from) / (to - from)))}%`);
      await new Promise((done) => setTimeout(done, 0));
    }
    const signals = [];
    for (const f of feeds) {
      const prev = f.byTime.get(time - STEP), bar = f.byTime.get(time);
      const isTrading = time >= from;
      const p = book.positions[f.spec.symbol];
      if (isTrading && time >= f.spec.launch && !bar) gaps[f.spec.symbol]++;
      if (p && time % f.spec.fundingStep === 0) {
        const rate = f.funding.get(time);
        if (Number.isFinite(rate) && prev) applyFunding(book, f.spec.symbol, time, rate, prev.close);
        else unfunded[f.spec.symbol] = (unfunded[f.spec.symbol] ?? 0) + 1;
      }
      const result = prev && emaSignal(f.state, prev, time);
      if (!isTrading || !bar) continue;
      book.marks[f.spec.symbol] = { price: bar.open, time };
      if (p) {
        const hit = bracket(p, { open: bar.open, high: bar.open, low: bar.open });
        if (hit) closePosition(book, p.symbol, hit.price, time, hit.reason);
      }
      if (result?.direction) signals.push({ signal: result, spec: f.spec, price: bar.open, time });
    }
    executeSignals(book, signals, fx.value);
    const exits = [];
    const closingMarks = [];
    for (const f of feeds) {
      const { spec } = f;
      const bar = f.byTime.get(time);
      if (!bar || time < from) continue;
      closingMarks.push([spec.symbol, bar.close]);
      const p = book.positions[spec.symbol];
      if (p) {
        let minutes;
        if (bracket(p, bar)?.ambiguous) {
          try { minutes = await loadMinutes(spec, time, time + STEP, signal); }
          catch { signal?.throwIfAborted(); }
        }
        const hit = timedExit(p, bar, minutes);
        if (hit) exits.push({ ...hit, symbol: spec.symbol });
      }
    }
    exits.sort((a, b) => a.time - b.time);
    for (const hit of exits) closePosition(book, hit.symbol, hit.price, hit.time, hit.reason, hit);
    for (const [symbol, price] of closingMarks) book.marks[symbol] = { price, time: time + STEP - 1 };
    if (closingMarks.length) sample(book, time + STEP - 1);
  }
  return { ...book, fx, from, to, gaps, unfunded, usable: feeds.map((f) => f.spec.symbol) };
}
