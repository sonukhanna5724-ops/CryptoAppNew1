const REST = "https://api.india.delta.exchange/v2";
export const SOCKET = "wss://public-socket.india.delta.exchange/";
export const DAY = 86_400;

const SOURCE_SECONDS = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "2h": 7200, "4h": 14_400, "6h": 21_600, "1d": DAY, "1w": 7 * DAY,
};

export const sourceStep = (frame) => SOURCE_SECONDS[frame.source];

const native = (source, count) => ({ source, count, seconds: SOURCE_SECONDS[source] });
export const FRAMES = {
  "1m": native("1m", 120), "3m": native("3m", 100), "5m": native("5m", 72),
  "15m": native("15m", 72), "30m": native("30m", 96),
  "1h": native("1h", 72), "2h": native("2h", 96), "4h": native("4h", 96), "6h": native("6h", 96),
  "8h": { source: "4h", seconds: 8 * 3600, count: 90, aggregate: true },
  "12h": { source: "6h", seconds: 12 * 3600, count: 90, aggregate: true },
  "1D": native("1d", 100),
  "3D": { source: "1d", seconds: 3 * DAY, count: 90, aggregate: true },
  "1W": { ...native("1w", 104), offset: 4 * DAY },
  "1M": { source: "1d", month: true, count: 24, aggregate: true },
};

export function bucket(time, frame) {
  if (frame.month) {
    const date = new Date(time * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  }
  const offset = frame.offset ?? 0;
  return Math.floor((time - offset) / frame.seconds) * frame.seconds + offset;
}

export function shiftBucket(time, frame, count) {
  if (frame.month) {
    const date = new Date(time * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1) / 1000;
  }
  return time + count * frame.seconds;
}

export function number(value) {
  return value == null || value === "" ? NaN : Number(value);
}

export function readCandle(time, open, high, low, close, size) {
  const [o, h, l, c, v] = [open, high, low, close, size].map(number);
  if (!Number.isInteger(time) || time <= 0 || ![o, h, l, c].every(Number.isFinite)) return null;
  return { time, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : null };
}

function combine(previous, next, time) {
  if (!previous) return { ...next, time };
  return {
    time, open: previous.open, close: next.close,
    high: Math.max(previous.high, next.high), low: Math.min(previous.low, next.low),
    volume: previous.volume === null || next.volume === null ? null : previous.volume + next.volume,
  };
}

export class CandleBook {
  rows = new Map();
  revision = 0;
  closedSources = new Map();
  closedRevision = 0;
  closedThrough = -Infinity;
  coveredFrom = null;
  checkedThrough = null;

  constructor(frame) {
    this.frame = frame;
  }

  merge(rows, from, to, revision, now, requestedAt = to) {
    const step = SOURCE_SECONDS[this.frame.source];
    // The response can describe a forming candle. An elapsed wall clock alone
    // does not turn a partial REST or streamed snapshot into a confirmed close.
    const observedAt = Math.min(requestedAt, now);
    const verifiedThrough = Math.min(to + 1, observedAt);
    const closedBucket = Number.isFinite(this.closedThrough) ? bucket(this.closedThrough, this.frame) : null;
    const previousFrom = this.coveredFrom;
    let changed = false;
    for (const row of rows) {
      if (row.time + step <= observedAt && !this.closedSources.has(row.time)) {
        this.closedSources.set(row.time, row);
        changed = true;
      }
      const previous = this.rows.get(row.time);
      if (previous?.revision > revision) continue;
      // A REST snapshot can lag the stream for the currently forming source candle.
      if (previous?.updated && row.time + step > now && (previous.candle.volume ?? -1) > (row.volume ?? -1)) continue;
      this.rows.set(row.time, { candle: row, updated: previous?.updated, revision: previous?.revision });
    }
    this.coveredFrom = Math.min(this.coveredFrom ?? from, from);
    this.checkedThrough = Math.max(this.checkedThrough ?? to, to);
    this.closedThrough = Math.max(this.closedThrough, verifiedThrough);
    if (changed || previousFrom !== this.coveredFrom || closedBucket !== bucket(this.closedThrough, this.frame)) {
      this.closedRevision++;
    }
  }

  closedBars() {
    const rows = [...this.closedSources.values()].sort((a, b) => a.time - b.time);
    if (!this.frame.aggregate) return rows;
    const bars = new Map();
    for (const row of rows) {
      const time = bucket(row.time, this.frame);
      if (time < this.coveredFrom || shiftBucket(time, this.frame, 1) > this.closedThrough) continue;
      bars.set(time, combine(bars.get(time), row, time));
    }
    return [...bars.values()];
  }

  live(candle, updated) {
    if (!updated || updated <= (this.rows.get(candle.time)?.updated ?? 0)) return false;
    this.rows.set(candle.time, { candle, updated, revision: ++this.revision });
    return true;
  }

  all() {
    const rows = [...this.rows.values()].map(({ candle }) => candle).sort((a, b) => a.time - b.time);
    if (!this.frame.aggregate) return rows;
    const bars = new Map();
    for (const row of rows) {
      const time = bucket(row.time, this.frame);
      // Show a group only when the source history has been requested back to its opening boundary.
      if (this.coveredFrom === null || time < this.coveredFrom) continue;
      bars.set(time, combine(bars.get(time), row, time));
    }
    return [...bars.values()];
  }

  at(time) {
    if (!this.frame.aggregate) return this.rows.get(time)?.candle;
    if (this.coveredFrom === null || time < this.coveredFrom) return undefined;
    let bar;
    const end = shiftBucket(time, this.frame, 1);
    for (let t = time; t < end; t += SOURCE_SECONDS[this.frame.source]) {
      const candle = this.rows.get(t)?.candle;
      if (candle) bar = combine(bar, candle, time);
    }
    return bar;
  }

}

let nextRequestAt = 0;
let rateLimitedUntil = 0;
export function rateLimitRemaining() {
  return Math.max(0, rateLimitedUntil - Date.now());
}

async function request(path, params, signal) {
  while (nextRequestAt > Date.now()) {
    if (signal?.aborted) throw signal.reason;
    await new Promise((resolve) => setTimeout(resolve, nextRequestAt - Date.now()));
  }
  if (signal?.aborted) throw signal.reason;
  if (rateLimitRemaining()) throw new Error("Delta rate limit reached. Retrying after the cooldown.");
  nextRequestAt = Date.now() + 150;
  const timeout = AbortSignal.timeout(12_000);
  const query = params ? "?" + new URLSearchParams(params) : "";
  const response = await fetch(REST + path + query, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: "no-store",
  });
  if (response.status === 429) {
    const reset = number(response.headers.get("X-Rate-Limit-Reset"));
    const retryAfter = response.headers.get("Retry-After");
    const retrySeconds = number(retryAfter);
    const delays = [reset, retrySeconds * 1000, Date.parse(retryAfter) - Date.now()]
      .filter((ms) => Number.isFinite(ms) && ms > 0);
    rateLimitedUntil = Date.now() + Math.max(1000, ...(delays.length ? delays : [60_000]));
    throw new Error("Delta rate limit reached. Retrying after the cooldown.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    const code = data.error?.code;
    throw new Error(code ? `Delta API: ${code}` : `Delta API: HTTP ${response.status}`);
  }
  return data;
}

export async function getCandles(symbol, frame, from, to, signal) {
  const rows = new Map();
  // Use a conservative page size below the exchange's documented 2,000-candle limit.
  const width = 1000 * SOURCE_SECONDS[frame.source];
  for (let end = to; end >= from; ) {
    const start = Math.max(from, end - width + 1);
    const { result } = await request("/history/candles", { symbol, resolution: frame.source, start, end }, signal);
    if (!Array.isArray(result)) throw new Error("Delta returned invalid candle data.");
    for (const row of result) {
      const time = number(row.time);
      if (time < start || time > end) continue;
      const candle = readCandle(time, row.open, row.high, row.low, row.close, row.volume);
      if (candle) rows.set(time, candle);
    }
    end = start - 1;
  }
  return [...rows.values()];
}

export async function getProducts(signal) {
  const products = new Map();
  const cursors = new Set();
  let after;
  do {
    const params = { states: "live", page_size: 500 };
    if (after) params.after = after;
    const { result, meta } = await request("/products", params, signal);
    if (!Array.isArray(result)) throw new Error("Delta returned an invalid market catalog.");
    for (const product of result) {
      if (!product.symbol || product.state !== "live") continue;
      const { symbol, contract_type: type, description, underlying_asset: asset, tick_size: tick, launch_time: launch } = product;
      const name = type === "perpetual_futures" && asset?.name ? `${asset.name} perpetual` :
        description || asset?.name || symbol;
      products.set(symbol, { symbol, name, type, asset: asset?.symbol, tick, launch: Date.parse(launch) / 1000, expires: Date.parse(product.settlement_time) / 1000,
        contract: {
          unit: product.contract_unit_currency, multiplier: number(product.contract_value),
          notional: product.notional_type, quote: product.quoting_asset?.symbol, settle: product.settling_asset?.symbol,
          margin: number(product.initial_margin) / 100, fee: number(product.taker_commission_rate),
          maxQuantity: number(product.position_size_limit), maxNotional: number(product.max_leverage_notional), reduceOnly: product.product_specs?.only_reduce_only_orders_allowed,
          fundingStep: number(product.product_specs?.rate_exchange_interval),
          status: product.trading_status, maintenance: number(product.maintenance_margin) / 100,
          quantityStep: product.order_size_increment == null ? undefined : number(product.order_size_increment),
          minimumQuantity: product.minimum_order_size == null ? undefined : number(product.minimum_order_size),
          minNotional: product.minimum_order_notional == null ? undefined : number(product.minimum_order_notional),
        },
      });
    }
    after = meta?.after;
    if (after && cursors.has(after)) throw new Error("Delta returned a repeated market cursor.");
    cursors.add(after);
  } while (after);
  return products;
}

export async function getExchangeSettings(signal) {
  return (await request("/settings", null, signal)).result;
}

export async function getTickers(symbol, signal) {
  const path = symbol ? "/tickers/" + encodeURIComponent(symbol) : "/tickers";
  return (await request(path, null, signal)).result;
}

export async function getDerivativeTickers(signal) {
  return (await request("/tickers", { contract_types: "perpetual_futures,futures" }, signal)).result;
}

export async function getPublicBook(symbol, signal) {
  return (await request("/l2orderbook/" + encodeURIComponent(symbol), { depth: 10 }, signal)).result;
}

export async function getPublicTrades(symbol, signal) {
  return (await request("/trades/" + encodeURIComponent(symbol), null, signal)).result;
}

export function change(open, last) {
  return Number.isFinite(open) && open !== 0 && Number.isFinite(last) ? (last - open) / open * 100 : NaN;
}

export function priceFormat(tick, price) {
  const minMove = number(tick);
  if (minMove > 0) {
    const [mantissa, exponent = "0"] = String(minMove).split("e");
    const precision = Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
    return { type: "price", minMove, precision: Math.min(12, precision) };
  }
  const precision = Number.isFinite(price) && price !== 0 && Math.abs(price) < 1
    ? Math.min(12, 2 - Math.floor(Math.log10(Math.abs(price)))) : 1;
  return { type: "price", precision, minMove: 10 ** -precision };
}
