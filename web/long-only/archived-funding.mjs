import { minuteHistory } from "../algo/data.mjs";
import { ratesFor } from "./data.mjs";
import { pendingFundingTimes, reconcileArchivedTradeFunding, sample } from "./portfolio.mjs";
import { storageFor } from "./store.mjs";
import { sideName } from "./strategy.mjs";

// Stay below Delta's 4,000-row candle limit when fetching the minute closing prices.
const WINDOW = 48 * 3600;

export function checkArchivedFunding(id, direction) {
  const store = storageFor(direction);
  const side = sideName(direction);
  const key = "cryptoapp-" + side.toLowerCase() + "-only-archived-funding:" + id;
  return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("Another tab is checking funding for this session.");
    const book = await store.read("runs", id);
    if (!book || book.mode !== "Paper" || (book.direction ?? 1) !== direction) throw new Error(side + " Only paper archive unavailable.");
    const signal = AbortSignal.timeout(20000);
    let changed = false, failed = false;
    for (const trade of book.trades) {
      if (signal.aborted) break;
      const pending = pendingFundingTimes(trade);
      let first = 0;
      while (first < pending.length && !signal.aborted) {
        const start = pending[first];
        let last = first + 1;
        while (last < pending.length && pending[last] < start + WINDOW) last++;
        const intervals = pending.slice(first, last);
        first = last;
        try {
          const rates = await ratesFor(trade.spec, start, intervals.at(-1), signal);
          const published = intervals.filter((at) => rates.has(at));
          if (!published.length) continue;
          const marks = await minuteHistory(trade.spec, published[0] - 60, published.at(-1), signal);
          const observations = new Map(marks.map((bar) => [bar.time + 60, { rate: rates.get(bar.time + 60), mark: bar.close }]));
          changed = reconcileArchivedTradeFunding(book, trade, observations) || changed;
        } catch {
          failed = true;
        }
      }
    }
    if (changed) {
      sample(book, book.end ?? book.lastExit);
      await store.write("runs", id, book);
    }
    return { book, incompleteCheck: failed || signal.aborted };
  });
}
