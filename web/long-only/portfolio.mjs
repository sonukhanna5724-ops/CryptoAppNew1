import { depthFill } from "./data.mjs";
import { configOf, LEVERAGE, LIMIT, STEP, sideName } from "./strategy.mjs";

const bp = (amount) => amount / 10000;
const money = (amount) => Math.round(amount * 1e8) / 1e8;
const grid = (price, tick, buy) => Number(((buy ? Math.ceil(price / tick - 1e-8) :
  Math.floor(price / tick + 1e-8)) * tick).toPrecision(14));

export function createBook(config, mode, id, direction = 1) {
  if (direction !== 1 && direction !== -1) throw new Error("Invalid portfolio direction.");
  const settings = configOf(config);
  return { version: 1, config: settings, mode, id, direction, positions: {}, consumed: {}, trades: [], events: [], rejections: {},
    curve: [], realized: 0, fees: 0, gst: 0, slippage: 0, funding: 0, level: 0, peakLevel: 0, streak: 0,
    peakStreak: 0, lossRun: 0, peak: settings.capital, maxDrawdown: 0, lastExit: 0, fundingGaps: 0,
    settledTrades: 0 };
}

export const margin = (book) => book.config.baseMargin * 2 ** book.level;
export const charges = (notional, config) => {
  const fees = notional * bp(config.takerBps);
  return { fees, gst: fees * config.gstPercent / 100 };
};

export function estimateExit(config, p, observed, isQuote = false) {
  const adjustment = bp(config.slippageBps + (isQuote ? 0 : config.spreadBps / 2));
  const rounded = grid(observed * (1 - p.direction * adjustment), p.spec.tick, p.direction === -1);
  return Math.max(p.spec.tick, rounded);
}

export const stopHit = (p, price) => p.direction * (price - p.stop) <= 0;
export const adversePrice = (p, candle) => p.direction === 1 ? candle.low : candle.high;

function valuation(book, p, amount) {
  const costs = charges(amount * p.units, book.config);
  const gross = p.direction * (amount - p.entry) * p.units;
  return { ...costs, gross, net: gross - p.entryFee - p.entryGst - costs.fees - costs.gst - p.funding };
}

export function totals(book) {
  const positions = Object.values(book.positions);
  const used = positions.reduce((v, p) => v + p.margin, 0);
  const held = positions.reduce((v, p) => v + p.margin + p.reserve + p.entryFee + p.entryGst + Math.max(0, p.funding), 0);
  const unrealized = positions.reduce((v, p) => v + valuation(book, p,
    estimateExit(book.config, p, p.mark ?? p.entry, p.executableQuote ?? Boolean(p.bid))).net, 0);
  const exposure = positions.reduce((v, p) => v + (p.mark ?? p.entry) * p.units, 0);
  const equity = book.config.capital + book.realized + unrealized;
  return { used, available: Math.min(book.config.capital + book.realized - held, equity - used),
    unrealized, exposure, equity, count: positions.length };
}

export function sample(book, time) {
  const v = totals(book);
  book.peak = Math.max(book.peak, v.equity);
  const drawdown = Math.max(0, (book.peak - v.equity) / book.peak);
  book.maxDrawdown = Math.max(book.maxDrawdown, drawdown);
  const at = Math.max(Math.floor(time), book.curve.at(-1)?.time ?? 0);
  const row = { time: at, equity: v.equity, drawdown, net: book.realized };
  if (book.curve.at(-1)?.time === at) book.curve[book.curve.length - 1] = row;
  else book.curve.push(row);
  return v;
}

const rejected = (reason) => ({ reason });
const wrongSide = (book) => rejected("No fresh qualified " + sideName(book.direction).toLowerCase() + " crossover");

export function plan(book, spec, signal, time, execution, rate, expectedFunding = 0) {
  const config = book.config, m = margin(book);
  const direction = book.direction ?? 1, buy = direction === 1;
  if (signal.direction !== direction || !signal.qualified || !(signal.atr > 0)) return wrongSide(book);
  if (time < signal.time || time >= signal.time + STEP || time < book.lastExit) return rejected("Signal expired or out of order");
  if (spec.disabled) return rejected(spec.disabled);
  if (book.positions[spec.symbol]) return rejected("Position already open");
  if (Object.keys(book.positions).length >= LIMIT) return rejected("10 portfolio slots occupied");
  if (book.maxDrawdown * 100 >= config.drawdownLimit) return rejected("Portfolio drawdown limit reached");
  if (book.fundingGaps > 0 || Object.values(book.positions).some((p) => p.spec.perpetual &&
      p.fundingThrough + p.spec.fundingStep <= time)) return rejected("Funding timeline incomplete · new entries paused");
  if (!(rate > 0) || (Number.isFinite(spec.expires) && spec.expires <= time + STEP)) return rejected("Settlement or expiry cannot be verified");
  if (m > config.maxMargin || book.level > config.maxLevel) return rejected("Escalation limit reached");
  const reference = execution.reference, target = m * LEVERAGE, slip = bp(config.slippageBps);
  if (!(reference > 0)) return rejected("Executable price unavailable");
  const levels = buy ? execution.asks : execution.bids;
  const first = levels?.[0]?.price ?? reference * (1 + direction * bp(config.spreadBps / 2));
  const depthError = "Insufficient visible " + (buy ? "ask" : "bid") + " depth";
  const increment = spec.quantityStep, multiplier = spec.multiplier * rate;
  const size = (price) => Number((Math.floor(target / (price * multiplier * increment) + 1e-10) * increment).toPrecision(12));
  const entryPrice = (value) => grid(value * (1 + direction * slip), spec.tick, buy);
  const sizingPrice = entryPrice(first);
  if (!(sizingPrice > 0)) return rejected("Executable entry tick unavailable");
  let quantity = size(sizingPrice);
  if (quantity < spec.minimumQuantity || quantity > spec.maxQuantity) return rejected("Minimum lot or position quantity limit");
  let price = levels ? depthFill(levels, quantity) : first;
  if (price === null) return rejected(depthError);
  let entry = entryPrice(price);
  if (quantity * entry * multiplier > target + 1e-6) {
    quantity = size(entry);
    if (quantity < spec.minimumQuantity) return rejected("Minimum lot after depth adjustment");
    price = levels ? depthFill(levels, quantity) : first;
    if (price === null) return rejected(depthError);
    entry = entryPrice(price);
  }
  const units = quantity * multiplier, notional = units * entry;
  if (!(entry > 0 && units > 0) || notional > target + 1e-6 || notional / rate < spec.minNotional ||
      notional / rate > spec.maxNotional) return rejected("Exchange notional or 20× margin tier limit");
  const distance = 2 * signal.atr, stop = entry - direction * distance;
  if (!(stop > 0 && Number.isFinite(stop))) return rejected("Invalid 2 ATR stop");
  const fee = charges(notional, config);
  const spread = execution.asks && execution.bids?.length ?
    Math.max(0, (execution.asks[0].price - execution.bids[0].price) / reference / 2) : bp(config.spreadBps / 2);
  const stopFill = grid(stop * (1 - direction * (slip + spread)), spec.tick, !buy);
  const exit = charges(stopFill * units, config);
  const fundingReserve = spec.perpetual ? notional * Math.max(bp(config.fundingReserveBps), direction * expectedFunding || 0) : 0;
  const reserve = exit.fees + exit.gst + fundingReserve;
  const entrySlip = Math.max(0, direction * (entry - reference)) * units;
  const planned = direction * (entry - stopFill) * units + entrySlip + fee.fees + fee.gst + reserve;
  // Solve isolated equity at the mark for published maintenance margin plus costs.
  const liquidation = (entry * (1 - direction / LEVERAGE) + direction * (fee.fees + fee.gst + reserve) / units) /
    (1 - direction * spec.maintenance);
  if (!(liquidation > 0 && direction * (stopFill - liquidation * (1 + direction * bp(config.liquidationBufferBps))) > 0)) {
    return rejected("2 ATR stop too close to estimated liquidation");
  }
  if (planned > m + 1e-8) return rejected("Planned stop loss including costs exceeds entry margin");
  if (m + fee.fees + fee.gst + reserve > totals(book).available + 1e-8) return rejected("Insufficient available margin and fee reserve");
  return { position: { symbol: spec.symbol, direction, spec, signalTime: signal.time, entryTime: time,
    entry, entryReference: reference, entryFee: fee.fees, entryGst: fee.gst, quantity, units, margin: m, leverage: LEVERAGE,
    notional, fx: rate, planned, reserve, liquidation, atr: signal.atr, distance, initialStop: stop, stop,
    trailing: [{ time, stop }], lastClose: signal.time, time, mark: entry,
    level: book.level, entryStreak: book.streak, entrySlip,
    funding: 0, fundingThrough: Math.floor(time / (spec.fundingStep || STEP)) * (spec.fundingStep || STEP) } };
}

export function enter(book, spec, signal, time, execution, rate, expectedFunding) {
  if (signal.time <= (book.consumed[spec.symbol] ?? 0)) return rejected("Signal already consumed");
  if (signal.direction !== (book.direction ?? 1) || !signal.qualified) return wrongSide(book);
  book.consumed[spec.symbol] = signal.time;
  const result = plan(book, spec, signal, time, execution, rate, expectedFunding);
  if (result.position) {
    const p = result.position;
    p.id = book.id + ":" + p.symbol + ":" + p.signalTime;
    book.positions[p.symbol] = p;
    book.fees += p.entryFee;
    book.gst += p.entryGst;
    book.slippage += p.entrySlip;
    sample(book, time);
  }
  return result;
}

export function trail(book, symbol, candle, asOf) {
  const p = book.positions[symbol], close = candle.time + STEP;
  if (!p || close > asOf || close <= Math.max(p.entryTime, p.lastClose)) return false;
  p.lastClose = close;
  const candidate = candle.close - p.direction * p.distance;
  if (p.direction * (candidate - p.stop) <= 0) return false;
  p.stop = candidate;
  p.trailing.push({ time: close, stop: candidate });
  return true;
}

export function applyFunding(book, symbol, time, rate, mark, asOf) {
  const p = book.positions[symbol];
  if (!p?.spec.perpetual || time > asOf || time <= p.entryTime || time <= p.fundingThrough || time % p.spec.fundingStep) return;
  if (!Number.isFinite(rate) || !(mark > 0) || time !== p.fundingThrough + p.spec.fundingStep) return false;
  const amount = p.direction * rate * mark * p.units;
  p.funding += amount;
  p.fundingThrough = time;
  book.funding += amount;
  return true;
}

function escalate(book, net, time) {
  const previous = book.level;
  if (net < 0) {
    book.streak++;
    book.lossRun++;
    book.peakStreak = Math.max(book.peakStreak, book.lossRun);
    if (book.streak === 2) {
      book.streak = 0;
      if (book.level < book.config.maxLevel && margin(book) * 2 <= book.config.maxMargin &&
          margin(book) * 2 <= totals(book).available) book.level++;
      else book.events.push({ type: "Escalation capped", time, level: book.level });
    }
  } else {
    book.streak = book.lossRun = 0;
    if (net > 0 && book.realized > 0) book.level = 0;
  }
  book.peakLevel = Math.max(book.peakLevel, book.level);
  if (previous !== book.level) book.events.push({ type: book.level ? "Margin doubled" : "Base margin restored",
    time, previous, level: book.level, margin: margin(book) });
}

export function exit(book, symbol, reference, time, reason, { reconstructed = false, isQuote = false } = {}) {
  const p = book.positions[symbol];
  if (!p || time < Math.max(p.entryTime, book.lastExit) || !(reference > 0)) return null;
  const fill = estimateExit(book.config, p, reference, isQuote);
  if (!(fill > 0)) return null;
  if (p.spec.perpetual && time >= p.fundingThrough + p.spec.fundingStep && !p.incompleteFunding) {
    p.incompleteFunding = true;
    book.fundingGaps++;
  }
  const { gross, fees, gst } = valuation(book, p, fill);
  delete book.positions[symbol];
  book.lastExit = time;
  book.fees += fees;
  book.gst += gst;
  const exitSlip = Math.max(0, p.direction * (reference - fill) * p.units);
  book.slippage += exitSlip;
  const trade = { ...p, exit: fill, exitTime: time, reason, reconstructed, gross, net: null,
    fees: p.entryFee + fees, gst: p.entryGst + gst, slippage: p.entrySlip + exitSlip, cumulative: null,
    exitStreak: null, duration: time - p.entryTime };
  book.trades.push(trade);
  finishTrades(book);
  sample(book, time);
  return trade;
}

function finishTrades(book) {
  while (book.settledTrades < book.trades.length) {
    const trade = book.trades[book.settledTrades];
    if (trade.incompleteFunding) break;
    trade.net = money(trade.gross - trade.fees - trade.gst - trade.funding);
    book.realized = money(book.realized + trade.net);
    escalate(book, trade.net, trade.exitTime);
    trade.cumulative = book.realized;
    trade.exitStreak = book.streak;
    book.settledTrades++;
  }
}

export function reconcileTradeFunding(book, id, settlements) {
  const trade = book.trades.find((row) => row.id === id && row.incompleteFunding);
  if (!trade) return false;
  const step = trade.spec.fundingStep;
  let adjustment = 0, fundingThrough = trade.fundingThrough;
  for (let at = trade.fundingThrough + step; at <= trade.exitTime; at += step) {
    const item = settlements.get(at);
    if (!Number.isFinite(item?.rate) || !(item.mark > 0)) return false;
    adjustment += trade.direction * item.rate * item.mark * trade.units;
    fundingThrough = at;
  }
  trade.funding += adjustment;
  book.funding += adjustment;
  trade.fundingThrough = fundingThrough;
  trade.incompleteFunding = false;
  book.fundingGaps--;
  finishTrades(book);
  return true;
}

export function pendingFundingTimes(trade) {
  if (!trade.incompleteFunding) return [];
  if (trade.pendingFunding) return trade.pendingFunding;
  const step = trade.spec.fundingStep, times = [];
  if (!Number.isSafeInteger(step) || step <= 0) return times;
  for (let at = trade.fundingThrough + step; at <= trade.exitTime; at += step) times.push(at);
  return times;
}

export function reconcileArchivedTradeFunding(book, trade, settlements) {
  if (book.mode !== "Paper" || (book.direction ?? 1) !== trade.direction || !trade.incompleteFunding) return false;
  const pending = pendingFundingTimes(trade);
  let adjustment = 0;
  const unresolved = pending.filter((at) => {
    const item = settlements.get(at);
    if (!Number.isFinite(item?.rate) || !Number.isFinite(item.mark) || !(item.mark > 0)) return true;
    adjustment += trade.direction * item.rate * item.mark * trade.units;
    return false;
  });
  if (unresolved.length === pending.length) return false;
  trade.pendingFunding = unresolved;
  trade.funding += adjustment;
  book.funding += adjustment;
  const step = trade.spec.fundingStep;
  trade.fundingThrough = unresolved.length ? unresolved[0] - step : Math.floor(trade.exitTime / step) * step;
  if (!unresolved.length) {
    trade.incompleteFunding = false;
    book.fundingGaps--;
    finishTrades(book);
  }
  return true;
}

export function onPrice(book, symbol, price, time, flags = {}) {
  const p = book.positions[symbol];
  if (!p || time < p.time || !(price > 0)) return null;
  p.time = time;
  p.mark = price;
  p.executableQuote = !!flags.isQuote;
  return stopHit(p, price) ? exit(book, symbol, price, time, "ATR trailing stop", flags) : null;
}
