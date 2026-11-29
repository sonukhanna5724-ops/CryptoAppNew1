import { PointFigureEngine } from "./point-figure.mjs";
import { RenkoEngine } from "./renko.mjs";

export function heikinAshi(bar, previous) {
  const close = (bar.open + bar.high + bar.low + bar.close) / 4;
  const open = previous ? (previous.open + previous.close) / 2 : (bar.open + bar.close) / 2;
  return { ...bar, open, close, high: Math.max(bar.high, open, close), low: Math.min(bar.low, open, close) };
}

function samePrices(a, b) {
  return a.time === b.time && a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close;
}

// Reconcile verified REST history after an explicit backfill or a late missing source row.
export class EventProjection {
  bars = [];
  version = -1;
  error = "";

  constructor(type, settings) {
    this.type = type;
    this.settings = settings;
    this.engine = this.createEngine();
  }

  createEngine() {
    return this.type === "renko" ? new RenkoEngine(this.settings) : new PointFigureEngine(this.settings);
  }

  get records() {
    return this.type === "renko" ? this.engine.bricks : this.engine.columns;
  }

  sync(book) {
    if (this.version === book.closedRevision) return { changed: false, reset: false, from: this.records.length };
    this.version = book.closedRevision;
    const incoming = book.closedBars();
    // Keep the anchor fixed as new candles arrive. An earlier-history fetch can change it.
    const reset = incoming.length < this.bars.length || !this.bars.every((bar, index) => samePrices(bar, incoming[index]));
    const count = this.records.length;
    if (reset) {
      this.engine = this.createEngine();
      this.bars = [];
      this.error = "";
    }
    let changed = reset;
    for (let i = this.bars.length; !this.error && i < incoming.length; i++) {
      if (i >= this.settings.maxBars) {
        this.error = "Source candle limit reached. Increase the limit in chart settings.";
        break;
      }
      try {
        changed = this.engine.advance(incoming[i]) || changed;
        this.bars.push(incoming[i]);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        this.error = error.message;
      }
    }
    // A Point & Figure extension can update the last existing column in place.
    const from = reset ? 0 : this.type === "renko" ? count : Math.max(0, count - 1);
    return { changed, reset, from };
  }
}
