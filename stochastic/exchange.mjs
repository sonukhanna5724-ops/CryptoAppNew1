import { FRAMES, getCandles, getDerivativeTickers, getProducts, getPublicBook, getPublicTrades, getTickers, number,
  rateLimitRemaining, SOCKET } from "../web/market-data.mjs";
import { contiguous } from "./features.mjs";
import { quantile } from "./math.mjs";

const safeSymbol = /^[A-Z0-9_.:-]{1,64}$/;
const current = () => Math.floor(Date.now() / 1000);
const value = (x) => Number.isFinite(number(x)) ? number(x) : null;

export function seconds(timestamp) {
  const time = number(timestamp);
  return time >= 1e14 ? time / 1e6 : time >= 1e11 ? time / 1000 : time;
}

export function derivative(product) {
  return ["perpetual_futures", "futures"].includes(product.type);
}

export function compatible(spec, through) {
  const c = spec.contract;
  return safeSymbol.test(spec.symbol) && c?.unit === spec.asset && c.notional === "vanilla" &&
    ["USD", "USDT", "INR"].includes(c.quote) && c.quote === c.settle && !c.reduceOnly &&
    c.multiplier > 0 && c.maxQuantity >= 1 && c.fee >= 0 && c.fee < 0.02 && Number(spec.tick) > 0 &&
    (spec.type === "futures" ? spec.expires > through + 3600 : Number.isInteger(c.fundingStep) && c.fundingStep > 0);
}

export function ticker(raw, observed) {
  if (!safeSymbol.test(raw?.symbol ?? "")) return null;
  const time = seconds(raw.timestamp);
  if (!Number.isFinite(time) || time < 1.5e9 || time > observed + 15) return null;
  const bid = value(raw.quotes?.best_bid), ask = value(raw.quotes?.best_ask);
  const mid = bid > 0 && ask >= bid ? (ask + bid) / 2 : null;
  const funding = value(raw.funding_rate);
  return { symbol: raw.symbol, observed, exchangeTime: time, bid, ask, mid, trade: value(raw.close),
    bidSize: value(raw.quotes?.bid_size), askSize: value(raw.quotes?.ask_size),
    turnover: value(raw.turnover_usd), volume: value(raw.volume), openInterest: value(raw.oi),
    openInterestUSD: value(raw.oi_value_usd), funding: funding === null ? null : funding / 100,
    spread: mid ? (ask - bid) / mid : null, source: "Delta public ticker" };
}

export function depth(raw, observed) {
  const normalize = (entries, order) => (Array.isArray(entries) ? entries : [])
    .map((row) => ({ price: value(row.price), size: value(row.size) }))
    .filter((row) => row.price > 0 && row.size > 0)
    .sort((a, b) => order * (a.price - b.price)).slice(0, 10);
  const bids = normalize(raw?.buy, -1), asks = normalize(raw?.sell, 1);
  if (!bids.length || !asks.length || asks[0].price < bids[0].price) return null;
  const [bid, ask] = [bids[0].price, asks[0].price];
  const mid = (bid + ask) / 2;
  const bidSize = bids.reduce((s, row) => s + row.size, 0), askSize = asks.reduce((s, row) => s + row.size, 0);
  return { bids, asks, depthObserved: observed, depthBid: bid, depthAsk: ask,
    imbalance: (bidSize - askSize) / (bidSize + askSize), depthSpread: (ask - bid) / mid };
}

export function trade(raw, observed, source) {
  const symbol = raw.sy ?? raw.symbol, timestamp = seconds(raw.t ?? raw.timestamp);
  const price = value(raw.p ?? raw.price), quantity = value(raw.q ?? raw.size ?? raw.s);
  if (!safeSymbol.test(symbol ?? "") || !(price > 0) || !Number.isFinite(timestamp) ||
      timestamp < observed - 900 || timestamp > observed + 10) return null;
  const time = Math.round(timestamp * 1e6);
  return { symbol, time, price, quantity, key: `${time}:${price}:${quantity ?? "?"}`, source };
}

export function relativeThreshold(quotes, percentile) {
  const turnovers = quotes.map((q) => q.turnover).filter((x) => x > 0).sort((a, b) => a - b);
  return turnovers.length ? quantile(turnovers, percentile / 100) : null;
}

export function screen(spec, quote, threshold, now, settings) {
  if (!compatible(spec, now)) return "Unsupported or expiring contract specification";
  if (!quote || !Number.isFinite(quote.exchangeTime) || now - quote.exchangeTime > settings.maxQuoteAge) return "Missing or stale Delta quote";
  if (!(quote.mid > 0) || !Number.isFinite(quote.spread) || quote.spread < 0) return "No valid two-sided spread";
  if (!(quote.turnover > 0) || (threshold !== null && quote.turnover < threshold)) return "Below relative turnover filter";
  if (quote.spread * 10000 > settings.maxSpreadBps) return "Bid–ask spread above research limit";
  const cost = 2 * spec.contract.fee + quote.spread + 2 * settings.slippageBps / 10000;
  if (cost * 10000 > settings.maxCostBps) return "Estimated round-trip costs above research limit";
  return null;
}

export function forecastCosts(spec, quote, starts, horizon, settings) {
  const fee = 2 * spec.contract.fee, spread = Math.max(quote.spread, quote.depthSpread ?? 0), slip = 2 * settings.slippageBps / 10000;
  const interval = spec.type === "perpetual_futures" ? spec.contract.fundingStep : 0;
  const cycles = interval ? Math.floor((starts + horizon * 60) / interval) - Math.floor(starts / interval) : 0;
  if (cycles && !Number.isFinite(quote.funding)) return null;
  const funding = (quote.funding ?? 0) * cycles;
  return { fee, spread, slip, interval, fundingEstimate: funding, long: fee + spread + slip + funding,
    short: fee + spread + slip - funding, cycles };
}

export function actualCost(plan, side, end, rates) {
  const c = plan.costs;
  let funding = 0;
  if (c.interval > 0) {
    for (let time = (Math.floor(plan.starts / c.interval) + 1) * c.interval; time <= end; time += c.interval) {
      const rate = rates[time];
      if (!Number.isFinite(rate)) return null;
      funding += side === "long" ? rate : -rate;
    }
  }
  return { funding, cost: c.fee + c.spread + c.slip + funding };
}

export class Delta {
  products = getProducts;
  async tickers(signal) {
    const result = await getDerivativeTickers(signal);
    if (Array.isArray(result) && result.length) return result;
    signal?.throwIfAborted();
    return getTickers();
  }
  async candles(symbol, from, through, signal) {
    if (from >= through) return [];
    return (await getCandles(symbol, FRAMES["1m"], from, through - 1, signal))
      .filter((row) => row.time + 60 <= through && contiguous([row]));
  }
  async funding(spec, from, through, signal) {
    const interval = spec.contract.fundingStep;
    if (spec.type !== "perpetual_futures" || !(interval > 0)) return [];
    const rows = await getCandles("FUNDING:" + spec.symbol, FRAMES["1h"], from - 3600, through - 1, signal);
    return rows.filter((r) => (r.time + 3600) % interval === 0 && r.time + 3600 <= through)
      .map((r) => [r.time + 3600, r.close / 100]);
  }
  book = getPublicBook;
  trades = getPublicTrades;
  cooldown = rateLimitRemaining;
}

export class PublicFeed {
  stream = null;
  desired = new Set();
  reconnect = null;
  watchdog = null;
  backoff = 1000;
  lastMessage = 0;
  stopped = true;

  constructor({ onTrade, onState, socket = (url) => new WebSocket(url), timers = globalThis }) {
    Object.assign(this, { onTrade, onState, socket, timers });
  }
  start() { if (this.stopped) { this.stopped = false; this.open(); } }
  open() {
    if (this.stopped) return;
    let stream;
    try { stream = this.socket(SOCKET); } catch { this.retry(); return; }
    this.stream = stream;
    this.onState("Connecting");
    this.lastMessage = Date.now();
    stream.addEventListener("open", () => {
      if (this.stream !== stream) return;
      this.onState("Connected");
      this.lastMessage = Date.now();
      stream.send(JSON.stringify({ type: "enable_heartbeat" }));
      this.send("subscribe", [...this.desired]);
    });
    stream.addEventListener("message", (event) => {
      if (this.stream !== stream || typeof event.data !== "string") return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      this.lastMessage = Date.now();
      if (message.type === "heartbeat") this.backoff = 1000;
      if (message.type !== "trades" || !this.desired.has(message.sy)) return;
      const row = trade(message, current(), "websocket");
      if (row) this.onTrade(row);
    });
    stream.addEventListener("error", () => { if (this.stream === stream) stream.close(); });
    stream.addEventListener("close", () => {
      if (this.stream !== stream) return;
      this.timers.clearInterval(this.watchdog);
      this.stream = null;
      this.retry();
    });
    this.watchdog = this.timers.setInterval(() => {
      if (this.stream === stream && Date.now() - this.lastMessage > 40_000) stream.close();
    }, 5000);
  }
  retry() {
    if (this.stopped) return;
    this.onState("Reconnecting · REST reconciliation available");
    this.reconnect = this.timers.setTimeout(() => this.open(), this.backoff);
    this.backoff = Math.min(30_000, this.backoff * 2);
  }
  send(type, symbols) {
    if (symbols.length && this.stream?.readyState === 1) this.stream.send(JSON.stringify({
      type, payload: { channels: [{ name: "trades", symbols }] },
    }));
  }
  watch(symbols) {
    const next = new Set(symbols);
    this.send("unsubscribe", [...this.desired].filter((symbol) => !next.has(symbol)));
    this.send("subscribe", [...next].filter((symbol) => !this.desired.has(symbol)));
    this.desired = next;
  }
  stop() {
    this.stopped = true;
    this.timers.clearInterval(this.watchdog);
    this.timers.clearTimeout(this.reconnect);
    const stream = this.stream;
    this.stream = null;
    stream?.close();
    this.onState("Stopped");
  }
}
