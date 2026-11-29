import assert from "node:assert/strict";
import test from "node:test";

import { EventProjection, heikinAshi } from "../web/chart-projections.mjs";
import { CandleBook, FRAMES, DAY } from "../web/market-data.mjs";
import { PointFigureEngine } from "../web/point-figure.mjs";
import { PriceGrid, chartDefaults, roundToTick, validateChartSettings } from "../web/price-grid.mjs";
import { RenkoEngine } from "../web/renko.mjs";
import { eventIndex, eventRow } from "../web/event-series.mjs";

const candle = (time, close, high = close, low = close) => ({ time, open: close, high, low, close, volume: 5 });
const fixed = (type, options) => ({ ...chartDefaults(type), mode: "fixed", fixed: 10, ...options });
const levels = (engine) => engine.bricks.map(({ open, close }) => [open, close]);
const boxes = (engine) => engine.columns.map(({ direction, boxes }) => [direction, boxes.map(({ price }) => price)]);
const feed = (engine, prices) => prices.forEach((price, i) => engine.advance(candle((i + 1) * 60, price)));

test("Heikin Ashi uses the initial raw open/close midpoint and the previous synthetic open/close thereafter", () => {
  const source = { time: 60, open: 100, high: 115, low: 95, close: 110, volume: 5 };
  const first = heikinAshi(source);
  assert.deepEqual(first, { ...source, open: 105, close: 105 });
  const second = heikinAshi(candle(120, 120, 125, 119), first);
  assert.deepEqual(second, { time: 120, open: 105, close: 121, low: 105, high: 125, volume: 5 });
  assert.equal(source.open, 100);
});

test("logarithmic grid uses the input anchor, compounds symmetrically by index and grows absolute intervals", () => {
  const grid = new PriceGrid(123.5, "percent", 1);
  assert.equal(grid.level(0), 123.5);
  assert.ok(Math.abs(grid.level(2) - 123.5 * 1.01 ** 2) < 1e-12);
  assert.ok(Math.abs(grid.level(-2) - 123.5 / 1.01 ** 2) < 1e-12);
  assert.ok(grid.level(2) - grid.level(1) > grid.level(1) - grid.level(0));
  for (const index of [-700, -2, -1, 0, 1, 2, 700]) assert.equal(grid.index(grid.level(index)), index);
  const fine = new PriceGrid(0.000014, "percent", 0.05);
  assert.equal(fine.index(fine.level(2475)), 2475);
  assert.ok(fine.index(fine.level(1) * (1 - 1e-9)) < 1);
});

test("decimal tick rounding protects fixed-size settings without rounding geometric trigger levels", () => {
  assert.equal(roundToTick(0.1 + 0.2, 0.01), 0.3);
  assert.equal(roundToTick(102.27, 0.5), 102.5);
  assert.equal(roundToTick(0.15, 0.1), 0.2);
  assert.equal(validateChartSettings("renko", fixed("renko", { fixed: 0.25 }), 0.05), "");
  assert.match(validateChartSettings("renko", fixed("renko", { fixed: 0.25 }), 0.1), /exchange tick/);
  assert.match(validateChartSettings("renko", { ...chartDefaults("renko"), percent: 0.0001 }), /0.01/);
  assert.match(validateChartSettings("point-figure", { ...chartDefaults("point-figure"), reversal: 2.5 }), /whole/);
  const grid = new PriceGrid(20.5, "percent", 0.25);
  assert.notEqual(grid.level(1), roundToTick(grid.level(1), 0.5));
});

test("fixed Renko follows the specified continuation and two-brick reversal examples", () => {
  const options = fixed("renko");
  const rising = new RenkoEngine(options);
  feed(rising, [100, 110, 120]);
  assert.deepEqual(levels(rising), [[100, 110], [110, 120]]);
  const reversal = new RenkoEngine(options);
  feed(reversal, [100, 110, 100]);
  assert.deepEqual(levels(reversal), [[100, 110]]);
  reversal.advance(candle(240, 90));
  assert.deepEqual(levels(reversal), [[100, 110], [100, 90]]);
});

test("fixed P&F follows the specified extension and three-box reversal examples", () => {
  const options = fixed("point-figure");
  const rising = new PointFigureEngine(options);
  feed(rising, [100, 110, 120]);
  assert.deepEqual(boxes(rising), [[1, [110, 120]]]);
  const reversal = new PointFigureEngine(options);
  feed(reversal, [100, 110, 90]);
  assert.deepEqual(boxes(reversal), [[1, [110]]]);
  reversal.advance(candle(240, 80));
  assert.deepEqual(boxes(reversal), [[1, [110]], [-1, [100, 90, 80]]]);
  assert.equal(reversal.columns[1].startTime, 240);
  assert.equal(reversal.columns[1].endTime, 240);
});

test("geometric Renko and P&F trigger at the exact index with configurable reversal", () => {
  const renko = new RenkoEngine({ ...chartDefaults("renko"), percent: 0.25, reversal: 3 });
  const pnf = new PointFigureEngine({ ...chartDefaults("point-figure"), percent: 0.25, reversal: 2 });
  for (const engine of [renko, pnf]) {
    engine.advance(candle(60, 87.75));
    const price = (i) => engine.grid.level(i);
    engine.advance(candle(120, price(1)));
    engine.advance(candle(180, price(2)));
    engine.advance(candle(240, price(1)));
    engine.advance(candle(300, price(0)));
    engine.advance(candle(360, price(-1)));
  }
  assert.deepEqual(renko.bricks.map((brick) => [brick.openIndex, brick.closeIndex]), [[0, 1], [1, 2], [0, -1]]);
  assert.deepEqual(pnf.columns.map((column) => column.boxes.map((box) => box.index)), [[1, 2], [1, 0, -1]]);
});

test("one-brick and one-box reversals move from the last grid level to the next", () => {
  const renko = new RenkoEngine(fixed("renko", { reversal: 1 }));
  const pnf = new PointFigureEngine(fixed("point-figure", { reversal: 1 }));
  for (const engine of [renko, pnf]) feed(engine, [103, 113, 103, 113]);
  assert.deepEqual(levels(renko), [[103, 113], [113, 103], [103, 113]]);
  assert.deepEqual(boxes(pnf), [[1, [113]], [-1, [103]], [1, [113]]]);
});

test("High–Low gives continuation precedence in both directions and ignores two-sided seeds with no qualifying close", () => {
  const bars = [candle(60, 100), candle(120, 100, 130, 70), candle(180, 110), candle(240, 100, 130, 70),
    candle(300, 100, 135, 70), candle(360, 110, 150, 50), candle(420, 100, 80, 80)];
  // The final malformed candle is ignored. The high and low in each valid bar are never sequenced.
  for (const [Engine, type] of [[RenkoEngine, "renko"], [PointFigureEngine, "point-figure"]]) {
    const engine = new Engine(fixed(type, { method: "high-low" }));
    bars.forEach((bar) => engine.advance(bar));
    assert.equal(engine.end, -5);
    assert.equal(engine.lastTime, 360);
    assert.equal(type === "renko" ? engine.bricks.at(-1).direction : engine.columns.length, type === "renko" ? -1 : 2);
  }
  const close = new RenkoEngine(fixed("renko"));
  bars.slice(0, 4).forEach((bar) => close.advance(bar));
  assert.deepEqual(levels(close), [[100, 110]]);
});

test("multiple bricks and boxes share a source timestamp and event slots remain unique", () => {
  const renko = new RenkoEngine(fixed("renko"));
  const pnf = new PointFigureEngine(fixed("point-figure"));
  for (const engine of [renko, pnf]) feed(engine, [100, 180, 70]);
  assert.equal(renko.bricks.length, 18);
  assert.equal(renko.bricks.filter((brick) => brick.sourceTime === 120).length, 8);
  assert.equal(pnf.columns.length, 2);
  assert.equal(pnf.columns[1].boxes.length, 11);
  assert.ok(pnf.columns[1].boxes.every((box) => box.sourceTime === 180));
  assert.equal(new Set(renko.bricks.map((brick, i) => eventRow("renko", brick, i).time)).size, 18);
  assert.equal(eventIndex(eventRow("point-figure", pnf.columns[1], 1).time), 1);
});

test("large moves hit the configured bound atomically and duplicate or out-of-order candles are ignored", () => {
  const renko = new RenkoEngine(fixed("renko", { maxUnits: 500 }));
  const pnf = new PointFigureEngine(fixed("point-figure", { maxUnits: 500 }));
  for (const engine of [renko, pnf]) {
    feed(engine, [100, 110]);
    const before = structuredClone(engine.bricks ?? engine.columns);
    assert.throws(() => engine.advance(candle(180, 1_000_000)), /limit/);
    assert.equal(engine.advance(candle(120, 120)), false);
    assert.equal(engine.advance(candle(90, 120)), false);
    assert.deepEqual(engine.bricks ?? engine.columns, before);
  }
});

test("ATR Renko selects its constant size from the first 14 completed ranges", () => {
  const engine = new RenkoEngine({ ...chartDefaults("renko"), mode: "atr", atr: 1.5 });
  for (let i = 1; i <= 13; i++) engine.advance(candle(i * 60, 100, 105, 95));
  assert.equal(engine.grid, null);
  engine.advance(candle(840, 100, 105, 95));
  assert.equal(engine.grid.fixed, 15);
  assert.equal(engine.grid.anchor, 100);
  engine.advance(candle(900, 130, 160, 80));
  assert.deepEqual(levels(engine), [[100, 115], [115, 130]]);
});

test("provisional Renko computes a candidate without modifying any confirmed engine state", () => {
  const engine = new RenkoEngine(fixed("renko"));
  feed(engine, [100, 120]);
  const confirmed = structuredClone(engine.bricks);
  const preview = engine.provisional(candle(180, 90));
  assert.deepEqual([preview.open, preview.close, preview.provisional], [110, 100, true]);
  assert.deepEqual(engine.bricks, confirmed);
  engine.advance(candle(180, 115));
  assert.deepEqual(engine.bricks, confirmed);
});

test("closed candle ingestion ignores partial REST, live events, and routine corrections to verified rows", () => {
  const book = new CandleBook(FRAMES["1m"]);
  book.merge([candle(60, 100), candle(120, 115)], 60, 155, 0, 155);
  assert.deepEqual(book.closedBars().map((row) => row.time), [60]);
  book.live(candle(120, 130), 175000000);
  book.merge([candle(120, 125)], 60, 179, 0, 190);
  assert.equal(book.closedBars().length, 1);
  book.merge([candle(60, 99), candle(120, 140)], 60, 185, book.revision, 185);
  assert.deepEqual(book.closedBars().map((row) => row.close), [100, 140]);
});

test("aggregates wait for the UTC closing boundary and never fill missing source rows", () => {
  const frame = FRAMES["3D"];
  const book = new CandleBook(frame);
  const start = 9 * DAY;
  book.merge([candle(start, 100), candle(start + 2 * DAY, 120)], start, start + 3 * DAY - 1, 0, start + 3 * DAY);
  assert.deepEqual(book.closedBars(), []);
  book.merge([candle(start + 2 * DAY, 120)], start + 2 * DAY, start + 3 * DAY, 0, start + 3 * DAY);
  assert.deepEqual(book.closedBars(), [{ time: start, open: 100, close: 120, high: 120, low: 100, volume: 10 }]);
});

test("incremental processing after a stream gap and REST recovery matches full historical replay", () => {
  const series = [100, 130, 110, 90, 120, 150, 110, 100].map((price, i) => candle((i + 1) * 60, price));
  for (const type of ["renko", "point-figure"]) {
    const book = new CandleBook(FRAMES["1m"]);
    const active = new EventProjection(type, fixed(type));
    for (let i = 0; i < series.length; i++) {
      if (i === 4) continue;
      const candle = series[i];
      // Recover a missed interval from REST before confirming the latest close.
      book.live(candle, candle.time * 1_000_000);
      active.sync(book);
      book.merge(i === 5 ? [series[i - 1], candle] : [candle], 60, candle.time + 60, book.revision, candle.time + 60);
      active.sync(book);
    }
    const all = new CandleBook(FRAMES["1m"]);
    all.merge(series, 60, 600, 0, 600);
    const replay = new EventProjection(type, fixed(type));
    replay.sync(all);
    assert.deepEqual(active.records, replay.records);
  }
});

test("explicit earlier history reanchors and produces the same results as replaying all verified history", () => {
  const bars = [90, 100, 120, 90].map((price, i) => candle(60 * (i + 1), price));
  const book = new CandleBook(FRAMES["1m"]);
  const settings = fixed("renko");
  const paged = new EventProjection("renko", settings);
  book.merge(bars.slice(1), 120, 300, 0, 300);
  paged.sync(book);
  assert.equal(paged.engine.grid.anchor, 100);
  book.merge(bars.slice(0, 1), 60, 119, 0, 300, 300);
  // The earlier request stops just before the prior page. Its candle becomes verified
  // by coverage extending across its close, independent of the next page's inclusive start.
  paged.sync(book);
  assert.equal(paged.engine.grid.anchor, 90);
  const full = new CandleBook(FRAMES["1m"]);
  full.merge(bars, 60, 300, 0, 300);
  const replay = new EventProjection("renko", settings);
  replay.sync(full);
  assert.deepEqual(paged.records, replay.records);
});

test("the published Definedge Renko exercise matches on its 100 seed grid and differs on an unrounded seed", () => {
  const prices = [99.15, 110.20, 117.05, 110.50, 121.85, 107, 124, 99.90, 120.80];
  const example = new RenkoEngine(fixed("renko"));
  feed(example, [roundToTick(prices[0], 10), ...prices.slice(1)]);
  assert.deepEqual(levels(example), [[100, 110], [110, 120], [110, 100], [110, 120]]);
  const app = new RenkoEngine(fixed("renko"));
  feed(app, prices);
  assert.deepEqual(app.bricks.map(({ sourceTime }) => sourceTime), [120, 300]);
  assert.equal(app.grid.anchor, 99.15);
});

test("the first Definedge 10 × 3 Point & Figure construction example matches continuation and reversal", () => {
  const engine = new PointFigureEngine(fixed("point-figure"));
  feed(engine, [2300, 2339.65, 2359.30, 2336.55, 2302.65, 2320.25, 2412.55]);
  assert.deepEqual(boxes(engine).slice(0, 2), [[1, [2310, 2320, 2330, 2340, 2350]], [-1, [2340, 2330, 2320, 2310]]]);
  assert.equal(engine.columns[2].boxes[0].price, 2320);
  assert.equal(engine.columns[2].boxes.at(-1).price, 2410);
});
