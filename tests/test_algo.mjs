import assert from "node:assert/strict";
import test from "node:test";
import { aggregate3m, checkedBars, discover } from "../web/algo/data.mjs";
import { analyze, day } from "../web/algo/analytics.mjs";
import { replay, timedExit } from "../web/algo/replay.mjs";
import { csv, readBackup } from "../web/algo/storage.mjs";
import { DEFAULTS, STEP, emaSignal, indicatorState } from "../web/algo/strategy.mjs";
import { allocation, applyFunding, bracket, closePosition, executeSignals, markPrice,
  openPosition, portfolio, sizePosition } from "../web/algo/portfolio.mjs";

const spec = (coin) => ({ symbol: coin + "USD", coin, multiplier: 1, tick: 0.1, increment: 1,
  maxQuantity: 100000, maxNotional: 1_000_000, margin: 0.05, fee: 0, fundingStep: 28800, launch: 0 });
const make = (extra = {}) => portfolio({ ...DEFAULTS, slippageBps: 0, ...extra }, "paper", "test-book");
const trigger = (direction = 1, stop = 99, permit = true, time = 180) =>
  ({ time, direction, stop, permit, emas: { fast: 100, slow: 101, trend: 102 } });
const bar = (time, close, low = close - 1, high = close + 1, open = close) =>
  ({ time, open, close, low, high, volume: 1 });
const repeat = (n, value) => Array(n).fill(value);
function signals(values) {
  const state = indicatorState();
  return values.map((close, i) => emaSignal(state, bar(i * STEP, close), (i + 1) * STEP))
    .filter((item) => item?.direction);
}

test("closed bullish and bearish fresh crossovers use preceding candles and enforce EMA30", () => {
  const [long] = signals([...repeat(40, 100), 105, 108]);
  const [short] = signals([...repeat(40, 100), 95, 94]);
  assert.equal(long.direction, 1);
  assert.equal(long.permit, true);
  assert.equal(long.stop, 99);
  assert.equal(short.direction, -1);
  assert.equal(short.permit, true);
  assert.equal(short.stop, 101);
  const path = [...repeat(45, 200), ...repeat(16, 80), ...repeat(30, 90), ...repeat(10, 130)];
  const hits = signals(path);
  assert.deepEqual(hits.map((r) => [r.direction, r.permit]), [[-1, true], [1, false]]);
  assert.deepEqual(signals(path.map((x) => 300 - x)).map((r) => [r.direction, r.permit]), [[1, true], [-1, false]]);
});

test("forming, duplicate and missing candles cannot produce a crossover", () => {
  const state = indicatorState();
  for (let i = 0; i < 40; i++) emaSignal(state, bar(i * STEP, 100));
  const forming = bar(40 * STEP, 105);
  assert.equal(emaSignal(state, forming, 41 * STEP - 1), null);
  assert.equal(emaSignal(state, forming, 41 * STEP).direction, 1);
  assert.equal(emaSignal(state, forming, 41 * STEP), null);
  assert.equal(emaSignal(state, bar(42 * STEP, 80)).direction, 0);
  assert.equal(state.count, 1);
});

test("closed UTC candles aggregate only complete groups, without inventing missing minutes", () => {
  const rows = [bar(60, 101), bar(0, 100), bar(120, 110), bar(240, 121), bar(300, 122), bar(360, 130)];
  assert.deepEqual(aggregate3m(rows, 400), [{ time: 0, open: 100, high: 111, low: 99, close: 110, volume: 3 }]);
  assert.deepEqual(checkedBars([bar(0, 1, 2, 3), bar(180, 5), bar(180, 6), bar(360, 7)], 180, 500).map((r) => r.close), [6]);
});

test("default monetary risk is INR 5,000 and target is three price distances", () => {
  const book = make();
  const p = sizePosition(book, spec("BTC"), trigger(), 100, 1);
  assert.equal(p.risk, 5000);
  assert.equal(p.target, 103);
  assert.equal(p.quantity, 5000);
  assert.equal(p.notional, 500000);
  assert.equal(p.margin, 250000);
  assert.equal(sizePosition(book, spec("BTC"), trigger(1, 100), 100, 1), null);
  assert.equal(sizePosition(book, spec("BTC"), trigger(-1, 101), 100, 1).target, 97);
});

test("portfolio enforces shared slots, per-symbol deduplication and synchronous exit-before-reversal", () => {
  const book = make();
  const candidates = ["BTC", "ETH", "SOL"].map((coin) => ({ spec: spec(coin), signal: trigger(), price: 100, time: 181 }));
  executeSignals(book, candidates, 1);
  assert.deepEqual(Object.keys(book.positions), ["BTCUSD", "ETHUSD"]);
  assert.equal(openPosition(book, spec("BTC"), trigger(), 100, 182, 1), null);
  executeSignals(book, [{ spec: spec("BTC"), signal: trigger(-1, 102, false), price: 100.5, time: 360 }], 1);
  assert.equal(book.trades[0].reason, "Opposite EMA crossover");
  assert.equal(book.positions.BTCUSD, undefined);
  executeSignals(book, [{ ...candidates[0], time: 361 }], 1);
  executeSignals(book, [{ spec: spec("BTC"), signal: trigger(-1, 102), price: 100.5, time: 540 }], 1);
  assert.equal(book.positions.BTCUSD.direction, -1);
  assert.equal(book.positions.BTCUSD.entryTime, book.trades[1].exitTime);
});

test("brackets execute intrabar, honor gap price and use minute evidence before conservative fallback", () => {
  const book = make();
  const p = openPosition(book, spec("BTC"), trigger(), 100, 180, 1);
  assert.deepEqual(bracket(p, bar(180, 101, 98, 104)), { reason: "Stop-loss hit", price: 99, ambiguous: true });
  const minutes = [bar(180, 103, 100, 104, 100), bar(240, 98), bar(300, 101)];
  assert.equal(timedExit(p, bar(180, 101, 98, 104), minutes).reason, "Profit target hit");
  assert.equal(timedExit(p, bar(180, 101, 98, 104)).ambiguous, true);
  assert.equal(markPrice(book, "BTCUSD", 98.5, 184).exit, 98.5);
  assert.equal(book.trades[0].reason, "Stop-loss hit");
  openPosition(book, spec("BTC"), trigger(), 100, 200, 1);
  assert.equal(markPrice(book, "BTCUSD", 103, 204).reason, "Profit target hit");
});

function loseTwice(book) {
  for (const time of [180, 360]) {
    openPosition(book, spec("BTC"), trigger(), 100, time, 1);
    closePosition(book, "BTCUSD", 99, time + 1, "Stop-loss hit");
  }
}

test("two completed stop exits double the future allocation, constrained funding rejects it", () => {
  const book = make();
  loseTwice(book);
  assert.equal(book.level, 2);
  assert.equal(book.streak, 0);
  assert.equal(allocation(book), 1_000_000);
  assert.equal(book.events[0].type, "capital doubling");
  assert.equal(openPosition(book, spec("BTC"), trigger(), 100, 540, 1), null);
  assert.equal(book.peakRequired, 10_000);
});

test("hypothetical deposits are separate from P&L, recovery persists until cumulative profit", () => {
  const book = make({ mode: "hypothetical" });
  loseTwice(book);
  const p = openPosition(book, spec("BTC"), trigger(), 100, 540, 1);
  assert.equal(p.allocation, 1_000_000);
  assert.equal(book.injected, 10_000);
  assert.equal(book.net, -10_000);
  closePosition(book, "BTCUSD", 100.5, 541, "Opposite EMA crossover");
  assert.equal(book.net, -5000);
  assert.equal(book.level, 2);
  assert.equal(book.streak, 0);
  openPosition(book, spec("BTC"), trigger(), 100, 720, 1);
  closePosition(book, "BTCUSD", 103, 721, "Profit target hit");
  assert.equal(book.net, 25_000);
  assert.equal(book.level, 1);
  assert.equal(book.events.at(-1).type, "capital reset");
});

test("losing crossover breaks the stop count by default and can preserve it", () => {
  for (const policy of ["break", "keep"]) {
    const book = make({ losingCross: policy });
    for (const [i, reason] of ["Stop-loss hit", "Opposite EMA crossover", "Stop-loss hit"].entries()) {
      openPosition(book, spec("BTC"), trigger(), 100, 180 * i, 1);
      closePosition(book, "BTCUSD", 99, 180 * i + 1, reason);
    }
    assert.equal(book.level, policy === "keep" ? 2 : 1);
  }
});

test("costs are itemized, funding deduplicates and journal quotes values safely", () => {
  const book = make({ feeBps: 10, slippageBps: 20 });
  const p = openPosition(book, spec("BTC"), trigger(1, 95), 100, 180, 85);
  assert.ok(p.risk <= 5000);
  applyFunding(book, "BTCUSD", 200, .001, 101);
  applyFunding(book, "BTCUSD", 200, .001, 101);
  const trade = closePosition(book, "BTCUSD", 110, 250, "Manual paper square-off");
  assert.ok(trade.fees > 0 && trade.funding > 0 && trade.slippage > 0);
  assert.equal(trade.fundingEvents.length, 1);
  assert.ok(Math.abs(trade.net - (trade.gross - trade.fees - trade.slippage - trade.funding)) < 1e-9);
  const row = csv([trade, { ...trade, reason: '=DANGEROUS("ABC")' }]);
  assert.match(row, /signalTime,entryTime,entry,exitTime/);
  assert.match(row, /"Manual paper square-off"/);
  assert.ok(row.includes("'=DANGEROUS"));
  assert.equal(analyze(book).wins, 1);
  assert.equal(day(Date.parse("2026-11-29T19:00:00Z") / 1000), "2026-11-30");
});

test("historical replay obeys shared ordering, next open and data-gap reporting", async () => {
  const from = STEP * 150, to = from + STEP * 4;
  const specs = ["BTC", "ETH", "SOL"].map(spec);
  const prices = Array.from({ length: 120 }, (_, i) => bar(from - (120 - i) * STEP, 100));
  const result = await replay({ config: { ...DEFAULTS, slippageBps: 0 }, specs, from, to,
    fx: { value: 1 }, id: "run", load: async (market) => [...prices, bar(from, 105, 100, 108, 100),
      bar(from + STEP, 106, 105, 110, 106), ...(market.coin === "SOL" ? [] : [bar(from + 2 * STEP, 127, 105, 130, 106)]),
      bar(from + 3 * STEP, 126, 125, 130)],
    loadFunding: async () => new Map(), loadMinutes: async () => [] });
  assert.deepEqual(result.trades.map((t) => t.symbol), ["BTCUSD", "ETHUSD"]);
  assert.ok(result.trades.every((t) => t.signalTime === from + STEP && t.entryTime === from + STEP && t.entry === 106));
  assert.equal(result.gaps.SOLUSD, 1);
});

test("market discovery uses verified USD linear metadata and never invents unavailable symbols", () => {
  const products = new Map([["LIVE", { symbol: "LIVE", asset: "EVAA", type: "perpetual_futures",
    tick: ".01", launch: 100, contract: { unit: "EVAA", quote: "USD", settle: "USD", notional: "vanilla",
      multiplier: 1, margin: .05, fee: .0005, maxQuantity: 150, maxNotional: 1000, fundingStep: 14400 } }]]);
  const result = discover(products);
  assert.equal(result[0].available, false);
  assert.equal(result[4].symbol, "LIVE");
});


test("backup imports are read-only archives and reject malformed results", () => {
  const book = make();
  openPosition(book, spec("BTC"), trigger(), 100, 180, 1);
  closePosition(book, "BTCUSD", 103, 181, "Profit target hit");
  openPosition(book, spec("ETH"), trigger(), 100, 360, 1);
  const [copy] = readBackup({ version: 1, books: [book] });
  assert.deepEqual(copy.trades, book.trades);
  assert.deepEqual(copy.positions, {});
  assert.equal(copy.imported, true);
  assert.notEqual(copy.id, book.id);
  assert.throws(() => readBackup({ version: 1, books: [{ ...book, trades: [{ ...book.trades[0], exit: null }] }] }),
    /invalid journal/);
});
