export const PERCENT_PRESETS = [0.05, 0.10, 0.15, 0.20, 0.25, 0.50, 0.75, 1, 1.5, 2, 3, 5];

export function chartDefaults(type) {
  return {
    mode: "percent", percent: 1, fixed: 10, atr: 1,
    reversal: type === "renko" ? 2 : 3,
    method: "close", up: "#087f6d", down: "#ca3445", provisional: false, grid: true,
    maxBars: 2000, maxUnits: 10000,
  };
}

// Remove arithmetic noise at an integer threshold while retaining genuine off-grid moves.
function snapIndex(value) {
  const nearest = Math.round(value);
  return Math.abs(value - nearest) <= 1e-8 + 4 * Number.EPSILON * Math.abs(value) ? nearest : value;
}

export function roundToTick(value, tick) {
  if (!(tick > 0) || !Number.isFinite(tick)) return value;
  return Number((Math.round(snapIndex(2 * value / tick) / 2) * tick).toPrecision(15));
}

export function validateChartSettings(type, settings, tick) {
  const { mode, percent, fixed, atr, reversal, method, up, down, maxBars, maxUnits } = settings;
  if (!["percent", "fixed", ...(type === "renko" ? ["atr"] : [])].includes(mode)) return "Select a sizing method.";
  if (mode === "percent" && !(percent >= 0.01 && percent <= 50)) return "Enter a percentage from 0.01 to 50.";
  if (mode === "fixed" && !(Number.isFinite(fixed) && fixed > 0)) return "Enter a positive absolute size.";
  if (mode === "fixed" && tick > 0 && (fixed < tick || Math.abs(roundToTick(fixed, tick) - fixed) > tick * 1e-7)) {
    return `Absolute size must be a multiple of the exchange tick (${tick}).`;
  }
  if (mode === "atr" && !(atr >= 0.1 && atr <= 20)) return "Enter an ATR multiplier from 0.1 to 20.";
  if (!Number.isInteger(reversal) || reversal < 1 || reversal > 100) return "Enter a reversal from 1 to 100 whole boxes or bricks.";
  if (!["close", "high-low"].includes(method)) return "Select Close Only or High–Low.";
  if (![up, down].every((color) => /^#[\da-f]{6}$/i.test(color))) return "Set both chart colors.";
  if (!Number.isInteger(maxBars) || maxBars < 200 || maxBars > 10000) return "Use a candle limit from 200 to 10,000.";
  if (!Number.isInteger(maxUnits) || maxUnits < 500 || maxUnits > 25000) return "Use a brick or box limit from 500 to 25,000.";
  return "";
}

export class PriceGrid {
  constructor(anchor, mode, size) {
    if (mode !== "percent" && mode !== "fixed") throw new RangeError("Unknown price-grid method.");
    if (!(Number.isFinite(anchor) && anchor > 0 && Number.isFinite(size) && size > 0)) {
      throw new RangeError("The grid needs a positive reference price and size.");
    }
    if (mode === "fixed" && size / anchor < 1e-8) throw new RangeError("Absolute size is too small for this market price.");
    this.anchor = anchor;
    this.fixed = mode === "fixed" ? size : null;
    this.logStep = this.fixed === null ? Math.log1p(size / 100) : null;
  }

  level(index) {
    return this.fixed === null ? this.anchor * Math.exp(index * this.logStep) : this.anchor + index * this.fixed;
  }

  index(price) {
    if (!(Number.isFinite(price) && price > 0)) throw new RangeError("This chart requires positive source prices.");
    const value = this.fixed === null ? Math.log(price / this.anchor) / this.logStep : (price - this.anchor) / this.fixed;
    if (!Number.isFinite(value) || Math.abs(value) >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError("Price is outside the grid's numeric range.");
    }
    return snapIndex(value);
  }
}

export class GridSeed {
  count = 0;
  totalRange = 0;
  previousClose = null;
  grid = null;

  constructor(settings) {
    this.settings = settings;
  }

  consume(candle) {
    const { mode, percent, fixed, atr } = this.settings;
    if (mode !== "atr") {
      this.grid = new PriceGrid(candle.close, mode, mode === "fixed" ? fixed : percent);
      return;
    }
    this.totalRange += this.previousClose === null ? candle.high - candle.low :
      Math.max(candle.high - candle.low, Math.abs(candle.high - this.previousClose), Math.abs(candle.low - this.previousClose));
    this.previousClose = candle.close;
    if (++this.count === 14) {
      this.grid = new PriceGrid(candle.close, "fixed", this.totalRange / 14 * atr);
    }
  }
}

export function validSource(candle) {
  const { time, open, high, low, close } = candle;
  return Number.isSafeInteger(time) && [open, high, low, close].every((value) => Number.isFinite(value) && value > 0) &&
    high >= Math.max(open, close) && low <= Math.min(open, close);
}

// Once a direction exists, process only continuation or only reversal for one bar.
// On the seed grid a two-sided high/low crossing must have a qualifying close to pick a side.
export function planMove(grid, candle, end, direction, { method, reversal }) {
  const highLow = method === "high-low";
  const top = Math.floor(grid.index(highLow ? candle.high : candle.close));
  const bottom = Math.ceil(grid.index(highLow ? candle.low : candle.close));
  if (!direction) {
    if (top > end && bottom < end) {
      const close = grid.index(candle.close);
      if (close >= end + 1) return { direction: 1, end: top };
      if (close <= end - 1) return { direction: -1, end: bottom };
      return null;
    }
    if (top > end) return { direction: 1, end: top };
    return bottom < end ? { direction: -1, end: bottom } : null;
  }
  const forward = direction === 1 ? top : bottom;
  const reverse = direction === 1 ? bottom : top;
  if ((forward - end) * direction >= 1) return { direction, end: forward };
  return (end - reverse) * direction >= reversal ? { direction: -direction, end: reverse } : null;
}
