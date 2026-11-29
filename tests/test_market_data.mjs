import assert from "node:assert/strict";
import test from "node:test";
import { bucket, CandleBook, DAY, FRAMES, getCandles, getProducts, priceFormat,
  rateLimitRemaining, readCandle, shiftBucket } from "../web/market-data.mjs";

const utc = (year, month, day, hour = 0) => Date.UTC(year, month - 1, day, hour) / 1000;
const row = (time, values = [10, 15, 8, 12, 100]) => readCandle(time, ...values);

test("UTC alignment covers 8h, 12h, 3D, Monday weeks and actual calendar months", () => {
  const day = utc(2026, 11, 29);
  assert.equal(bucket(day + 9 * 3600, FRAMES["8h"]), day + 8 * 3600);
  assert.equal(bucket(day + 13 * 3600, FRAMES["12h"]), day + 12 * 3600);
  assert.equal(bucket(day, FRAMES["3D"]), Math.floor(day / (3 * DAY)) * 3 * DAY);
  assert.equal(bucket(day, FRAMES["1W"]), utc(2026, 11, 23));
  const month = FRAMES["1M"];
  assert.equal(bucket(utc(2024, 2, 29, 23), month), utc(2024, 2, 1));
  assert.equal(shiftBucket(utc(2024, 2, 1), month, 1), utc(2024, 3, 1));
  assert.equal(shiftBucket(utc(2026, 1, 1), month, -1), utc(2025, 12, 1));
});

test("aggregation orders and deduplicates source candles and does not fill empty intervals", () => {
  const frame = FRAMES["8h"], book = new CandleBook(frame);
  const first = utc(2026, 11, 29);
  const step = 4 * 3600;
  book.merge([row(first + step, [13, 18, 7, 14, 200]), row(first), row(first)], first, first + 6 * step, 0, first + 6 * step);
  const bar = { time: first, open: 10, high: 18, low: 7, close: 14, volume: 300 };
  assert.deepEqual(book.all(), [bar]);
  assert.deepEqual(book.at(first), bar);
  assert.equal(book.at(first + 2 * step), undefined);
  assert.equal(book.live(row(first + step, [13, 21, 6, 14.5, 250]), 401), true);
  assert.equal(book.live(row(first + step, [13, 200, 1, 50, 2]), 400), false);
  assert.deepEqual(book.all(), [{ ...bar, high: 21, low: 6, close: 14.5, volume: 350 }]);
});

test("partial aggregates await historical coverage and preserve missing volume", () => {
  const month = FRAMES["1M"], book = new CandleBook(month);
  const begin = utc(2024, 2, 1), end = utc(2024, 2, 29);
  book.live(row(end, [12, 14, 10, 13, null]), 10);
  assert.deepEqual(book.all(), []);
  assert.equal(book.at(begin), undefined);
  book.merge([row(begin)], begin, end, 1, end);
  assert.deepEqual(book.at(begin), { time: begin, open: 10, high: 15, low: 8, close: 13, volume: null });
});

test("a late REST response cannot overwrite a socket update that arrived in flight", () => {
  const t = utc(2026, 11, 29), book = new CandleBook(FRAMES["1m"]);
  const revision = book.revision;
  book.live(row(t, [10, 16, 9, 13, 125]), 403);
  book.merge([row(t)], t, t + 20, revision, t + 20);
  assert.equal(book.at(t).volume, 125);
  book.merge([row(t)], t, t + 30, book.revision, t + 30);
  assert.equal(book.at(t).close, 13);
  book.merge([row(t)], t, t + 70, book.revision, t + 70);
  assert.equal(book.at(t).close, 12);
});

test("price precision uses the instrument tick even for small increments", () => {
  assert.deepEqual(priceFormat("0.00000001"), { type: "price", minMove: 1e-8, precision: 8 });
  assert.deepEqual(priceFormat("0.5"), { type: "price", minMove: 0.5, precision: 1 });
  assert.equal(priceFormat(0, 0.00435).precision, 5);
});

test("Delta cursor pagination preserves all live types and rejects expired rows", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const { searchParams } = new URL(url);
    calls.push(searchParams.get("after"));
    const next = calls.length === 1 ? "second=+page" : null;
    const result = calls.length === 1 ?
      [{ symbol: "BTCUSD", state: "live", contract_type: "perpetual_futures", underlying_asset: { name: "Bitcoin" } },
        { symbol: "OLD", state: "expired" }] :
      [{ symbol: "BTC_INR", state: "live", contract_type: "spot" }, { symbol: "P-XAUT", state: "live", contract_type: "put_options" }];
    return Response.json({ success: true, result, meta: { after: next } });
  });
  const catalog = await getProducts();
  assert.deepEqual(calls, [null, "second=+page"]);
  assert.deepEqual([...catalog.keys()], ["BTCUSD", "BTC_INR", "P-XAUT"]);
  assert.equal(catalog.get("BTCUSD").name, "Bitcoin perpetual");
});

test("history paging uses disjoint ranges and honors the shared 429 cooldown", async (t) => {
  const now = utc(2026, 11, 29), requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const query = new URL(url).searchParams;
    requests.push([+query.get("start"), +query.get("end"), query.get("resolution")]);
    if (requests.length === 3) return new Response("", { status: 429, headers: { "X-Rate-Limit-Reset": "1500" } });
    return Response.json({ success: true, result: [row(+query.get("start")), row(+query.get("start"))] });
  });
  const rows = await getCandles("BTCUSD", FRAMES["1m"], now, now + 1050 * 60);
  assert.equal(rows.length, 2);
  assert.equal(requests[0][0], requests[1][1] + 1);
  assert.ok(requests.every(([start, end, res]) => end - start < 1000 * 60 && res === "1m"));
  await assert.rejects(getCandles("BTCUSD", FRAMES["1m"], now, now + 60), /rate limit/);
  assert.ok(rateLimitRemaining() > 1000);
  await assert.rejects(getCandles("BTCUSD", FRAMES["1m"], now, now + 60), /rate limit/);
  assert.equal(requests.length, 3);
});
