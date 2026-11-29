import { exchangeFx, history, minuteHistory, fundingHistory } from "./data.mjs";
import { STEP, WARMUP, emaSignal, indicatorState } from "./strategy.mjs";
import { applyFunding, bracket, closePosition, executeSignals, markPrice, portfolio, sample } from "./portfolio.mjs";
import { read, write } from "./storage.mjs";
import { connection, exchangeSeconds as now, setClock, watchSymbols, wire } from "./wire.mjs";

const opening = (time) => Math.floor(time / STEP) * STEP;
const MAX_REPAIR = 3 * 86400;

export class Paper {
  state = "stopped";
  status = "Stopped";
  saved = Promise.resolve();
  pending = [];
  live = {};
  rates = {};
  inputs = {};
  controller = null;
  release = null;
  starting = false;
  retryAt = 0;
  ticks = [];
  delivery = null;
  lastTickSeen = 0;

  constructor(render) {
    this.render = render;
    wire.addEventListener("market", ({ detail }) => this.message(detail));
    wire.addEventListener("connection", ({ detail }) => {
      if (this.state === "stopped") return;
      if (detail && !document.hidden) this.prepare();
      else this.interrupt("Feed disconnected");
    });
    document.addEventListener("visibilitychange", () => {
      if (this.state === "stopped") return;
      if (document.hidden) this.interrupt("Browser tab hidden");
      else if (connection) this.prepare();
    });
    setInterval(() => this.tick(), 1000);
  }

  async restore() {
    this.book = await read("paper", "active");
    if (this.book) this.status = "Stopped · Saved session restored. Start to check the market-data gap.";
    this.render();
  }

  persist() {
    if (!this.book) return this.saved;
    const snapshot = structuredClone(this.book);
    this.saved = this.saved.catch(() => {}).then(() => write("paper", "active", snapshot)).catch((error) => {
      this.status = "Storage failed: " + error.message;
      this.state = "stopped";
      this.controller?.abort();
      watchSymbols([]);
      this.release?.();
      this.release = null;
      this.render();
    });
    return this.saved;
  }

  async claim() {
    if (this.release) return;
    if (!navigator.locks) throw new Error("Paper trading requires browser Web Locks for safe tab ownership.");
    await new Promise((resolve, reject) => {
      navigator.locks.request("cryptoapp-paper-portfolio", { ifAvailable: true }, (lock) => {
        if (!lock) { reject(new Error("Paper trading is open in another tab.")); return; }
        return new Promise((release) => { this.release = release; resolve(); });
      }).catch(reject);
    });
  }

  async start(config, specs) {
    if (this.starting || this.state !== "stopped") return;
    this.starting = true;
    this.render();
    try {
      await this.claim();
      this.book = await read("paper", "active");
      if (!this.book) {
        if (!specs.length) throw new Error("No validated Delta contracts are available.");
        const fx = await exchangeFx(config);
        setClock(fx.observedAt);
        this.book = { ...portfolio(config, "paper", crypto.randomUUID()), fx, specs, lastCheck: now(), alerts: [] };
      }
      this.state = "running";
      await this.persist();
      if (this.state === "stopped") return;
      watchSymbols(this.book.specs.map((spec) => spec.symbol));
      if (connection && !document.hidden) this.prepare();
      else this.interrupt("Waiting for market data");
    } catch (error) {
      this.release?.();
      this.release = null;
      this.status = error.message;
    } finally {
      this.starting = false;
      this.render();
    }
  }

  interrupt(status) {
    this.controller?.abort();
    this.controller = null;
    this.ready = false;
    this.live = {};
    this.rates = {};
    this.pending = [];
    this.ticks = [];
    clearTimeout(this.delivery);
    this.delivery = null;
    this.status = status + " · Paper execution suspended";
    this.render();
  }

  async prepare() {
    if (this.controller || this.state === "stopped" || document.hidden || !connection) return;
    const controller = new AbortController();
    this.controller = controller;
    this.ready = false;
    this.status = "Checking closed candles and any market-data gap…";
    this.render();
    try {
      const boundary = opening(now() - 2);
      await this.reconcile(now(), controller.signal);
      const loads = await Promise.all(this.book.specs.map((spec) =>
        history(spec, Math.max(Math.ceil(spec.launch / STEP) * STEP, boundary - STEP * WARMUP), boundary, controller.signal)));
      controller.signal.throwIfAborted();
      this.inputs = Object.fromEntries(this.book.specs.map((spec, index) => {
        const input = indicatorState();
        for (const candle of loads[index]) emaSignal(input, candle, boundary);
        return [spec.symbol, input];
      }));
      this.processed = boundary;
      this.ready = true;
      this.lastTick = now();
      this.book.lastCheck = now();
      this.status = this.state === "paused" ? "Entries paused · Monitoring positions" : "Connected · Monitoring closed 3m candles";
      await this.persist();
    } catch (error) {
      if (!controller.signal.aborted) this.status = "Waiting for recovery: " + error.message;
    } finally {
      if (this.controller === controller) this.controller = null;
      this.render();
    }
  }

  async reconcile(end, signal) {
    if (!Object.keys(this.book.positions).length) return;
    const since = Math.min(...Object.values(this.book.positions).map((p) => p.lastObserved ?? this.book.lastCheck ?? end));
    if (end <= since + 5) return;
    const final = Math.floor(end / 60) * 60;
    const events = [];
    let missing = since < end - MAX_REPAIR;
    for (const p of Object.values(this.book.positions)) {
      const after = p.lastObserved ?? this.book.lastCheck ?? end;
      const start = Math.ceil(Math.max(after, end - MAX_REPAIR) / 60) * 60;
      const bars = await minuteHistory(p.spec, start, final, signal);
      const funding = await fundingHistory(p.spec, start, final, signal).catch(() => new Map());
      let previous;
      for (const candle of bars) {
        if (candle.time % p.spec.fundingStep === 0) {
          const rate = funding.get(candle.time);
          if (previous?.time === candle.time - 60 && Number.isFinite(rate)) {
            events.push({ kind: "funding", time: candle.time, symbol: p.symbol, rate, price: previous.close });
          } else missing = true;
        }
        const hit = bracket(p, candle);
        if (hit) events.push({ ...hit, kind: "exit", time: candle.time + (hit.atOpen ? 0 : 59), symbol: p.symbol });
        previous = candle;
      }
      if (bars.length !== Math.max(0, (final - start) / 60)) missing = true;
      const byTime = new Map(bars.map((bar) => [bar.time, bar]));
      try {
        const state = indicatorState();
        const closes = await history(p.spec, Math.max(Math.ceil(p.spec.launch / STEP) * STEP, opening(start) - WARMUP * STEP), final, signal);
        for (const bar of closes) {
          const crossover = emaSignal(state, bar, final);
          if (crossover?.time > after && crossover.direction === -p.direction) {
            const next = byTime.get(crossover.time);
            if (next) events.push({ kind: "exit", symbol: p.symbol, time: crossover.time, price: next.open,
              reason: "Opposite EMA crossover" });
            else missing = true;
          }
        }
      } catch (error) { signal.throwIfAborted(); missing = true; }
    }
    signal.throwIfAborted();
    events.sort((a, b) => a.time - b.time || Number(b.kind === "funding") - Number(a.kind === "funding"));
    for (const event of events) {
      if (event.kind === "funding") applyFunding(this.book, event.symbol, event.time, event.rate, event.price);
      else closePosition(this.book, event.symbol, event.price, event.time, event.reason, { ...event, reconstructed: true });
    }
    for (const p of Object.values(this.book.positions)) p.lastObserved = Math.max(p.lastObserved ?? p.entryTime, final);
    this.book.alerts.push({ time: end, message: "Offline interval checked with closed 1m candles. Partial minutes and missing prices are unknown. Recovered exits are marked reconstructed." +
      (missing ? " Some candle or funding data was unavailable." : "") });
    this.book.lastCheck = end;
    await this.persist();
  }

  message(message) {
    if (this.state === "stopped" || !this.ready || document.hidden) return;
    const symbol = message.sy;
    if (message.type === "funding_rate") {
      const time = Number(message.ts) / 1e6, rate = Number(message.fr) / 100;
      if (Number.isFinite(rate) && Math.abs(now() - time) < 60) this.rates[symbol] = { time, rate };
      return;
    }
    if (message.type !== "trades") return;
    const price = Number(message.p), timestamp = Number(message.t) / 1e6;
    if (!(price > 0) || !Number.isFinite(timestamp) || Math.abs(now() - timestamp) > 25) return;
    this.ticks.push({ symbol, price, timestamp });
    this.delivery ??= setTimeout(() => this.applyTicks(), 150);
  }

  applyTicks() {
    this.delivery = null;
    const batch = this.ticks;
    this.ticks = [];
    if (!this.ready || this.state === "stopped" || document.hidden || !connection) return;
    const priority = (symbol) => this.book.specs.findIndex((spec) => spec.symbol === symbol);
    batch.sort((a, b) => a.timestamp - b.timestamp || priority(a.symbol) - priority(b.symbol));
    for (const tick of batch) {
      if (tick.timestamp < this.lastTickSeen || tick.timestamp <= (this.live[tick.symbol]?.timestamp ?? 0) ||
          Math.floor(tick.timestamp) < (this.book.trades.at(-1)?.exitTime ?? 0)) continue;
      this.lastTickSeen = tick.timestamp;
      this.applyTick(tick);
    }
    this.flush();
  }

  applyTick({ symbol, price, timestamp }) {
    const time = Math.floor(timestamp);
    this.live[symbol] = { price, time, timestamp };
    this.settleFunding(time, symbol);
    const closed = markPrice(this.book, symbol, price, time);
    if (closed) { this.book.lastCheck = time; this.persist(); this.render(); }
  }

  settleFunding(time, symbol) {
    const p = this.book.positions[symbol];
    if (!p) return;
    const boundary = Math.floor(time / p.spec.fundingStep) * p.spec.fundingStep;
    if (boundary <= p.entryTime || boundary <= (p.fundingChecked ?? 0)) return;
    const latest = this.rates[symbol], mark = this.book.marks[symbol];
    p.fundingChecked = boundary;
    if (latest && mark && latest.time < boundary && boundary - latest.time < 60 && mark.time < boundary && boundary - mark.time < 60) {
      applyFunding(this.book, symbol, boundary, latest.rate, mark.price);
    } else this.book.alerts.push({ time: boundary, message: symbol + " funding estimate unavailable at settlement." });
  }

  async updateSignals(boundary) {
    const controller = new AbortController();
    this.controller = controller;
    try {
      const loads = await Promise.allSettled(this.book.specs.map((spec) =>
        history(spec, boundary - 2 * STEP, boundary, controller.signal)));
      controller.signal.throwIfAborted();
      this.processed = boundary;
      for (let i = 0; i < loads.length; i++) {
        const spec = this.book.specs[i];
        const rows = loads[i].value ?? [];
        const input = this.inputs[spec.symbol];
        for (const row of rows) {
          const signal = emaSignal(input, row, boundary);
          if (signal?.time === boundary && signal.direction && now() - boundary <= 35) this.pending.push({ spec, signal, entry: this.state === "running" });
        }
      }
      const missing = this.book.specs.filter((spec, i) => !loads[i].value?.some((bar) => bar.time === boundary - STEP));
      this.status = missing.length ? "Waiting for closed data · " + missing.map((p) => p.symbol).join(", ") :
        this.state === "paused" ? "Entries paused · Monitoring positions" : "Connected · Monitoring closed 3m candles";
      if (missing.length && now() - boundary <= 20) this.processed = boundary - STEP;
      this.retryAt = now() + 5;
      this.deferEntries = missing.length ? boundary + 18 : 0;
      const holdings = Object.values(this.book.positions);
      const sameBoundaryExit = holdings.some((p) => this.pending.some((item) =>
        item.spec.symbol === p.symbol && item.signal.direction === -p.direction));
      if (holdings.length >= this.book.config.maxPositions && !sameBoundaryExit) {
        for (const item of this.pending) item.entry = false;
      }
      this.flush();
    } catch (error) {
      if (!controller.signal.aborted) this.status = error.message;
    } finally {
      if (this.controller === controller) this.controller = null;
      this.render();
    }
  }

  flush() {
    if (!this.pending.length || !this.ready || this.delivery) return;
    const time = now();
    const current = this.pending.filter(({ signal }) => time - signal.time <= 35);
    this.pending = current;
    const ready = current.filter(({ spec, signal }) => this.live[spec.symbol]?.time >= signal.time &&
      time - this.live[spec.symbol].time <= 15);
    if (!ready.length) return;
    const candidates = ready.map((item) => ({ ...item, price: this.live[item.spec.symbol].price, time }));
    // Opposite signals close on the first available fresh traded price even while entries are paused.
    executeSignals(this.book, candidates, this.book.fx.value, false);
    if (time < (this.deferEntries ?? 0) || (ready.length < current.length && current.some(({ signal }) => time - signal.time < 18))) {
      this.persist();
      return;
    }
    if (this.state === "running") executeSignals(this.book, candidates.filter((item) => item.entry), this.book.fx.value);
    this.pending = [];
    this.book.lastCheck = time;
    this.persist();
    this.render();
  }

  tick() {
    if (this.state === "stopped" || document.hidden || !connection) return;
    if (!this.ready) { if (now() % 10 === 0) this.prepare(); return; }
    const time = now();
    if (this.lastTick && time - this.lastTick > 8) {
      this.lastTick = time;
      this.interrupt("Browser scheduling gap");
      this.prepare();
      return;
    }
    this.lastTick = time;
    const boundary = opening(time - 2);
    if (!this.controller && boundary > this.processed && time >= this.retryAt) this.updateSignals(boundary);
    this.flush();
    if (time % 5 === 0) {
      for (const p of Object.values(this.book.positions)) this.settleFunding(time, p.symbol);
      // Keep the last durable timestamp tied to feed evidence, not a timer alone.
      const marks = Object.values(this.live);
      if (marks.length && time % 15 === 0) {
        const positions = Object.keys(this.book.positions);
        const observed = positions.length ? positions.map((symbol) => this.live[symbol]?.time ?? 0) : marks.map((mark) => mark.time);
        this.book.lastCheck = Math.max(this.book.lastCheck, Math.min(...observed));
        sample(this.book, time);
        this.persist();
      }
      this.render();
    }
  }

  pause() {
    if (this.state !== "running") return;
    this.state = "paused";
    for (const item of this.pending) item.entry = false;
    this.render();
  }

  resume() {
    if (this.state !== "paused") return;
    this.state = "running";
    this.render();
  }

  async stop() {
    this.state = "stopped";
    this.interrupt("Stopped");
    watchSymbols([]);
    await this.saved;
    this.release?.();
    this.release = null;
  }

  square(symbol) {
    const quote = this.live[symbol];
    if (!this.ready || !quote || now() - quote.time > 15) throw new Error("A fresh public trade price is required to square off.");
    closePosition(this.book, symbol, quote.price, now(), "Manual paper square-off");
    this.persist();
    this.render();
  }

  async reset() {
    if (this.state !== "stopped") throw new Error("Stop paper trading before resetting.");
    await this.claim();
    try {
      const active = await read("paper", "active");
      if (Object.keys(active?.positions ?? {}).length) throw new Error("Square off open positions before resetting.");
      if (active) await write("runs", active.id, active);
      await write("paper", "active", null);
      this.book = null;
      this.status = "Paper session reset. Its journal remains in the archive.";
      this.render();
    } finally { this.release?.(); this.release = null; }
  }
}
