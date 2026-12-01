import assert from "node:assert/strict";
import test from "node:test";
import { closedSignal, indicators, STEP } from "../web/long-only/strategy.mjs";
import { confirmedHistory } from "../web/long-only/data.mjs";
import { createBook, enter, exit, trail, onPrice, plan, margin, totals, charges, applyFunding,
  reconcileTradeFunding } from "../web/long-only/portfolio.mjs";
import { batch, engine, replay } from "../web/long-only/replay.mjs";
import { atrSymbols, atrPositions, publishMessage, watchAtr, wire } from "../web/algo/wire.mjs";

const t = 1800000;
const settings = { slippageBps: 0, spreadBps: 0, takerBps: 0, drawdownLimit: 90 };
const make = (extra = {}, direction = -1) => createBook({ ...settings, ...extra }, "Paper", "fixture", direction);
const spec = (symbol = "BTCUSD", extra = {}) => ({ symbol, tick: .01, multiplier: 1, quantityStep: 1,
  minimumQuantity: 1, minNotional: 0, maxQuantity: 10000, maxNotional: 1000000, maintenance: .005,
  marginRate: .01, settle: "INR", perpetual: false, ...extra });
const signal = (at, atr = 1, direction = -1) => ({ time: at, direction, qualified: true, atr });
const bar = (time, close, range = 1) => ({ time, open: close, high: close + range, low: close - range, close, volume: 1 });
const sell = (book, symbol, at, atr, extra = {}) =>
  enter(book, spec(symbol, extra), signal(at, atr), at, { reference: 100 }, 1);

test("closed EMA 7 crosses under EMA 12 below EMA 30 with Wilder ATR", () => {
  const state = indicators();
  for (let i = 0; i < 120; i++) closedSignal(state, bar(t + i * STEP, 100), Infinity, -1);
  const c = bar(t + 120 * STEP, 98, 2);
  assert.equal(closedSignal(state, c, c.time + STEP - 1, -1), null);
  const result = closedSignal(state, c, c.time + STEP, -1);
  assert.equal(result.qualified, true);
  assert.equal(result.crossover, -1);
  assert.ok(result.price < result.emas.trend);
  assert.equal(result.atr, (13 * 2 + 4) / 14);
  assert.equal(closedSignal(state, c, Infinity, -1), null);
  assert.equal(closedSignal(state, bar(c.time + STEP, 97), Infinity, -1).qualified, false);
});

test("short rejects a bearish crossover above EMA 30 and does not reuse it later", () => {
  const state = indicators();
  const values = [...Array(120).fill(100), ...Array(18).fill(120), ...Array(40).fill(116)];
  const signals = values.map((close, i) => closedSignal(state, bar(t + i * STEP, close), Infinity, -1));
  const cross = signals.find((r) => r.crossover === -1);
  assert.ok(cross.price > cross.emas.trend);
  assert.equal(cross.qualified, false);
  assert.equal(signals.at(-1).qualified, false);
});

test("only fresh short entries are admitted and insufficient capital, drawdown or leverage is rejected", () => {
  const b = make();
  assert.match(enter(b, spec(), signal(t, 1, 1), t, { reference: 100 }, 1).reason, /qualified short/);
  assert.match(enter(b, spec(), signal(t), t + STEP, { reference: 100 }, 1).reason, /expired/);
  assert.match(sell(b, "BTCUSD", t).reason, /already consumed/);
  assert.match(sell(make({ capital: 399 }), "LOW", t).reason, /Insufficient/);
  assert.match(sell(make(), "RISK", t, 1, { maintenance: .04 }).reason, /liquidation/);
  assert.match(sell(make(), "LEV", t, 1, { disabled: "20× leverage unavailable" }).reason, /20×/);
  b.maxDrawdown = .91;
  assert.match(sell(b, "CAP", t).reason, /drawdown limit/);
});

test("the fixed 2 ATR short trail never moves up and a matching ask closes intrabar exactly once", () => {
  const b = make(), p = sell(b, "BTCUSD", t, 2).position;
  assert.equal(p.initialStop, 104);
  assert.equal(p.margin, 400);
  assert.equal(p.notional, 8000);
  assert.equal(p.leverage, 20);
  assert.ok(p.liquidation > p.initialStop);
  assert.equal(trail(b, p.symbol, bar(t, 96), t + STEP - 1), false);
  for (const [i, close] of [96, 92, 88].entries()) assert.equal(trail(b, p.symbol, bar(t + i * STEP, close), Infinity), true);
  assert.equal(trail(b, p.symbol, bar(t + 3 * STEP, 90), Infinity), false);
  assert.deepEqual(p.trailing.map(({ stop }) => stop), [104, 100, 96, 92]);
  assert.equal(p.atr, 2);
  assert.equal(onPrice(b, p.symbol, 91.99, t + STEP * 4 + 1), null);
  const closed = onPrice(b, p.symbol, 92, t + STEP * 4 + 2, { isQuote: true });
  assert.equal(closed.exit, 92);
  assert.equal(closed.gross, 640);
  assert.equal(closed.reason, "ATR trailing stop");
  assert.equal(onPrice(b, p.symbol, 93, t + STEP * 4 + 3), null);
});

test("bullish data leaves an existing short open until the stop, even when EMA30 is breached", () => {
  const b = make(), market = spec("BTCUSD"), session = engine(b, [market], 1);
  const input = session.states.get(market.symbol).input;
  for (let i = 120; i > 0; i--) closedSignal(input, bar(t - i * STEP, 100), Infinity, -1);
  const p = sell(b, market.symbol, t, 2).position;
  const close = { ...bar(t, 102), high: 103.5, low: 100 };
  batch(session, [{ symbol: market.symbol, bar: close }], t);
  assert.equal(b.positions.BTCUSD, p);
  assert.equal(p.stop, 104);
  assert.equal(input.ema.values[0] > input.ema.values[1], true);
  assert.equal(close.close > input.ema.values[2], true);
  assert.equal(b.trades.length, 0);
});

test("short sells into bid depth and buys back at ask plus slippage, with per-fill fees and GST", () => {
  const b = make({ takerBps: 5, gstPercent: 18, slippageBps: 3, spreadBps: 8 });
  const depth = { reference: 100, bids: [{ price: 99.99, quantity: 30 }, { price: 99.93, quantity: 150 }],
    asks: [{ price: 100.01, quantity: 300 }] };
  const p = enter(b, spec(), signal(t), t, depth, 1).position;
  assert.ok(p.entry < 99.93 && p.notional <= 8000);
  assert.ok(p.planned <= p.margin);
  const sale = exit(b, p.symbol, 98, t + 12, "Manual emergency exit", { isQuote: true });
  assert.ok(sale.exit > 98);
  const expected = charges(p.notional + sale.exit * p.units, b.config);
  assert.ok(Math.abs(sale.fees - expected.fees) < 1e-8);
  assert.ok(Math.abs(sale.gst - expected.gst) < 1e-8);
  assert.equal(sale.gross, (p.entry - sale.exit) * p.units);
  assert.ok(Math.abs(sale.net - (sale.gross - sale.fees - sale.gst)) < 1e-7);
  assert.ok(sale.slippage > 0);
  assert.match(plan(b, spec("THIN"), signal(t + STEP), t + STEP,
    { ...depth, bids: depth.bids.slice(0, 1) }, 1).reason, /bid depth/);
});

test("positive funding credits a short, negative funding costs a short, and missing settlements preserve closure order", () => {
  const b = make(), derivatives = { perpetual: true, fundingStep: 3600 };
  const p = sell(b, "BTC", t, 1, derivatives).position;
  const q = sell(b, "ETH", t, 1, derivatives).position;
  const first = t + 3600, second = t + 7200;
  assert.equal(applyFunding(b, p.symbol, first, .001, 100, first), true);
  assert.equal(p.funding, -8);
  assert.equal(applyFunding(b, q.symbol, first, -.001, 100, first), true);
  assert.equal(q.funding, 8);
  assert.equal(applyFunding(b, q.symbol, second, -.001, 100, second), true);
  const a = exit(b, "BTC", 102, second + 1, "ATR trailing stop");
  const c = exit(b, "ETH", 102, second + 1, "ATR trailing stop");
  assert.equal(a.net, null);
  assert.equal(c.net, null);
  const rates = new Map([[second, { rate: -.001, mark: 100 }]]);
  assert.equal(reconcileTradeFunding(b, a.id, rates), true);
  assert.equal(a.funding, 0);
  assert.equal(a.net, -160);
  assert.equal(c.net, -176);
  assert.equal(b.realized, -336);
  assert.equal(margin(b), 800);
  assert.equal(reconcileTradeFunding(b, a.id, rates), false);
});

test("loss streaks retarget only future short orders, use net realized history and persist independently of longs", () => {
  const short = make(), long = make({}, 1);
  enter(long, spec("BTC"), signal(t, 1, 1), t, { reference: 100 }, 1);
  const held = sell(short, "BTC", t).position;
  sell(short, "ETH", t);
  sell(short, "AVAX", t);
  exit(short, "ETH", 102, t + 6, "ATR trailing stop");
  exit(short, "AVAX", 102, t + 6, "ATR trailing stop");
  assert.equal(margin(short), 800);
  assert.equal(held.margin, 400);
  assert.equal(margin(long), 400);
  assert.equal(totals(long).count, 1);
  const saved = structuredClone(short);
  sell(saved, "SOL", t + STEP);
  exit(saved, "SOL", 99, t + STEP + 1, "Manual emergency exit");
  assert.equal(saved.realized, -160);
  assert.equal(saved.streak, 0);
  assert.equal(margin(saved), 800);
  sell(saved, "XRP", t + STEP * 2);
  exit(saved, "XRP", 97, t + STEP * 2 + 1, "Manual emergency exit");
  assert.equal(saved.realized, 320);
  assert.equal(margin(saved), 400);
  assert.equal(margin(short), 800);
  assert.equal(long.trades.length, 0);
});

test("short portfolio enforces ten slots, same-symbol uniqueness, deterministic closures, and capped escalation", () => {
  const b = make({ maxLevel: 1 }), symbols = Array.from({ length: 11 }, (_, i) => "COIN" + String(i).padStart(2, "0"));
  const session = engine(b, symbols.map((symbol) => spec(symbol)), 1);
  for (const state of session.states.values()) state.pending = signal(t, 2);
  batch(session, [...symbols].reverse().map((symbol) => ({ symbol, bar: bar(t, 100) })), t);
  assert.deepEqual(Object.keys(b.positions), symbols.slice(0, 10));
  assert.equal(b.rejections["10 portfolio slots occupied"], 1);
  assert.match(sell(b, symbols[0], t + 120).reason, /already open|consumed/);
  const next = t + STEP;
  batch(session, [...symbols].reverse().map((symbol) => ({ symbol, bar: bar(next, 107) })), next);
  assert.deepEqual(b.trades.map(({ symbol }) => symbol), symbols.slice(0, 10));
  assert.ok(b.trades.every(({ exit }) => exit === 107));
  assert.equal(b.level, 1);
  assert.equal(b.peakStreak, 10);
  assert.ok(b.events.some((event) => event.type === "Escalation capped"));
  sell(b, "FLAT", t + 2 * STEP);
  exit(b, "FLAT", 100, t + 2 * STEP + 1, "Manual emergency exit");
  assert.equal(b.streak, 0);
});

test("long positions saved before Short Only retain their defaults and quote-based valuation", () => {
  const original = make({ spreadBps: 40 }, 1);
  const p = enter(original, spec(), signal(t, 1, 1), t, { reference: 100 }, 1).position;
  onPrice(original, p.symbol, 102, t + 5, { isQuote: true });
  const expected = totals(original);
  const legacy = structuredClone(original);
  delete legacy.direction;
  legacy.positions.BTCUSD.bid = true;
  delete legacy.positions.BTCUSD.executableQuote;
  assert.deepEqual(totals(legacy), expected);
  assert.ok(enter(legacy, spec("ETH"), signal(t, 1, 1), t, { reference: 100 }, 1).position);
  assert.match(sell(legacy, "AVAX", t).reason, /qualified long/);
});

test("backtest and paper use the same short sizing and check candle high before tightening the stop", async () => {
  const from = t, end = t + 3 * STEP, market = spec("BTC");
  const rows = Array.from({ length: 120 }, (_, i) => bar(from + (i - 120) * STEP, 100)).concat([
    bar(t, 98), { ...bar(t + STEP, 96), open: 99, high: 105 },
    bar(t + 2 * STEP, 97),
  ]);
  const b = await replay({ config: settings, direction: -1, specs: [market], from, to: end,
    fx: { value: 1 }, id: "B", cache: async (_spec, a, b) => rows.filter((x) => x.time >= a && x.time < b) });
  const paper = make(), state = indicators();
  for (const row of rows.slice(0, 120)) closedSignal(state, row, Infinity, -1);
  const s = closedSignal(state, rows[120], Infinity, -1);
  const p = enter(paper, market, { ...s, direction: -1 }, t + STEP, { reference: 99 }, 1).position;
  assert.equal(b.trades.length, 1);
  assert.equal(b.trades[0].trailing.length, 1);
  const paperExit = onPrice(paper, p.symbol, p.stop, t + STEP + 4);
  assert.equal(b.trades[0].exit, paperExit.exit);
  assert.ok(paperExit.exit >= p.stop && paperExit.exit - p.stop < market.tick);
  assert.equal(b.trades[0].net, paperExit.net);
});

test("ATR feed unions subscriptions and preserves the other strategy when one stops", () => {
  const sink = { long: 0, short: 0 };
  const onLong = () => sink.long++, onShort = () => sink.short++;
  wire.addEventListener("atr-market:1", onLong);
  wire.addEventListener("atr-market:-1", onShort);
  try {
    watchAtr(1, ["BTC", "ETH"], ["BTC"]);
    watchAtr(-1, ["BTC", "XRP"], ["BTC", "XRP"]);
    assert.deepEqual([...atrSymbols], ["BTC", "ETH", "XRP"]);
    assert.deepEqual([...atrPositions], ["BTC", "XRP"]);
    publishMessage({ type: "ticker", ts: t * 1e6, d: [{ s: "BTC" }, { s: "XRP" }] });
    publishMessage({ type: "trades", sy: "BTC" });
    assert.deepEqual(sink, { long: 2, short: 3 });
    watchAtr(-1, [], []);
    assert.deepEqual([...atrPositions], ["BTC"]);
    publishMessage({ type: "trades", sy: "BTC" });
    assert.deepEqual(sink, { long: 3, short: 3 });
  } finally {
    watchAtr(1, [], []);
    watchAtr(-1, [], []);
    wire.removeEventListener("atr-market:1", onLong);
    wire.removeEventListener("atr-market:-1", onShort);
  }
});

test("identical live candle requests are shared while cancelling either consumer leaves the other running", async (test) => {
  let finish;
  const response = new Promise((resolve) => { finish = resolve; });
  const fetch = test.mock.method(globalThis, "fetch", () => response);
  const long = new AbortController(), short = new AbortController();
  const a = confirmedHistory(spec(), t, t + STEP, long.signal);
  const b = confirmedHistory(spec(), t, t + STEP, short.signal);
  long.abort();
  const result = new Response(JSON.stringify({ success: true, result: [bar(t, 100)] }));
  finish(result);
  await assert.rejects(a, { name: "AbortError" });
  assert.deepEqual(await b, [bar(t, 100)]);
  assert.equal(fetch.mock.callCount(), 1);
});
