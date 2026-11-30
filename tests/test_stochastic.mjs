import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { config } from "../stochastic/config.mjs";
import { Engine, presentation } from "../web/stochastic/core/engine.mjs";
import { PublicFeed, depth, screen, seconds, ticker } from "../web/stochastic/core/exchange.mjs";
import { HORIZONS, WINDOW, barriers, expected, features, outcome } from "../web/stochastic/core/features.mjs";
import { evaluateMarket, resolveDecision } from "../web/stochastic/core/forecast.mjs";
import { bootstrap, calibrate, fit, independent, offlineGates, predict, samples, scores, shadowGate, split, train } from "../web/stochastic/core/learning.mjs";
import { YEAR, annualize, compareVolatility, gaussian, gbm, garch, innovationTest, ito, logReturns, mean, random, simulate, variance, volatility } from "../web/stochastic/core/math.mjs";
import { serve } from "../stochastic/server.mjs";
import { Store } from "../stochastic/store.mjs";
import { run } from "../stochastic/worker.mjs";

const epoch = 1_790_000_040;
const near = (actual, expected, delta = 1e-10) => assert.ok(Math.abs(actual - expected) <= delta, `Expected ${expected}, got ${actual}`);
function series(size, start = epoch) {
  const rng = random(787);
  let price = 100;
  return Array.from({ length: size }, (_, i) => {
    const open = price;
    price *= Math.exp(0.0001 * Math.sin(i / 19) + 0.0009 * gaussian(rng));
    return { time: start + i * 60, open, close: price, high: Math.max(open, price) * 1.00015,
      low: Math.min(open, price) * .99985, volume: 100 + i % 19 };
  });
}
const spec = { symbol: "BTCUSD", asset: "BTC", type: "perpetual_futures", tick: .01, launch: epoch - 8 * 86400,
  contract: { unit: "BTC", notional: "vanilla", quote: "USD", settle: "USD", multiplier: 0.001,
    maxQuantity: 125000, fee: .0005, fundingStep: 28800, reduceOnly: false } };
const mkTicker = (now, value = 100) => ({ symbol: spec.symbol, timestamp: now * 1e6, close: value, turnover_usd: 5e6,
  funding_rate: ".005", quotes: { best_bid: value - .01, best_ask: value + .01 }, oi: "123", volume: 405 });
const feed = { start() {}, stop() {}, watch() {} };
const defaults = config({ SQ_PATHS: "128", SQ_HISTORY_PAGE: "180", SQ_HISTORY_DAYS: "2", SQ_WEBSOCKET: "0" });

test("Itô drift, diffusion, quadratic variation and exact GBM use consistent intervals", () => {
  near(logReturns([100, 110, 99])[1], Math.log(.9));
  near(annualize(.02, YEAR / 4), .04);
  near(annualize(.0005, 60), annualize(.0005 * Math.sqrt(60), 3600));
  const linear = ito({ price: 100, mu: .07, sigma: .15, ft: 2, fs: 1, fss: 0 });
  near(linear.drift, 9); near(linear.diffusion, 15); near(linear.qv, 225);
  const log = ito({ price: 100, mu: .07, sigma: .15, fs: .01, fss: -.0001 });
  near(log.drift, .07 - .15 ** 2 / 2); near(log.diffusion, .15); near(log.qv, .15 ** 2);
  near(Math.log(gbm(100, .07, .15, .25, 0) / 100), log.drift * .25);
  assert.throws(() => gbm(100, 0, -.2, 1, 0), /Invalid/);
});

test("OHLC and return volatility estimators have known values and GARCH is stationary", () => {
  const bars = series(576);
  const measured = volatility(bars);
  near(measured.historical, Math.sqrt(variance(logReturns(bars.map((r) => r.close)))));
  const constant = Array.from({ length: 32 }, () => ({ open: 1, close: 1, high: 2, low: 1 }));
  near(volatility(constant).parkinson, Math.sqrt(Math.log(2) / 4));
  near(volatility(constant).garmanKlass, Math.log(2) / Math.sqrt(2));
  const fit = garch(logReturns(bars.map((r) => r.close)));
  assert.ok(fit.alpha + fit.beta < 1 && fit.omega > 0 && fit.next > 0);
  assert.ok(Number.isFinite(compareVolatility(bars).scores.garch));
  assert.equal(garch([0, .1, -.1]), null);
  const tail = innovationTest(bars);
  assert.ok(Number.isFinite(tail.studentNLL) && Number.isFinite(tail.normalNLL) && tail.n > 100);
  assert.equal(innovationTest(bars.slice(0, 20)), null);
});

test("path simulation is seeded, conserves mass and converges toward Brownian symmetry", () => {
  const args = { price: 100, drift: 0, sigma: .01, horizon: 5, lower: 100 * Math.exp(-.02), upper: 100 * Math.exp(.02),
    samples: 8192, steps: 8, seed: 717, display: 4 };
  const coarse = simulate(args), same = simulate(args), fine = simulate({ ...args, steps: 16, seed: 99 });
  assert.deepEqual(coarse, same);
  near(mean(fine.probabilities) * 3, 1);
  near(fine.up + fine.down, 1);
  near(fine.up, .5, .022);
  near(fine.probabilities[0], fine.probabilities[1], .025);
  near(coarse.probabilities[0], fine.probabilities[0], .035);
  assert.ok(fine.intervals.every(([min, max]) => 0 <= min && max <= 1));
  const flat = simulate({ ...args, sigma: 0, drift: 0, samples: 128 });
  assert.deepEqual(flat.probabilities, [0, 0, 1]);
  assert.equal(flat.timeoutMean, 0);
});

test("closed features are snapshot-only and historical splits purge label overlap", () => {
  const bars = series(480);
  const f = features(bars.slice(0, WINDOW));
  assert.equal(f.featuresAt, epoch + WINDOW * 60);
  const later = structuredClone(bars);
  later[WINDOW + 3].close *= 20;
  assert.deepEqual(features(later.slice(0, WINDOW)), f);
  assert.equal(features(bars.slice(0, WINDOW + 1).filter((_, i) => i !== 10)), null);
  const all = samples(bars, 15, .01, { stop: 1, target: 1.5 });
  const windows = split(all, epoch + 220 * 60, epoch + 360 * 60);
  assert.ok(windows.train.every((r) => r.end < epoch + 220 * 60));
  assert.ok(windows.validate.every((r) => r.t >= epoch + 220 * 60 && r.end < epoch + 360 * 60));
  assert.ok(windows.test.every((r) => r.t >= epoch + 360 * 60));
  const test = independent(windows.test);
  assert.ok(test.every((r, index) => !index || r.t >= test[index - 1].end));
});

test("volatility triggers are tick aligned, ambiguous bars are conservative, and costs are applied once", () => {
  const levels = barriers(100, .003, 5, .05);
  for (const price of Object.values(levels).flatMap(Object.values)) near(price / .05, Math.round(price / .05), 1e-8);
  const bar = { time: epoch, open: 100, close: 100, high: 120, low: 80 };
  const hit = outcome([bar], 100, levels.long, 1);
  assert.equal(hit.result, 1);
  assert.equal(hit.ambiguous, true);
  assert.equal(outcome([{ ...bar, open: levels.long.target }], 100, levels.long, 1).executable, false);
  near(expected([.45, .35, .2], 100, { target: 103, stop: 98 }, 1, -.002, .001), .45 * .03 - .35 * .02 - .2 * .002 - .001);
});

test("regularized logit and boosted stumps produce calibrated probability triplets", () => {
  const rows = Array.from({ length: 450 }, (_, i) => ({
    x: [(i % 30) - 15, i % 2, (i % 9) / 9], outcome: Math.floor((i % 30) / 10),
  }));
  for (const method of ["logit", "boost"]) {
    const model = calibrate(fit(rows.slice(0, 300), "outcome", method), rows.slice(300, 390), "outcome");
    const evaluation = scores(rows.slice(390).map((row) => ({ p: predict(model, row.x), actual: row.outcome })));
    near(predict(model, [-5, 1, .5]).reduce((sum, p) => sum + p, 0), 1);
    assert.ok(evaluation.accuracy > .85);
    assert.ok(evaluation.logLoss < Math.log(3));
    assert.ok(model.temperature >= .5);
  }
});

test("realistic model registry payload contains independent horizon, cost, regime and calibration results", async () => {
  const artifact = await train({ bars: series(2000), symbol: spec.symbol, horizon: 5, tick: spec.tick,
    levelsConfig: { stop: 1, target: 1.5 }, cost: .0015, interval: 0, settlementRates: {} });
  assert.ok(artifact.models);
  assert.match(artifact.dataset, /^[a-f0-9]{64}$/);
  assert.ok(artifact.testCount >= 60);
  assert.ok(artifact.validation.long.performance.logLoss > 0);
  assert.ok(Object.keys(artifact.validation.short.regime).length);
  assert.ok(Number.isFinite(artifact.paper.net));
  assert.equal(offlineGates({}), false);
  assert.equal((await train({ bars: series(2000), symbol: spec.symbol, horizon: 5, tick: spec.tick,
    levelsConfig: { stop: 1, target: 1.5 }, cost: .0015, previousCutoff: epoch + 4000 * 60 })).models, undefined);
});

test("bootstrap promotion requires multiplicity-aware paired validation", () => {
  const evidence = Array.from({ length: 105 }, (_, index) => {
    const actual = index % 3;
    const p = [0, 1, 2].map((i) => i === actual ? .98 : .01);
    const reference = [.33, .33, .34];
    return { t: index * 360, end: (index + 1) * 360, p, reference, actual, net: .002, competitorNet: .001,
      barriers: { long: { p, reference, actual }, short: { p, reference, actual } } };
  });
  assert.equal(shadowGate(evidence.slice(0, 98), 100, "sq", true).okay, false);
  assert.equal(shadowGate(evidence, 100, "sq", true).okay, true);
  assert.equal(shadowGate(evidence.map((entry) => ({ ...entry, net: -.002 })), 100, "sq", false).okay, false);
  assert.equal(shadowGate(evidence.map((entry) => ({ ...entry, competitorNet: null })), 100, "sq", true).okay, false);
  const c = bootstrap([.001, .002, .003, .004, .005]);
  assert.ok(c.lower <= c.estimate && c.estimate <= c.upper);
});

test("quotes, depth and costs reject missing or stale data and signals expire independently of observation windows", () => {
  const now = epoch + 5, q = ticker(mkTicker(now), now);
  near(seconds(now * 1000), now);
  near(seconds(now * 1e6), now);
  assert.equal(screen(spec, q, 100, now, defaults), null);
  assert.match(screen(spec, q, 100, now + 600, defaults), /stale/);
  assert.match(screen(spec, { ...q, mid: null }, 100, now, defaults), /two-sided/);
  const book = depth({ buy: [{ price: 99, size: 2 }], sell: [{ price: 100, size: 1 }] }, now);
  near(book.imbalance, 1 / 3);
  assert.equal(depth({ buy: [{ price: 101, size: 2 }], sell: [{ price: 100, size: 1 }] }, now), null);
  const row = { data: { decision: "LONG", rank: 2, signalExpires: now + 10, champion: {} }, horizon: 5,
    expires: now + 360, created: now, starts: now + 60 };
  assert.equal(presentation(row, now + 9).decision, "LONG");
  assert.equal(presentation(row, now + 10).decision, "NO TRADE");
  assert.equal(presentation(row, now + 10).expired, true);
});

test("SQLite preserves immutable decisions, deduplicates data and gates promotion and rollback", () => {
  const dir = mkdtempSync(join(tmpdir(), "sq-test-"));
  try {
    const path = join(dir, "engine.sqlite");
    let store = new Store(path);
    store.catalog([spec], epoch);
    const bars = series(8);
    store.saveCandles(spec.symbol, bars, epoch + 7 * 60);
    store.saveCandles(spec.symbol, bars, epoch + 7 * 60);
    assert.equal(store.bars(spec.symbol).length, 7);
    const entry = { symbol: spec.symbol, horizon: 5, anchor: epoch, created: epoch + 1, starts: epoch + 60,
      expires: epoch + 360, data: { decision: "NO TRADE" } };
    const id = store.decision(entry);
    assert.ok(id);
    assert.equal(store.decision(entry), null);
    store.resolve(id, epoch + 360, { status: "screened" });
    assert.throws(() => store.db.exec("UPDATE predictions SET data='{}'"), /append-only/);
    assert.throws(() => store.db.exec("DELETE FROM outcomes"), /append-only/);
    const base = { symbol: spec.symbol, horizon: 5, dataThrough: epoch - 180, models: {} };
    const rejectedId = store.register({ ...base, dataset: "rejected" }, epoch - 5, false);
    assert.equal(store.promote(store.model(rejectedId), null, epoch, { okay: true }, true), false);
    const championId = store.register({ ...base, dataset: "champion" }, epoch - 4, true);
    const nextId = store.register({ ...base, dataset: "next" }, epoch - 3, true);
    assert.equal(store.promote(store.model(championId), null, epoch, { okay: false }, true), false);
    assert.equal(store.promote(store.model(championId), null, epoch, { okay: true }, false), false);
    assert.equal(store.promote(store.model(championId), null, epoch, { okay: true }, true), true);
    assert.equal(store.promote(store.model(nextId), store.active(spec.symbol, 5), epoch + 1, { okay: true }, true), true);
    store.rollback(store.active(spec.symbol, 5), epoch + 2, { reason: "Deterioration" });
    assert.equal(store.active(spec.symbol, 5).model_id, championId);
    store.close();
    store = new Store(path);
    assert.equal(store.active(spec.symbol, 5).model_id, championId);
    assert.equal(store.decisions(spec.symbol)[0].outcome.status, "screened");
    assert.equal(store.research(spec.symbol)[0].events[0].state, "rolled_back");
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("public stream reconnects and resubscribes without authentication", () => {
  const sockets = [], statuses = [], later = [];
  class Socket extends EventTarget {
    readyState = 0; sent = [];
    send(json) { this.sent.push(JSON.parse(json)); }
    open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  }
  const stream = new PublicFeed({ onState: (s) => statuses.push(s), onTrade() {},
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
    timers: { setInterval() {}, clearInterval() {}, setTimeout: (f) => later.push(f), clearTimeout() {} } });
  stream.start();
  stream.watch(["BTCUSD"]);
  sockets[0].open();
  assert.equal(sockets[0].sent[1].payload.channels[0].name, "trades");
  sockets[0].close();
  assert.match(statuses.at(-1), /Reconnecting/);
  later.shift()();
  sockets[1].open();
  assert.deepEqual(sockets[1].sent[1].payload.channels[0].symbols, ["BTCUSD"]);
  stream.stop();
  assert.equal(statuses.at(-1), "Stopped");
});

test("end-to-end mocked scan saves four independent research horizons and reconciles eligible outcomes", async () => {
  const store = new Store(":memory:");
  let now = epoch + 500 * 60 + 7;
  const bars = series(700);
  const delta = {
    async products() { return new Map([[spec.symbol, spec]]); },
    async tickers() { return [mkTicker(now, bars[Math.floor((now - epoch) / 60) - 1].close)]; },
    async candles(symbol, from, end) { return bars.filter((row) => row.time >= from && row.time + 60 <= end); },
    async funding() { return []; },
    async book() { return { buy: [{ price: 99.99, size: 2 }], sell: [{ price: 100.01, size: 2 }] }; },
    async trades() { return []; },
  };
  const engine = new Engine({ ...defaults, batch: 1 }, store, { delta, feed, clock: () => now });
  try {
    await engine.scan();
    const predictions = store.decisions(spec.symbol);
    assert.equal(predictions.length, 4);
    assert.deepEqual(predictions.map((item) => item.horizon), HORIZONS);
    assert.ok(predictions.every((item) => item.data.research && item.data.decision === "NO TRADE" && !item.model_id));
    const first = predictions[0];
    assert.equal(resolveDecision(first, [], {}), null);
    now += 62 * 60;
    await engine.scan();
    assert.ok(store.decisions(spec.symbol).filter((row) => row.outcome?.status === "resolved").length >= 4);
    const m = store.market(spec.symbol);
    assert.equal(m.scan_state.historyThrough % 60, 0);
  } finally { store.close(); }
});

test("HTTP serves thin integration and rejects all order routes and non-read methods", async () => {
  const store = new Store(":memory:");
  const engine = new Engine(defaults, store, { feed });
  const server = serve(store, engine).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    assert.match(await (await fetch(base + "/")).text(), /Algo Trading.*<\/button>[\s\S]*Stochastic Quant AI/);
    assert.match(await (await fetch(base + "/stochastic/")).text(), /Market scanner/);
    assert.match((await fetch(base + "/stochastic/app.mjs", { method: "HEAD" })).headers.get("content-type"), /javascript/);
    assert.equal((await fetch(base + "/api/stochastic/detail?symbol=?!")).status, 400);
    assert.equal((await fetch(base + "/api/stochastic/markets", { method: "POST" })).status, 405);
    assert.equal((await fetch(base + "/v2/orders")).status, 404);
    assert.equal((await fetch(base + "/api/stochastic/orders")).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
});

test("a computation worker returns forecast data without running the scanner loop", async () => {
  const f = features(series(WINDOW));
  const quote = ticker(mkTicker(f.featuresAt + 5, f.lastClose), f.featuresAt + 5);
  const input = { spec, f, quote, settings: defaults, starts: f.featuresAt + 60, models: {} };
  const [first] = await run("forecast", input);
  assert.deepEqual(first, evaluateMarket(input)[0]);
  assert.equal(first.decision, "NO TRADE");
});
