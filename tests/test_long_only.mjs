import assert from "node:assert/strict";
import test from "node:test";
import { closedSignal, indicators, configOf, STEP } from "../web/long-only/strategy.mjs";
import { futures, depthFill, liveQuote } from "../web/long-only/data.mjs";
import { createBook, enter, exit, trail, onPrice, plan, margin, totals, charges,
  reconcileTradeFunding } from "../web/long-only/portfolio.mjs";
import { batch, engine, replay } from "../web/long-only/replay.mjs";
import { csv } from "../web/long-only/store.mjs";

const t = 1800000;
const make = (extra = {}) => createBook(configOf({ slippageBps: 0, spreadBps: 0, takerBps: 0, drawdownLimit: 90,
  ...extra }), "fixture", "book");
const spec = (symbol = "BTCUSD", extra = {}) => ({ symbol, tick: .01, multiplier: 1, quantityStep: 1,
  minimumQuantity: 1, minNotional: 0, maxQuantity: 10000, maxNotional: 1000000, maintenance: .005,
  marginRate: .01, settle: "INR", perpetual: false, ...extra });
const signal = (time, atr = 1, extra = {}) => ({ time, direction: 1, qualified: true, atr, ...extra });
const bar = (time, close, range = 1) => ({ time, open: close, high: close + range, low: close - range, close, volume: 1 });
const buy = (book, symbol, at, atr, extra = {}) =>
  enter(book, spec(symbol, extra), signal(at, atr), at, { reference: 100 }, 1);

test("EMA requires a fresh bullish crossing above the trend and ATR uses Wilder smoothing on fully closed candles", () => {
  const state = indicators();
  for (let i = 0; i < 120; i++) closedSignal(state, bar(t + i * STEP, 100), Infinity);
  const c = bar(t + 120 * STEP, 102, 2);
  assert.equal(closedSignal(state, c, c.time + STEP - 1), null);
  const s = closedSignal(state, c, c.time + STEP);
  assert.equal(s.qualified, true);
  assert.equal(s.crossover, 1);
  assert.equal(s.atr, (13 * 2 + 4) / 14);
  assert.equal(closedSignal(state, c, Infinity), null);
  assert.equal(closedSignal(state, bar(c.time + STEP, 103), Infinity).qualified, false);
  assert.equal(closedSignal(state, bar(c.time + 3 * STEP, 103), Infinity).atr, null);
});

test("a bullish crossing below EMA30 is discarded instead of becoming a later signal", () => {
  const state = indicators();
  const values = [...Array(120).fill(120), ...Array(18).fill(100), ...Array(40).fill(104)];
  const signals = values.map((close, i) => closedSignal(state, bar(t + i * STEP, close), Infinity));
  const cross = signals.find((e) => e.crossover === 1);
  assert.ok(cross);
  assert.equal(cross.qualified, false);
  assert.ok(cross.price < cross.emas.trend);
  assert.equal(signals.at(-1).qualified, false);
});

test("long only, fixed margin, 20x and exact initial stop with no downward trail", () => {
  const b = make();
  assert.match(enter(b, spec(), signal(t, 1, { direction: -1 }), t, { reference: 100 }, 1).reason, /fresh qualified long/);
  const { position: p } = buy(b, "BTCUSD", t, 1.25);
  assert.equal(p.margin, 400);
  assert.equal(p.notional, 8000);
  assert.equal(p.leverage, 20);
  assert.equal(p.initialStop, 97.5);
  assert.equal(trail(b, p.symbol, bar(t, 104), t + STEP - 1), false);
  assert.equal(trail(b, p.symbol, bar(t, 104), t + STEP), true);
  assert.equal(p.stop, 101.5);
  assert.equal(trail(b, p.symbol, bar(t + STEP, 101), t + 2 * STEP), false);
  assert.equal(p.stop, 101.5);
  assert.equal(p.atr, 1.25);
  const sold = onPrice(b, p.symbol, 100.8, t + STEP + 8);
  assert.equal(sold.exit, 100.8);
  assert.equal(sold.reason, "ATR trailing stop");
  assert.equal(onPrice(b, p.symbol, 90, t + STEP + 9), null);
  assert.match(buy(b, p.symbol, t).reason, /already consumed/);
});

test("ten slots and one position per symbol share atomic margin", () => {
  const b = make();
  for (let i = 0; i < 10; i++) assert.ok(buy(b, "MARKET" + i, t).position);
  assert.match(buy(b, "EXTRA", t).reason, /10 portfolio slots/);
  assert.match(buy(b, "MARKET0", t + STEP).reason, /already open/);
  assert.equal(totals(b).used, 4000);
  assert.equal(totals(b).count, 10);
  assert.ok(totals(b).available <= 96000);
});

test("portfolio escalation follows the confirmed closing sequence", () => {
  const b = make();
  buy(b, "BTC", t); buy(b, "ETH", t);
  exit(b, "ETH", 98, t + 5, "ATR trailing stop");
  assert.equal(b.streak, 1);
  const p = b.positions.BTC;
  exit(b, "BTC", 98, t + 5, "ATR trailing stop");
  assert.equal(p.margin, 400);
  assert.equal(margin(b), 800);
  assert.equal(b.level, 1);
  assert.equal(b.streak, 0);
  buy(b, "SOL", t + STEP);
  exit(b, "SOL", 101, t + STEP + 1, "Manual emergency exit");
  assert.equal(b.realized, -160);
  assert.equal(margin(b), 800);
  buy(b, "XRP", t + STEP * 2);
  exit(b, "XRP", 103, t + STEP * 2 + 1, "Manual emergency exit");
  assert.equal(b.realized, 320);
  assert.equal(margin(b), 400);
  assert.deepEqual(b.events.map((e) => e.type), ["Margin doubled", "Base margin restored"]);
});

test("breakeven interrupts losses, and loss escalation honors configured limits", () => {
  const b = make({ maxLevel: 0 });
  for (const [i, price] of [98, 100, 98, 98].entries()) {
    const at = t + i * STEP;
    buy(b, "BTC", at);
    exit(b, "BTC", price, at + 2, "Manual emergency exit");
    if (i === 1) assert.equal(b.streak, 0);
  }
  assert.equal(b.level, 0);
  assert.equal(b.peakStreak, 2);
  assert.equal(b.events.at(-1).type, "Escalation capped");
});

test("planned costs, quantity, risk and liquidation constraints are applied before entry", () => {
  const b = make({ takerBps: 5, gstPercent: 18, slippageBps: 3, spreadBps: 8 });
  const fees = charges(8000, b.config);
  assert.equal((fees.fees + fees.gst) * 2, 9.44);
  const depth = { reference: 100, asks: [{ price: 100.01, quantity: 6 }, { price: 100.04, quantity: 900 }],
    bids: [{ price: 99.99, quantity: 906 }] };
  assert.equal(depthFill(depth.asks, 10), 100.022);
  const p = plan(b, spec(), signal(t, 1), t, depth, 1).position;
  assert.ok(p.entry > depth.asks[0].price);
  assert.ok(p.notional <= 8000);
  assert.ok(p.planned <= p.margin && p.stop > p.liquidation);
  assert.match(plan(b, spec("LIMIT", { minimumQuantity: 100 }), signal(t), t, depth, 1).reason, /Minimum lot/);
  assert.match(plan(b, spec("RISK", { maintenance: .04 }), signal(t, 1), t, depth, 1).reason, /liquidation/);
  assert.match(plan(make({ capital: 400, takerBps: 5 }), spec(), signal(t), t, depth, 1).reason, /Insufficient available margin/);
  assert.match(plan(b, spec("NOLEV", { disabled: "20× leverage unavailable" }), signal(t), t, depth, 1).reason, /20×/);
  assert.deepEqual(liveQuote({ ts: t * 1e6, q: ["101", "10", "99", "12"], ohlc: [100, 101, 99, 100], m: "99.8" }),
    { time: t, price: 100, bid: 99, ask: 101, mark: 99.8 });
});

test("funding repairs finalize trades in confirmed order without missing costs or duplicate P&L", () => {
  const b = make(), expiry = t + 3600;
  buy(b, "BTC", t, 1, { perpetual: true, fundingStep: 3600 });
  buy(b, "ETH", t);
  const a = exit(b, "BTC", 98, expiry + 1, "ATR trailing stop");
  const second = exit(b, "ETH", 98, expiry + 1, "ATR trailing stop");
  assert.equal(a.net, null);
  assert.equal(second.net, null);
  assert.equal(b.level, 0);
  const rates = new Map([[expiry, { rate: .0001, mark: 100 }]]);
  assert.equal(reconcileTradeFunding(b, a.id, rates), true);
  assert.equal(reconcileTradeFunding(b, a.id, rates), false);
  assert.equal(a.funding, .8);
  assert.equal(a.net, -160.8);
  assert.equal(b.level, 1);
  assert.equal(b.trades[1].cumulative, -320.8);
});

test("contract discovery covers perpetual and dated futures and safely rejects unsupported leverage", () => {
  const generic = { unit: "BTC", multiplier: .001, margin: .01, maintenance: .005, maxQuantity: 1000,
    maxNotional: 100000, fundingStep: 28800, quote: "USD", settle: "USD", notional: "vanilla", status: "operational" };
  const products = new Map([
    ["A", { symbol: "A", asset: "BTC", type: "futures", tick: .01, expires: t + 600, contract: generic }],
    ["B", { symbol: "B", asset: "BTC", type: "perpetual_futures", tick: .01, contract: { ...generic, margin: .1 } }],
    ["C", { symbol: "C", asset: "BTC", type: "futures", tick: .01, expires: t - 1, contract: generic }],
    ["D", { symbol: "D", asset: "BTC", type: "spot", tick: .01, contract: generic }],
  ]);
  assert.deepEqual(futures(products, t).map((p) => [p.symbol, p.disabled]), [["A", ""], ["B", "20× leverage unavailable"]]);
});

test("replay applies active stop before the candle-close trail and preserves a gap fill", () => {
  const b = make(), market = spec("BTC");
  const session = engine(b, [market], 1);
  buy(b, "BTC", t);
  batch(session, [{ symbol: "BTC", bar: { ...bar(t, 104), open: 100, low: 99 } }], t);
  assert.equal(b.positions.BTC.stop, 102);
  batch(session, [{ symbol: "BTC", bar: { ...bar(t + STEP, 105), open: 99, low: 97 } }], t + STEP);
  assert.equal(b.trades[0].exit, 99);
  assert.equal(b.trades[0].trailing.length, 2);
  assert.equal(b.trades[0].exitTime, t + STEP);
});

test("worker replay and paper use the same next-open sizing and retain a durable/exportable journal shape", async () => {
  const p = spec("BTC");
  const from = t, end = from + STEP * 3;
  const rows = Array.from({ length: 120 }, (_, i) => bar(from + (i - 120) * STEP, 100))
    .concat([bar(from, 102), { ...bar(from + STEP, 103), low: 97 }, bar(from + STEP * 2, 103)]);
  const replayed = await replay({ config: make().config, from, to: end, fx: { value: 1 }, id: "book", specs: [p],
    cache: async (_spec, a, b) => rows.filter((x) => x.time >= a && x.time < b) });
  const paper = make();
  const state = indicators();
  for (const row of rows.slice(0, 120)) closedSignal(state, row, Infinity);
  const s = closedSignal(state, rows[120], Infinity);
  const result = enter(paper, p, { ...s, direction: 1 }, from + STEP, { reference: 103 }, 1);
  assert.ok(result.position);
  const sale = onPrice(paper, p.symbol, result.position.stop, from + 2 * STEP - 1);
  assert.equal(sale.net, replayed.trades[0].net);
  const snapshot = JSON.parse(JSON.stringify(replayed));
  assert.deepEqual(snapshot.trades[0].trailing, replayed.trades[0].trailing);
  assert.match(csv(snapshot), /ATR trailing stop/);
  assert.match(csv(snapshot), /trailing/);
});

test("simultaneous candidates and exits use deterministic symbol order even if input arrives reversed", () => {
  const b = make(), symbols = Array.from({ length: 11 }, (_, i) => "ASSET" + String(i).padStart(2, "0"));
  const session = engine(b, symbols.map((symbol) => spec(symbol)), 1);
  for (const state of session.states.values()) state.pending = signal(t);
  batch(session, [...symbols].reverse().map((symbol) => ({ symbol, bar: bar(t, 100) })), t);
  assert.deepEqual(Object.keys(b.positions), symbols.slice(0, 10));
  batch(session, [...symbols].reverse().map((symbol) => ({ symbol, bar: bar(t + STEP, 97) })), t + STEP);
  assert.deepEqual(b.trades.map((item) => item.symbol), symbols.slice(0, 10));
  assert.equal(b.trades.length, 10);
  assert.equal(b.level, 5);
});
