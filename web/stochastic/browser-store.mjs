import { HORIZONS, VERSION } from "./core/features.mjs";
import { digest } from "./core/digest.mjs";

const DATABASE = "cryptoapp-stochastic";
const DB_VERSION = 1;
const stateKey = "scanner";
const until = Number.MAX_SAFE_INTEGER;
const emptySymbol = () => ({ symbol: null, candles: new Map(), rates: new Map(), modeled: [], outcomes: new Map(), registry: null });
const range = (symbol, start = 0, end = until) => IDBKeyRange.bound([symbol, start], [symbol, end]);

function request(value) {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

function recent(index, keys, limit) {
  return new Promise((resolve, reject) => {
    const rows = [];
    const cursor = index.openCursor(keys, "prev");
    cursor.onsuccess = () => {
      const next = cursor.result;
      if (!next || rows.length >= limit) { resolve(rows); return; }
      rows.push(next.value);
      next.continue();
    };
    cursor.onerror = () => reject(cursor.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("Research storage transaction was interrupted."));
  });
}

export async function openDatabase() {
  const connect = indexedDB.open(DATABASE, DB_VERSION);
  connect.onupgradeneeded = () => {
    const db = connect.result;
    db.createObjectStore("state");
    db.createObjectStore("registry", { keyPath: "symbol" });
    const candles = db.createObjectStore("candles", { keyPath: ["symbol", "time"] });
    candles.createIndex("time", "time");
    db.createObjectStore("rates", { keyPath: ["symbol", "time"] });
    const trades = db.createObjectStore("trades", { keyPath: ["symbol", "key"] });
    trades.createIndex("age", "time");
    const predictions = db.createObjectStore("predictions", { keyPath: "id" });
    predictions.createIndex("symbolAnchor", ["symbol", "anchor"]);
    predictions.createIndex("modeledAnchor", ["symbol", "modeled"]);
    db.createObjectStore("outcomes", { keyPath: "id" });
  };
  const db = await request(connect);
  db.onversionchange = () => db.close();
  return db;
}

function registryFor(symbol) {
  return { symbol, models: [], events: [], active: {}, attempts: {} };
}

function summary(row) {
  const { research, f, ...data } = row.data;
  return { ...row, data: { ...data,
    research: research && Object.fromEntries(Object.entries(research).map(([side, simulation]) =>
      [side, { convergence: simulation.convergence }])) } };
}

export class BrowserStore {
  catalogRows = new Map();
  quoteRows = new Map();
  latestRows = new Map();
  keys = new Map();
  current = emptySymbol();
  queue = new Map();
  dirty = false;
  failed = null;
  lockHeld = false;

  constructor(db) { this.db = db; }

  async load() {
    const snapshot = await request(this.db.transaction("state").objectStore("state").get(stateKey));
    this.catalogRows = new Map(snapshot?.catalog ?? []);
    this.quoteRows = new Map(snapshot?.quotes ?? []);
    this.latestRows = new Map(snapshot?.latest ?? []);
    this.keys = new Map(snapshot?.keys ?? []);
    this.current = emptySymbol();
  }

  write(table, key, value, immutable = false) {
    if (this.failed) throw this.failed;
    this.queue.set(table + ":" + JSON.stringify(key), { table, value, immutable });
  }

  async checkpoint() {
    if (this.failed) throw this.failed;
    if (!this.lockHeld || (!this.queue.size && !this.dirty)) return;
    const entries = [...this.queue.values()];
    const tx = this.db.transaction([...new Set(["state", ...entries.map((item) => item.table)])], "readwrite");
    const finished = done(tx);
    try {
      for (const { table, value, immutable } of entries) {
        const records = tx.objectStore(table);
        if (immutable) records.add(value);
        else records.put(value);
      }
      tx.objectStore("state").put({
        catalog: [...this.catalogRows], quotes: [...this.quoteRows], latest: [...this.latestRows], keys: [...this.keys],
      }, stateKey);
      await finished;
      this.queue.clear();
      this.dirty = false;
    } catch (error) {
      try { tx.abort(); } catch { /* Already aborted. */ }
      await finished.catch(() => {});
      this.failed = error;
      throw error;
    }
  }

  batch(action) { return action(); }
  set(key, value) { this.keys.set(key, value); this.dirty = true; }
  get(key) { return this.keys.get(key) ?? null; }
  catalog(markets, now) {
    for (const row of this.catalogRows.values()) row.active = 0;
    for (const spec of markets) {
      const old = this.catalogRows.get(spec.symbol) ?? { symbol: spec.symbol, last_processed: 0, historical_cursor: null,
        scan_state: { reason: "Awaiting first scan" } };
      this.catalogRows.set(spec.symbol, { ...old, active: 1, specification: spec, updated: now });
    }
    this.dirty = true;
  }
  markets() { return [...this.catalogRows.values()]; }
  market(symbol) { return this.catalogRows.get(symbol) ?? null; }
  scanState(symbol, detail, last = null, cursor = null) {
    const row = this.market(symbol);
    if (!row) return;
    row.scan_state = detail;
    if (last !== null) row.last_processed = last;
    if (cursor !== null) row.historical_cursor = cursor;
    this.dirty = true;
  }
  quote(row) {
    const previous = (this.quoteRows.get(row.symbol) ?? []).filter((item) => item.observed < row.observed);
    this.quoteRows.set(row.symbol, [row, ...previous].slice(0, 3));
    this.dirty = true;
  }
  quotes(rows) { for (const row of rows) this.quote(row); }
  latestQuote(symbol) { return this.quoteRows.get(symbol)?.[0]; }
  recentQuotes(symbol, limit = 2) { return (this.quoteRows.get(symbol) ?? []).slice(0, limit); }

  async prepareSymbol(symbol, from) {
    const tx = this.db.transaction(["candles", "rates", "predictions", "registry"]);
    const [bars, rates, modeled, registry] = await Promise.all([
      request(tx.objectStore("candles").getAll(range(symbol, from))),
      request(tx.objectStore("rates").getAll(range(symbol, from))),
      recent(tx.objectStore("predictions").index("modeledAnchor"), range(symbol), 1200),
      request(tx.objectStore("registry").get(symbol)),
    ]);
    const outcomes = await this.readOutcomes(modeled);
    const state = registry ?? registryFor(symbol);
    const models = await Promise.all(state.models.map(async (model) => (await digest(model.serialized)) === model.hash ? model : null));
    state.models = models.filter(Boolean);
    this.current = { symbol, candles: new Map(bars.map((bar) => [bar.time, bar])),
      rates: new Map(rates.map(({ time, rate }) => [time, rate])), modeled, outcomes, registry: state };
  }

  scope(symbol) {
    if (symbol !== this.current.symbol) throw new Error("Market storage was not prepared.");
    return this.current;
  }

  saveCandles(symbol, candles, through) {
    const { candles: stored } = this.scope(symbol);
    for (const bar of candles) {
      if (bar.time + 60 > through || stored.has(bar.time)) continue;
      const row = { ...bar, symbol };
      stored.set(row.time, row);
      this.write("candles", [symbol, row.time], row);
    }
  }

  bars(symbol, start = 0, end = until, limit = 172800) {
    return [...this.scope(symbol).candles.values()].filter((bar) => bar.time >= start && bar.time < end)
      .sort((a, b) => a.time - b.time).slice(-limit)
      .map(({ time, open, high, low, close, volume }) => ({ time, open, high, low, close, volume }));
  }
  bounds(symbol) {
    let first = null, last = null;
    for (const time of this.scope(symbol).candles.keys()) {
      first = first === null ? time : Math.min(first, time);
      last = last === null ? time : Math.max(last, time);
    }
    return { first, last };
  }
  funding(symbol, rows) {
    const { rates } = this.scope(symbol);
    for (const [time, rate] of rows) {
      if (rates.has(time)) continue;
      rates.set(time, rate);
      this.write("rates", [symbol, time], { symbol, time, rate });
    }
  }
  rates(symbol, from, to) {
    return Object.fromEntries([...this.scope(symbol).rates].filter(([time]) => time >= from && time <= to));
  }
  recordTrades(rows) {
    // Candle and quote records are the model evidence. Keep a bounded trade sample for inspection.
    for (const row of Array.from(rows).slice(-160)) this.write("trades", [row.symbol, row.key], row);
  }

  repeatScreen(symbol, now, reason) {
    const previous = this.latestRows.get(symbol + ":5");
    return previous?.data.reason === reason && !previous.data.levels && now - previous.created < 900;
  }

  decision({ symbol, horizon, anchor, created, starts, expires, model = null, candidate = null, data }) {
    const key = symbol + ":" + horizon;
    if ((this.latestRows.get(key)?.anchor ?? 0) >= anchor) return null;
    const id = key + ":" + anchor;
    const row = { id, symbol, horizon, anchor, created, starts, expires, model_id: model, candidate_id: candidate, data };
    if (data.levels) {
      row.modeled = anchor;
      this.scope(symbol).modeled.unshift(row);
    }
    this.latestRows.set(key, summary(row));
    this.write("predictions", id, row, true);
    return id;
  }
  latest() { return [...this.latestRows.values()]; }
  due(symbol, through, limit = 180) {
    const { modeled, outcomes } = this.scope(symbol);
    return modeled.filter((row) => row.expires <= through && !outcomes.has(row.id))
      .sort((a, b) => a.expires - b.expires).slice(0, limit);
  }
  resolve(id, resolved, data) {
    if (this.current.outcomes.has(id)) return;
    const row = { id, resolved, data };
    if (data.status !== "screened") this.current.outcomes.set(id, data);
    this.write("outcomes", id, row, true);
  }
  // Expire only when a stored model observation can be verified as still unresolved.
  // Other markets are reconciled when the bounded rotation reaches them.
  expiredUnresolved(now) {
    const { modeled, outcomes } = this.current;
    for (const row of modeled) {
      if (row.expires < now - 3 * 86400 && !outcomes.has(row.id)) {
        this.resolve(row.id, now, { status: "unresolved", reason: "Future candles unavailable after reconciliation window" });
      }
    }
  }

  async readOutcomes(rows) {
    const db = this.db.transaction("outcomes").objectStore("outcomes");
    const results = await Promise.all(rows.map((row) => request(db.get(row.id))));
    return new Map(results.filter(Boolean).map(({ id, data }) => [id, data]));
  }
  async decisions(symbol, limit = 48) {
    const rows = await recent(this.db.transaction("predictions").objectStore("predictions").index("symbolAnchor"), range(symbol), limit);
    const outcomes = await this.readOutcomes(rows);
    return rows.map((row) => ({ ...row, outcome: outcomes.get(row.id) ?? null }));
  }

  model(id) {
    const row = this.current.registry?.models.find((item) => item.id === id);
    if (!row) return null;
    return { ...row, artifact: JSON.parse(row.serialized) };
  }
  candidate(symbol, horizon) {
    const registry = this.scope(symbol).registry;
    const row = registry.models.find((m) => m.horizon === horizon && m.offline_pass &&
      !registry.events.some((e) => e.model_id === m.id && ["rejected", "rolled_back"].includes(e.state)));
    return this.model(row?.id);
  }

  // Browser deployments retain research artifacts. The persistent service owns promotion.
  active() { return null; }
  promote() { return false; }

  async register(artifact, now, passed) {
    const serialized = JSON.stringify(artifact), hash = await digest(serialized), id = VERSION + "-" + hash.slice(0, 16);
    const registry = this.scope(artifact.symbol).registry;
    if (registry.models.some((m) => m.id === id)) return id;
    registry.models.unshift({ id, symbol: artifact.symbol, horizon: artifact.horizon, created: now,
      data_through: artifact.dataThrough, offline_pass: Number(passed), hash, serialized });
    this.event({ id, ...artifact }, now, passed ? "shadow" : "offline_rejected",
      passed ? "Offline gates passed; forward evidence required" : "Offline calibration or economic gate failed");
    return id;
  }
  event(model, time, state, details) {
    const registry = this.scope(model.symbol).registry;
    registry.events.unshift({ created: time, model_id: model.id, symbol: model.symbol, horizon: model.horizon, state, details });
    this.write("registry", model.symbol, registry);
  }
  attempt(symbol, horizon, time, detail) {
    const registry = this.scope(symbol).registry;
    registry.attempts[horizon] = { time, detail };
    this.write("registry", symbol, registry);
  }
  nextHorizon(symbol, before) {
    const attempts = this.scope(symbol).registry.attempts;
    const at = (horizon) => attempts[horizon]?.time ?? 0;
    return HORIZONS.filter((h) => at(h) < before).sort((a, b) => at(a) - at(b))[0];
  }
  evidence(model, role) {
    const { modeled, outcomes } = this.scope(model.symbol);
    return modeled.filter((row) => row.created >= model.created && outcomes.has(row.id) &&
      (role === "candidate" ? row.candidate_id : row.model_id) === model.id)
      .sort((a, b) => a.starts - b.starts).map((row) => ({ ...row, resolved: outcomes.get(row.id) }));
  }
  research(symbol) { return researchRows(this.scope(symbol).registry); }
  async readResearch(symbol) {
    const registry = await request(this.db.transaction("registry").objectStore("registry").get(symbol));
    return researchRows(registry ?? registryFor(symbol));
  }
  prune() {
    // Journal entries are immutable. Raw candle/trade cleanup happens separately in the worker.
  }

  async pruneRaw(before) {
    const tx = this.db.transaction(["candles", "trades"], "readwrite");
    const finished = done(tx);
    for (const [store, index, cutoff] of [["candles", "time", before], ["trades", "age", before * 1e6]]) {
      const old = tx.objectStore(store).index(index).openCursor(IDBKeyRange.upperBound(cutoff, true));
      let count = 0;
      old.onsuccess = () => {
        if (old.result && count++ < 4000) {
          old.result.delete();
          old.result.continue();
        }
      };
    }
    await finished;
  }
}

function researchRows(registry) {
  return HORIZONS.map((horizon) => {
    const row = registry.models.find((model) => model.horizon === horizon);
    const artifact = row && JSON.parse(row.serialized);
    return { horizon, active: null, version: row?.id ?? null, dataThrough: row?.data_through,
      holdout: artifact?.validation, volatilityTest: artifact?.volValidation, paper: artifact?.paper,
      dataset: artifact?.dataset, innovationTest: artifact?.innovationTest,
      events: registry.events.filter((event) => event.horizon === horizon).slice(0, 12), attempt: registry.attempts[horizon] };
  });
}
