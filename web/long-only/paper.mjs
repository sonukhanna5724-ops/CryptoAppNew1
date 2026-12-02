import { aggregate3m, exchangeFx, minuteHistory } from "../algo/data.mjs";
import { connection, exchangeSeconds as now, marketCatalog, watchAtr, wire } from "../algo/wire.mjs";
import { orderDepth, confirmedHistory, fundingEstimate, futures, liveQuote, ratesFor } from "./data.mjs";
import { DEFAULTS, STEP, WARMUP, closedSignal, floor, indicators, sideName } from "./strategy.mjs";
import { adversePrice, applyFunding, createBook, enter, exit, onPrice, pendingFundingTimes, reconcileTradeFunding, sample, stopHit, trail } from "./portfolio.mjs";
import { storageFor } from "./store.mjs";

const FRESH = 20;
const sorted = (items) => [...items].sort((a, b) => a.symbol.localeCompare(b.symbol));
const openPositions = (book) => Object.values(book?.positions ?? {});
const exitQuote = (direction, quote) => direction === 1 ? quote.bid : quote.ask;
const archiveSession = (book, end) => ({
  ...book, start: book.start ?? book.curve[0]?.time ?? null, end, lifecycle: "archived",
});

async function pool(items, run) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}

export class Paper {
  state = "stopped";
  status = "Paper strategy stopped";
  inputs = new Map();
  quotes = new Map();
  signals = new Map();
  stagedTicks = [];
  configs = new Map();
  lastClose = 0;
  generation = 0;
  persisted = Promise.resolve();

  constructor(render, direction = 1) {
    this.render = render;
    this.direction = direction;
    this.side = sideName(direction);
    this.store = storageFor(direction);
    wire.addEventListener("catalog", () => {
      this.catalog();
      this.render();
    });
    wire.addEventListener("atr-market:" + direction, ({ detail }) => this.message(detail));
    wire.addEventListener("connection", ({ detail: connected }) => {
      this.breakFeed(connected ? "Checking missed candles…" : "Feed disconnected · entries suspended");
    });
    document.addEventListener("visibilitychange", () => {
      if (this.state === "stopped") return;
      if (document.hidden) this.work?.abort();
      else if (!connection || openPositions(this.book).some((p) => now() - p.time >= 75)) {
        this.breakFeed("Checking missed candles…");
      }
    });
    setInterval(() => this.poll(), 1000);
  }

  async restore() {
    this.book = await this.store.read("state", "paper");
    if (!this.book) return;
    this.catalog();
    if (openPositions(this.book).length) await this.start(this.book.config, true);
  }

  async claim() {
    if (this.release) return true;
    if (!navigator.locks) throw new Error("This browser cannot guarantee a single paper-trading tab.");
    return new Promise((resolve, reject) => {
      navigator.locks.request("cryptoapp-" + this.side.toLowerCase() + "-only-paper", { ifAvailable: true }, async (lock) => {
        if (!lock) { resolve(false); return; }
        const active = new Promise((done) => { this.release = done; });
        resolve(true);
        await active;
      }).catch(reject);
    });
  }

  async start(config, recover = false) {
    if (this.starting || this.restarting || this.configuring) return;
    if (this.release) {
      this.state = recover ? "paused" : "running";
      this.entriesSince = now();
      this.watch();
      this.save();
      this.render();
      return;
    }
    this.starting = true;
    try {
      if (!await this.claim()) throw new Error("Another terminal tab owns the " + this.side + " Only paper session.");
      this.book = await this.store.read("state", "paper") ?? this.newSession(config);
      this.state = recover ? "paused" : "running";
      this.entriesSince = now();
      this.breakFeed("Checking market data…");
      this.catalog();
      await this.save();
    } catch (error) {
      this.status = error.message;
      if (this.state === "stopped") { this.release?.(); this.release = null; }
    } finally { this.starting = false; this.render(); }
  }

  newSession(config, start = now()) {
    return { ...createBook(config, "Paper", crypto.randomUUID(), this.direction), start };
  }

  catalog() {
    this.universe = futures(marketCatalog, now());
    this.configs = new Map(this.universe.map((spec) => [spec.symbol, spec]));
    if (this.state !== "stopped") this.watch();
  }

  watch() {
    const positions = openPositions(this.book).map((p) => p.symbol);
    const full = (this.universe ?? []).filter((spec) => !spec.disabled).map((spec) => spec.symbol);
    watchAtr(this.direction, this.state === "draining" ? positions : [...full, ...positions], positions);
  }

  save() {
    if (!this.book || !this.release) return this.persisted;
    this.book.lifecycle = this.state;
    const snapshot = structuredClone(this.book);
    this.persisted = this.persisted.catch(() => {}).then(() => this.store.write("state", "paper", snapshot)).catch((error) => {
      this.state = "paused";
      this.storageFailed = true;
      this.status = "Storage unavailable · new entries paused: " + error.message;
      this.render();
    });
    return this.persisted;
  }

  breakFeed(status) {
    if (this.state === "stopped") return;
    this.generation++;
    this.work?.abort();
    this.needsRepair = true;
    this.lastClose = 0;
    this.inputs.clear();
    this.quotes.clear();
    this.stagedTicks = [];
    this.status = status;
    this.render();
  }

  pause() {
    if (!this.restarting && this.state !== "stopped") {
      this.state = "paused";
      this.status = "New entries paused · Protecting open positions";
      this.save();
      this.render();
    }
  }

  async stop() {
    if (this.restarting || this.state === "stopped") return;
    this.state = "draining";
    this.watch();
    this.status = "Stopping · Open positions remain protected";
    this.save();
    this.render();
    await this.finishIfFlat();
  }

  async finishIfFlat() {
    if (this.state !== "draining" || openPositions(this.book).length) return;
    this.state = "stopped";
    this.generation++;
    this.work?.abort();
    watchAtr(this.direction, [], []);
    this.status = "Paper strategy stopped";
    await this.save();
    if (!this.storageFailed && !this.restarting && this.state === "stopped") {
      this.release?.();
      this.release = null;
    }
    this.render();
  }

  async configure(config, reset) {
    if (this.restarting || this.configuring || this.starting) throw new Error("Wait for the current paper session operation to finish.");
    if (this.state !== "stopped" || openPositions(this.book).length) throw new Error("Stop the strategy and close all positions first.");
    this.configuring = true;
    try {
      await this.persisted;
      if (!await this.claim()) throw new Error("Another tab is editing this paper journal.");
      const original = await this.store.read("state", "paper");
      if (openPositions(original).length) throw new Error("Close all positions before changing settings.");
      if (!reset && original && config.capital !== original.config.capital) throw new Error("Reset the simulation to change starting capital.");
      const snapshot = reset || !original ? this.newSession(config) : { ...original, config, fx: null };
      const archived = reset && original ? archiveSession(original, now()) : null;
      await this.store.configureBook(snapshot, archived);
      this.book = snapshot;
      this.storageFailed = false;
    } finally {
      this.release?.();
      this.release = null;
      this.configuring = false;
      this.render();
    }
  }

  async restart(config) {
    if (this.restarting || this.starting || this.configuring) throw new Error("A paper session operation is already in progress.");
    this.restarting = true;
    this.status = "Restarting the " + this.side + " Only paper strategy…";
    this.render();
    try {
      const owned = !!this.release;
      if (!owned && !await this.claim()) throw new Error("Another terminal tab owns the " + this.side + " Only paper session. Use that tab to restart.");
      this.state = "paused";
      this.work?.abort();
      await this.workDone;
      await this.persisted;
      if (!owned) {
        this.book = await this.store.read("state", "paper");
        this.catalog();
        if (openPositions(this.book).length) this.breakFeed("Checking the restored paper positions…");
      }
      if (this.book && (this.book.mode !== "Paper" || (this.book.direction ?? 1) !== this.direction)) {
        throw new Error("Only this strategy's paper session can be restarted.");
      }
      this.storageFailed = false;
      await this.save();
      if (this.storageFailed) throw new Error("Could not save the paused session.");
      if (connection && this.needsRepair && openPositions(this.book).length) {
        const generation = this.generation;
        await this.recover(now(), AbortSignal.timeout(20000), { includeFunding: false });
        if (connection && generation === this.generation) this.needsRepair = false;
      }

      this.deliver();
      this.committingRestart = true;
      await this.persisted;
      if (this.storageFailed) throw new Error("Could not save the current session.");
      const end = now();
      const positions = sorted(openPositions(this.book));
      if (positions.length && (!connection || this.needsRepair)) throw new Error("Wait for market data and position recovery before restarting.");
      const archived = this.book ? archiveSession(structuredClone(this.book), end) : null;
      for (const position of positions) {
        const quote = this.quotes.get(position.symbol);
        const price = quote && exitQuote(this.direction, quote);
        if (!(price > 0) || Math.abs(end - quote.time) >= FRESH) {
          const side = this.direction === 1 ? "bid" : "ask";
          throw new Error("No fresh executable " + side + " for " + position.symbol + ".");
        }
        if (!exit(archived, position.symbol, price, end, "Strategy restart", { isQuote: true })) {
          throw new Error("Could not close the paper position for " + position.symbol + ".");
        }
      }
      if (archived) {
        for (const trade of archived.trades) {
          if (trade.incompleteFunding) trade.pendingFunding = pendingFundingTimes(trade);
        }
        sample(archived, end);
      }
      const next = this.newSession({ ...(this.book?.config ?? config), capital: DEFAULTS.capital, baseMargin: DEFAULTS.baseMargin }, end);
      next.lifecycle = "running";
      sample(next, end);
      await this.store.configureBook(next, archived);

      this.book = next;
      this.generation++;
      this.signals.clear();
      this.stagedTicks = [];
      this.entriesSince = Math.floor(now()) + 1;
      this.retryAt = this.fundingRetry = this.nextSample = 0;
      this.state = "running";
      this.status = "Checking market data for the new session…";
      this.catalog();
      return { config: next.config, archived };
    } catch (error) {
      if (this.release && !this.book) {
        this.state = "stopped";
        this.release();
        this.release = null;
      }
      throw error;
    } finally {
      this.committingRestart = false;
      this.restarting = false;
      this.deliver();
      this.render();
    }
  }

  emergency(symbols) {
    if (this.restarting) throw new Error("Wait for the restart to finish.");
    if (!this.release || this.needsRepair) throw new Error("Wait for the feed and gap checks before an emergency paper exit.");
    this.deliver();
    for (const symbol of [...symbols].sort()) {
      const quote = this.quotes.get(symbol);
      if (!quote || now() - quote.time >= FRESH) {
        throw new Error("No fresh executable " + (this.direction === 1 ? "bid" : "ask") + " for " + symbol);
      }
    }
    for (const symbol of [...symbols].sort()) {
      exit(this.book, symbol, exitQuote(this.direction, this.quotes.get(symbol)), now(), "Manual emergency exit", { isQuote: true });
    }
    this.changed();
  }

  message(raw) {
    if (this.state === "stopped") return;
    const symbol = raw.symbol ?? raw.sy;
    if (raw.type === "ticker") {
      const quote = liveQuote(raw);
      if (!quote || Math.abs(now() - quote.time) >= FRESH || quote.time <= (this.quotes.get(symbol)?.time ?? 0)) return;
      this.quotes.set(symbol, quote);
      if (this.book?.positions[symbol]) this.queuePrice({ symbol, time: quote.time, price: exitQuote(this.direction, quote), isQuote: true });
    } else if (raw.type === "trades" && this.book?.positions[symbol]) {
      const time = Number(raw.t ?? raw.timestamp) / 1e6, price = Number(raw.p ?? raw.price);
      if (Math.abs(now() - time) < FRESH && price > 0) this.queuePrice({ symbol, time, price });
    }
  }

  queuePrice(tick) {
    const position = this.book.positions[tick.symbol];
    if (!this.needsRepair && tick.time - position.time >= 75) this.breakFeed("Price feed gap · checking missed stops");
    this.stagedTicks.push(tick);
    if (this.stagedTicks.length > 4000) this.stagedTicks.splice(0, this.stagedTicks.length - 4000);
    if (!this.needsRepair) this.tickTimer ??= setTimeout(() => this.deliver(), 100);
  }

  deliver() {
    clearTimeout(this.tickTimer);
    this.tickTimer = null;
    if (this.committingRestart || !this.book || !connection || this.needsRepair) return;
    const ticks = this.stagedTicks.splice(0).sort((a, b) => a.time - b.time || a.symbol.localeCompare(b.symbol));
    let exited = false;
    for (const tick of ticks) {
      const p = this.book.positions[tick.symbol];
      if (p && tick.time > (p.lastTick ?? p.time)) {
        p.lastTick = tick.time;
        exited = !!onPrice(this.book, tick.symbol, tick.price, Math.floor(tick.time), tick) || exited;
      }
    }
    if (exited) this.changed();
  }

  changed() {
    this.watch();
    this.save();
    this.render();
    void this.finishIfFlat();
  }

  async poll() {
    if (this.state === "stopped" || this.restarting || this.work || !connection || document.hidden) return;
    if (!this.universe?.length && !openPositions(this.book).length) return;
    const at = now();
    if (at < (this.retryAt ?? 0)) return;
    const boundary = floor(at - 4);
    const controller = new AbortController(), { signal } = controller;
    const generation = this.generation;
    this.work = controller;
    let done;
    this.workDone = new Promise((resolve) => { done = resolve; });
    try {
      if (this.needsRepair) {
        await this.recover(at, signal);
        signal.throwIfAborted();
        this.needsRepair = false;
        this.deliver();
      }
      if (!this.book) return;
      const outstanding = openPositions(this.book).some((p) => p.spec.perpetual && p.fundingThrough + p.spec.fundingStep <= at);
      if ((outstanding || this.book.fundingGaps) && at >= (this.fundingRetry ?? 0)) {
        this.fundingRetry = at + 35;
        await this.settle(at, signal);
      }
      if (!this.book.fx) {
        const usd = this.universe.some((spec) => !spec.disabled && spec.settle === "USD");
        this.book.fx = usd ? await exchangeFx(this.book.config, signal) : { value: 1, source: "INR contracts" };
        await this.save();
      }
      if (boundary > this.lastClose) {
        await this.scan(boundary, at, signal);
        this.lastClose = boundary;
      }
      this.status = this.storageFailed ? "Storage failed · entries paused" : this.book.fundingGaps ?
        "Funding incomplete · entries paused" : this.book.priceGaps ?
        "Unverified offline price interval · entries paused until reset" : this.book.maxDrawdown * 100 >= this.book.config.drawdownLimit ?
        "Drawdown limit reached · entries suspended" : openPositions(this.book).some((p) => now() - p.time >= FRESH) ?
        "Waiting for a fresh quote on an open position · entries paused" : this.state === "running" ?
        "Running · Watching closed 3m candles" : "New entries paused · Protecting open positions";
      if (at >= (this.nextSample ?? 0)) {
        sample(this.book, at);
        this.nextSample = at + 20;
        await this.save();
      }
    } catch (error) {
      if (!signal.aborted) {
        this.status = "Waiting for market recovery: " + error.message;
        this.retryAt = now() + 8;
      }
    } finally {
      if (this.work === controller) this.work = null;
      done();
      if (generation === this.generation) this.render();
    }
  }

  async scan(anchor, started, signal) {
    const candidates = [];
    const positions = new Map(openPositions(this.book).map((p) => [p.symbol, p.spec]));
    const markets = (this.universe ?? []).filter((spec) => !spec.disabled);
    const specs = new Map((this.state === "draining" ? [] : markets).map((spec) => [spec.symbol, spec]));
    for (const [symbol, spec] of positions) if (!specs.has(symbol)) specs.set(symbol, spec);
    this.status = "Checking closed candles · " + specs.size + " markets";
    this.render();
    await pool([...specs.values()], async (spec) => {
      signal.throwIfAborted();
      const prior = this.inputs.get(spec.symbol);
      const from = prior?.ema.previous ? prior.ema.previous.time + STEP : anchor - WARMUP * STEP;
      if (from >= anchor) return;
      let bars;
      try { bars = await confirmedHistory(spec, from, anchor, signal); }
      catch (error) {
        signal.throwIfAborted();
        this.signals.set(spec.symbol, { reason: error.message });
        return;
      }
      signal.throwIfAborted();
      const input = prior ?? indicators();
      this.inputs.set(spec.symbol, input);
      for (const bar of bars) {
        const result = closedSignal(input, bar, anchor, this.direction);
        if (!result) continue;
        if (trail(this.book, spec.symbol, bar, anchor)) {
          // A newly raised stop protects the next observed quote; never reapply it to old prices.
          const quote = this.quotes.get(spec.symbol);
          if (quote && quote.time >= result.time && now() - quote.time < FRESH) {
            const p = this.book.positions[spec.symbol];
            onPrice(this.book, spec.symbol, exitQuote(this.direction, quote), Math.max(p.time, Math.floor(quote.time)), { isQuote: true });
          }
          this.changed();
        }
        const live = this.quotes.get(spec.symbol);
        const eligible = result.qualified && result.time === anchor && !!prior && result.time >= this.entriesSince && started - anchor < STEP &&
          live && now() - live.time < FRESH;
        const bias = this.direction === 1 ? "bullish" : "bearish";
        const reason = result.crossover === this.direction && !result.qualified ?
          (this.direction === 1 ? "Bullish" : "Bearish") + " crossover rejected by trend or ATR" :
          result.qualified && !eligible ? "Warm-up, stale quote or expired signal" : eligible ? "Fresh " + this.side.toLowerCase() + " candidate" :
          "Waiting for a fresh " + bias + " crossover";
        this.signals.set(spec.symbol, { ...result, reason });
        if (eligible) candidates.push({ symbol: spec.symbol, spec, signal: { ...result, direction: this.direction } });
      }
      if (bars.at(-1)?.time !== anchor - STEP) this.signals.set(spec.symbol, { reason: "Latest closed candle unavailable" });
    });
    signal.throwIfAborted();
    this.deliver();
    for (const candidate of sorted(candidates)) {
      const { spec, symbol, signal: confirmed } = candidate;
      if (this.state !== "running" || this.storageFailed || this.book.priceGaps) break;
      let depth, estimate;
      try {
        [depth, estimate] = await Promise.all([orderDepth(symbol, signal), spec.perpetual ?
          fundingEstimate(symbol, signal).catch(() => NaN) : 0]);
      }
      catch (error) {
        signal.throwIfAborted();
        this.reject(symbol, error.message);
        continue;
      }
      signal.throwIfAborted();
      if (this.state !== "running" || this.storageFailed) break;
      this.deliver();
      const quote = this.quotes.get(symbol), time = now();
      if (openPositions(this.book).some((p) => time - p.time >= FRESH)) {
        this.reject(symbol, "An open position has no fresh quote");
        continue;
      }
      if (!quote || time - quote.time >= FRESH) {
        this.reject(symbol, "Execution quote became stale");
        continue;
      }
      const result = enter(this.book, spec, confirmed, time, { ...depth,
        reference: (depth.asks[0].price + depth.bids[0].price) / 2 }, spec.settle === "INR" ? 1 : this.book.fx.value, estimate);
      if (result.reason) this.reject(symbol, result.reason);
      else { this.signals.get(symbol).reason = "Paper " + this.side.toLowerCase() + " opened"; this.changed(); }
    }
    if (candidates.length) this.save();
  }

  reject(symbol, reason) {
    this.signals.get(symbol).reason = reason;
    this.book.rejections[reason] = (this.book.rejections[reason] ?? 0) + 1;
    this.book.events.push({ time: now(), type: reason, symbol });
  }

  async recover(at, signal, { includeFunding = true } = {}) {
    const positions = openPositions(this.book);
    if (!positions.length) return;
    const end = Math.floor(at / 60) * 60, events = [];
    let gapCount = 0;
    for (const p of positions) {
      if (at - p.time < FRESH) continue;
      const start = Math.ceil(Math.max(p.time, at - 3 * 86400) / 60) * 60;
      const bars = await minuteHistory(p.spec, start, end, signal);
      if (at - p.time > 3 * 86400 || bars.length !== Math.max(0, (end - start) / 60)) gapCount++;
      const exact = new Map(bars.map((bar) => [bar.time, bar]));
      if (includeFunding && p.spec.perpetual && p.fundingThrough + p.spec.fundingStep <= end) {
        const settled = await ratesFor(p.spec, p.fundingThrough, end, signal);
        for (let time = p.fundingThrough + p.spec.fundingStep; time <= end; time += p.spec.fundingStep) {
          const rate = settled.get(time), mark = exact.get(time - 60)?.close;
          if (!Number.isFinite(rate) || !mark) continue;
          events.push({ type: "funding", priority: 0, time, symbol: p.symbol, rate, mark });
        }
      }
      for (const bar of bars) {
        events.push({ type: "open", priority: 1, time: bar.time, symbol: p.symbol, bar },
          { type: "range", priority: 1, time: bar.time + 59, symbol: p.symbol, bar });
      }
      for (const bar of aggregate3m(bars, end)) events.push({ type: "trail", priority: -1, time: bar.time + STEP, symbol: p.symbol, bar });
    }
    signal.throwIfAborted();
    events.sort((a, b) => a.time - b.time || a.priority - b.priority || a.symbol.localeCompare(b.symbol));
    for (const event of events) {
      const { type, symbol, bar, time } = event;
      const p = this.book.positions[symbol];
      if (!p) continue;
      if (type === "funding") applyFunding(this.book, symbol, time, event.rate, event.mark, at);
      if (type === "trail") trail(this.book, symbol, bar, end);
      if (type === "open") onPrice(this.book, symbol, bar.open, time, { reconstructed: true });
      if (type === "range" && stopHit(p, adversePrice(p, bar))) onPrice(this.book, symbol, p.stop, time, { reconstructed: true });
    }
    if (gapCount) this.book.priceGaps = (this.book.priceGaps ?? 0) + gapCount;
    this.book.events.push({ time: at, type: gapCount ? "Offline price gaps remain unverified" :
      "Offline stops reconstructed from closed minute candles · partial minutes remain unknown" });
    this.changed();
  }

  async settle(at, signal) {
    const pending = [...openPositions(this.book), ...this.book.trades.filter((p) => p.incompleteFunding)];
    for (const p of pending) {
      const step = p.spec.fundingStep, through = p.exitTime ?? at;
      if (!p.spec.perpetual || p.fundingThrough + step > through) continue;
      const rates = await ratesFor(p.spec, p.fundingThrough, through, signal);
      const marks = await minuteHistory(p.spec, p.fundingThrough + step - 60, through, signal);
      const observations = new Map(marks.map((bar) => [bar.time + 60, { rate: rates.get(bar.time + 60), mark: bar.close }]));
      signal.throwIfAborted();
      const stillOpen = this.book.positions[p.symbol]?.id === p.id;
      if (stillOpen) {
        for (let time = p.fundingThrough + step; time <= through; time += step) {
          const value = observations.get(time);
          if (!applyFunding(this.book, p.symbol, time, value?.rate, value?.mark, at)) break;
        }
      } else reconcileTradeFunding(this.book, p.id, observations);
    }
    this.changed();
  }
}
