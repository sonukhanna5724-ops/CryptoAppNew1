import assert from "node:assert/strict";
import test from "node:test";
import { features, stamp, sample, randomFor, readPart } from "../web/kronos/browser-model.mjs";
import { contiguous, summarize, validated } from "../web/kronos/browser-research.mjs";

function bar(time, close = 100) {
  return { time, open: 100, close, low: 95, high: 110, volume: 10 };
}

test("browser inputs reject forming candles and conflicting duplicates, while preserving gaps", () => {
  const candles = validated([bar(180), bar(300), bar(120), bar(180, 101), bar(120), bar(240)], 120, 300, 60);
  assert.deepEqual(candles.map((row) => row.time), [120, 240]);
  assert.equal(contiguous(candles, 120, 300, 60), false);
  assert.equal(contiguous(validated([bar(240), bar(180), bar(120)], 120, 300, 60), 120, 300, 60), true);
});

test("browser features use only input candles and calendar fields use UTC", () => {
  const first = bar(0), second = bar(60, 104);
  const a = features([first, second]);
  assert.deepEqual([...a.values.slice(0, 3)], [0, 0, 0]);
  assert.ok(Math.abs(a.values[3] + 1) < 1e-5);
  assert.ok(Math.abs(a.values[9] - 1) < 1e-5);
  assert.deepEqual(stamp(Date.UTC(2026, 10, 30, 23, 42) / 1000), [42, 23, 0, 30, 11]);
});

test("top-p includes the crossing token and produces repeatable draws", () => {
  const scores = [Math.log(.49), Math.log(.35), Math.log(.11), Math.log(.05)];
  assert.equal(sample(scores, () => .9999), 2);
  const a = randomFor("BTCUSD:1"), b = randomFor("BTCUSD:1");
  assert.deepEqual(Array.from({ length: 16 }, a), Array.from({ length: 16 }, b));
});

test("terminal return distribution preserves flat mass and never manufactures a probability", () => {
  const result = summarize([105, 97, 100, 100].map((close) => [[100, 105, 95, 100], [100, 110, 90, close]]), 100, 120, 60);
  assert.equal(result.upSample + result.downSample + result.flatSample, 1);
  assert.deepEqual([result.upSample, result.downSample, result.flatSample], [.25, .25, .50]);
  assert.equal("calibrated" in result, false);
  assert.equal(result.forecast.length, 2);
  assert.ok(result.forecast[1].q90 > result.forecast[1].q10);
  assert.throws(() => summarize([[[0, 1, 1, 1], [1, 1, 1, 1]]], 100, 120, 60), /invalid sampled price/);
});

test("the download reports progress within a model chunk and rejects a short transfer", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
      controller.enqueue(Uint8Array.of(3));
      controller.close();
    },
  })));
  const observed = [];
  const content = await readPart({ file: "first.0.bin", size: 3 }, undefined, (bytes) => observed.push(bytes));
  assert.deepEqual([...content], [1, 2, 3]);
  assert.deepEqual(observed, [2, 3]);
  await assert.rejects(readPart({ file: "first.0.bin", size: 4 }, undefined, () => {}), /incomplete/);
});
