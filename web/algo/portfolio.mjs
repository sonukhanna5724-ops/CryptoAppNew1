import { STRATEGY_ID, validate } from "./strategy.mjs";

const rounded = (n) => Number(n.toPrecision(14));
const tickRound = (p, tick, up) => rounded((up ? Math.ceil(p / tick - 1e-8) : Math.floor(p / tick + 1e-8)) * tick);
const adverse = (reference, side, config, spec) =>
  tickRound(reference * (1 + side * config.slippageBps / 10_000), spec.tick, side > 0);

export function portfolio(config, mode, id) {
  return { config: validate(config), mode, id, positions: {}, trades: [], events: [], curve: [], marks: {},
    net: 0, injected: 0, level: 1, streak: 0, sequence: 0, peakAllocation: 0, peakRisk: 0,
    peakRequired: 0, peakDemand: 0, peakAccount: config.capital, drawdown: 0 };
}

export const allocation = (book) => Math.min(book.config.maxAllocation, book.config.allocation * 2 ** (book.level - 1));
export const feesRate = (config, spec) => config.feeBps === null ? spec.fee : config.feeBps / 10_000;
export const fundingReserve = (book) => Object.values(book.positions).reduce((sum, p) => sum + Math.max(0, p.funding), 0);
export const reserved = (book) => Object.values(book.positions).reduce((sum, p) => sum + p.allocation, 0);
export const buyingPower = (book) => book.config.capital + book.net + book.injected - reserved(book) - fundingReserve(book);

export function estimateExit(book, p, reference) {
  if (!(reference > 0)) return null;
  const exit = adverse(reference, -p.direction, book.config, p.spec);
  const gross = p.direction * (reference - p.entryReference) * p.value;
  const slippage = Math.max(0, p.direction * ((p.entry - p.entryReference) + (reference - exit))) * p.value;
  const fees = (p.entry + exit) * p.value * p.feeRate;
  return { exit, gross, fees, slippage, net: gross - slippage - fees - p.funding };
}

export function metrics(book) {
  const positions = Object.values(book.positions);
  let unrealized = 0;
  let marked = 0;
  for (const p of positions) {
    const result = estimateExit(book, p, book.marks[p.symbol]?.price);
    if (result) { unrealized += result.net; marked++; }
  }
  return { allocated: reserved(book), available: buyingPower(book), risk: positions.reduce((sum, p) => sum + p.risk, 0),
    unrealized, marked, equity: book.config.capital + book.injected + book.net + unrealized, allocation: allocation(book),
    required: Math.max(0, allocation(book) - buyingPower(book)) };
}

export function sample(book, time) {
  const m = metrics(book);
  // Drawdown excludes fictional deposits from both current equity and the high-water mark.
  const performance = m.equity - book.injected;
  book.peakAccount = Math.max(book.peakAccount, performance);
  const dd = Math.max(0, book.peakAccount - performance);
  book.drawdown = Math.max(book.drawdown, dd);
  book.peakAllocation = Math.max(book.peakAllocation, m.allocated);
  book.peakRisk = Math.max(book.peakRisk, m.risk);
  const point = { time, equity: m.equity, net: book.net, netEquity: performance, dd, allocation: m.allocation,
    required: book.peakRequired, level: book.level };
  if (book.curve.at(-1)?.time === time) book.curve[book.curve.length - 1] = point;
  else book.curve.push(point);
}

export function sizePosition(book, spec, signal, reference, fx) {
  const { config } = book;
  if (!(reference > 0 && fx > 0 && signal.stop > 0 && [1, -1].includes(signal.direction))) return null;
  const { direction } = signal;
  const entry = adverse(reference, direction, config, spec);
  const stop = tickRound(signal.stop, spec.tick, direction < 0);
  const distance = direction * (entry - stop);
  if (!(distance > 0 && direction * (reference - stop) > 0 && stop > 0)) return null;
  const target = tickRound(entry + direction * config.reward * distance, spec.tick, direction > 0);
  if (!(target > 0 && direction * (target - entry) > 0)) return null;
  const feeRate = feesRate(config, spec);
  const perContract = spec.multiplier * fx;
  const stopFill = adverse(stop, -direction, config, spec);
  if (!(stopFill > 0)) return null;
  const riskPerContract = (direction * (entry - stopFill) + (entry + stopFill) * feeRate) * perContract;
  const marginRate = Math.max(spec.margin, 1 / config.maxLeverage);
  const requirement = entry * perContract * (marginRate + 2 * feeRate);
  const alloc = allocation(book);
  const quantity = spec.increment * Math.floor(Math.min(alloc * config.riskPct / 100 / riskPerContract, alloc / requirement, spec.maxQuantity, spec.maxNotional / (entry * spec.multiplier)) / spec.increment + 1e-10);
  if (!(Number.isSafeInteger(quantity) && quantity >= spec.increment)) return null;
  const value = quantity * perContract;
  return { quantity, value, entry, entryReference: reference, stop, target, risk: quantity * riskPerContract,
    allocation: alloc, margin: entry * value * marginRate, notional: entry * value, feeRate, fx, spec };
}

export function openPosition(book, spec, signal, reference, time, fx, reconstructed = false) {
  if (!signal.permit || book.positions[spec.symbol] || Object.keys(book.positions).length >= book.config.maxPositions) return null;
  const size = sizePosition(book, spec, signal, reference, fx);
  if (!size) return null;
  const need = Math.max(0, size.allocation - buyingPower(book));
  book.peakDemand = Math.max(book.peakDemand ?? 0, reserved(book) + fundingReserve(book) + size.allocation);
  book.peakRequired = Math.max(book.peakRequired, book.injected + need);
  if (need > 1e-7 && book.config.mode !== "hypothetical") {
    book.events.push({ time, type: "insufficient capital", symbol: spec.symbol, amount: need });
    return null;
  }
  if (need > 1e-7) {
    book.injected += need;
    book.events.push({ time, type: "simulated funding", symbol: spec.symbol, amount: need });
  }
  const p = { ...size, id: `${book.id}-${++book.sequence}`, strategy: STRATEGY_ID, mode: book.mode,
    symbol: spec.symbol, coin: spec.coin, timeframe: "3m", direction: signal.direction, signalTime: signal.time,
    entryTime: time, emas: signal.emas, level: book.level, entryStreak: book.streak, funding: 0, fundingEvents: [],
    reconstructed, lastObserved: time };
  book.positions[spec.symbol] = p;
  book.marks[spec.symbol] = { price: reference, time };
  sample(book, time);
  return p;
}

function applyRecovery(book, reason, net, time) {
  const before = book.level;
  if (net > 0) {
    book.streak = 0;
    if (book.net > 0) book.level = 1;
  } else if (reason === "Stop-loss hit") {
    if (++book.streak === 2) {
      book.streak = 0;
      if (book.level < book.config.maxLevel && allocation(book) < book.config.maxAllocation) book.level++;
    }
  } else if (reason !== "Opposite EMA crossover" || book.config.losingCross === "break") book.streak = 0;
  if (before === book.level) return null;
  const event = { time, type: book.level > before ? "capital doubling" : "capital reset", from: before, to: book.level,
    allocation: allocation(book) };
  book.events.push(event);
  return event;
}

export function closePosition(book, symbol, reference, time, reason, flags = {}) {
  const p = book.positions[symbol];
  if (!p || time < p.entryTime) return null;
  const pnl = estimateExit(book, p, reference);
  if (!pnl || !(pnl.exit > 0)) return null;
  delete book.positions[symbol];
  book.net += pnl.net;
  const event = applyRecovery(book, reason, pnl.net, time);
  const trade = { ...p, ...pnl, exitReference: reference, exitTime: time, reason, cumulative: book.net,
    returnPct: pnl.net / p.allocation * 100, rMultiple: pnl.net / p.risk, duration: time - p.entryTime,
    exitStreak: book.streak, recoveryEvent: event, ambiguous: !!flags.ambiguous,
    reconstructed: p.reconstructed || !!flags.reconstructed };
  book.trades.push(trade);
  sample(book, time);
  return trade;
}

export function bracket(p, candle) {
  const long = p.direction > 0;
  const hitStop = long ? candle.low <= p.stop : candle.high >= p.stop;
  const hitTarget = long ? candle.high >= p.target : candle.low <= p.target;
  if (long ? candle.open <= p.stop : candle.open >= p.stop) return { reason: "Stop-loss hit", price: candle.open, atOpen: true };
  if (long ? candle.open >= p.target : candle.open <= p.target) return { reason: "Profit target hit", price: p.target, atOpen: true };
  if (hitStop) return { reason: "Stop-loss hit", price: p.stop, ambiguous: hitTarget };
  return hitTarget ? { reason: "Profit target hit", price: p.target } : null;
}

export function markPrice(book, symbol, price, time) {
  if (!(price > 0) || time < (book.marks[symbol]?.time ?? 0)) return null;
  book.marks[symbol] = { price, time };
  const p = book.positions[symbol];
  if (!p) return null;
  p.lastObserved = time;
  const hit = bracket(p, { open: price, high: price, low: price });
  return hit ? closePosition(book, symbol, hit.price, time, hit.reason) : null;
}

export function applyFunding(book, symbol, time, rate, mark) {
  const p = book.positions[symbol];
  if (!p || p.entryTime >= time || !(mark > 0) || !Number.isFinite(rate) || p.fundingEvents.some((e) => e.time === time)) return;
  const cost = p.direction * rate * mark * p.value;
  p.funding += cost;
  p.fundingEvents.push({ time, rate, mark, cost });
}

export function executeSignals(book, candidates, fx, entries = true) {
  for (const { spec, signal, price, time, reconstructed } of candidates) {
    if (book.positions[spec.symbol]?.direction === -signal.direction) {
      closePosition(book, spec.symbol, price, time, "Opposite EMA crossover", { reconstructed });
    }
  }
  if (!entries) return;
  for (const { spec, signal, price, time, reconstructed } of candidates) {
    openPosition(book, spec, signal, price, time, fx, reconstructed);
  }
}
