import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HORIZONS, VERSION } from "../web/stochastic/core/features.mjs";

const parse = (value) => JSON.parse(value);
const stringify = (value) => JSON.stringify(value);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const decode = (row) => row && { ...row, data: parse(row.data) };

export class Store {
  constructor(path) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
    const version = this.db.prepare("PRAGMA user_version").get().user_version;
    if (version > 1) throw new Error("Unsupported Stochastic Quant AI database version.");
    if (!version) this.batch(() => this.db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8")));
  }

  batch(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  set(key, value) {
    this.db.prepare("INSERT OR REPLACE INTO engine_state VALUES (?,?)").run(key, stringify(value));
  }
  get(key) {
    const row = this.db.prepare("SELECT data FROM engine_state WHERE key=?").get(key);
    return row ? parse(row.data) : null;
  }

  catalog(markets, now) {
    const sql = this.db.prepare(`INSERT INTO markets(symbol,active,specification,scan_state,updated) VALUES (?,1,?,?,?)
      ON CONFLICT(symbol) DO UPDATE SET active=1,specification=excluded.specification,updated=excluded.updated`);
    this.batch(() => {
      this.db.exec("UPDATE markets SET active=0 WHERE active=1");
      for (const spec of markets) sql.run(spec.symbol, stringify(spec), stringify({ reason: "Awaiting first scan" }), now);
    });
  }

  quote(snapshot) {
    this.db.prepare("INSERT OR REPLACE INTO quotes VALUES (?,?,?)").run(snapshot.symbol, snapshot.observed, stringify(snapshot));
  }
  quotes(rows) { this.batch(() => { for (const row of rows) this.quote(row); }); }
  latestQuote(symbol) {
    return decode(this.db.prepare("SELECT data FROM quotes WHERE symbol=? ORDER BY observed DESC LIMIT 1").get(symbol))?.data;
  }
  recentQuotes(symbol, count = 2) {
    return this.db.prepare("SELECT data FROM quotes WHERE symbol=? ORDER BY observed DESC LIMIT ?")
      .all(symbol, count).map((r) => parse(r.data));
  }

  scanState(symbol, detail, last = null, cursor = null) {
    this.db.prepare(`UPDATE markets SET scan_state=?,last_processed=coalesce(?,last_processed),
      historical_cursor=coalesce(?,historical_cursor) WHERE symbol=?`)
      .run(stringify(detail), last, cursor, symbol);
  }

  markets() {
    return this.db.prepare(`SELECT symbol,active,specification,scan_state,last_processed,historical_cursor
      FROM markets ORDER BY active DESC,last_processed,symbol`).all().map((row) =>
      ({ ...row, specification: parse(row.specification), scan_state: parse(row.scan_state) }));
  }
  market(symbol) {
    const row = this.db.prepare("SELECT * FROM markets WHERE symbol=?").get(symbol);
    return row ? { ...row, specification: parse(row.specification), scan_state: parse(row.scan_state) } : null;
  }

  saveCandles(symbol, bars, through) {
    const write = this.db.prepare("INSERT OR IGNORE INTO candles VALUES (?,?,?,?,?,?,?)");
    this.batch(() => {
      for (const bar of bars) {
        if (bar.time + 60 <= through) write.run(symbol, bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume);
      }
    });
  }
  bars(symbol, start = 0, end = 2 ** 44, limit = 172800) {
    return this.db.prepare(`SELECT opening AS time,o AS open,h AS high,l AS low,c AS close,v AS volume FROM candles
      WHERE symbol=? AND opening>=? AND opening<? ORDER BY opening DESC LIMIT ?`).all(symbol, start, end, limit).reverse();
  }
  bounds(symbol) {
    return this.db.prepare("SELECT min(opening) AS first,max(opening) AS last FROM candles WHERE symbol=?").get(symbol);
  }

  funding(symbol, data) {
    const write = this.db.prepare("INSERT OR IGNORE INTO rates VALUES (?,?,?)");
    this.batch(() => {
      for (const [time, value] of data) write.run(symbol, time, value);
    });
  }
  rates(symbol, from, through) {
    return Object.fromEntries(this.db.prepare("SELECT settlement,rate FROM rates WHERE symbol=? AND settlement>=? AND settlement<=?")
      .all(symbol, from, through).map((row) => [row.settlement, row.rate]));
  }

  recordTrades(rows) {
    const write = this.db.prepare("INSERT OR IGNORE INTO trades VALUES (?,?,?,?,?,?)");
    this.batch(() => {
      for (const t of rows) write.run(t.symbol, t.key, t.time, t.price, t.quantity, t.source);
    });
  }

  decision({ symbol, horizon, anchor, created, starts, expires, model = null, candidate = null, data }) {
    const id = digest(`${symbol}:${horizon}:${anchor}`).slice(0, 28);
    const result = this.db.prepare("INSERT OR IGNORE INTO predictions VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(id, symbol, horizon, anchor, created, starts, expires, model, candidate, stringify(data));
    return result.changes ? id : null;
  }
  decisions(symbol, limit = 48) {
    return this.db.prepare(`SELECT p.*,o.data AS outcome FROM predictions p LEFT JOIN outcomes o ON o.prediction_id=p.id
      WHERE p.symbol=? ORDER BY p.anchor DESC,p.horizon LIMIT ?`).all(symbol, limit)
      .map((row) => ({ ...decode(row), outcome: row.outcome ? parse(row.outcome) : null }));
  }
  latest() {
    return this.db.prepare(`SELECT p.* FROM markets m CROSS JOIN (SELECT 5 AS h UNION ALL SELECT 15 UNION ALL SELECT 30 UNION ALL SELECT 60) horizons
      JOIN predictions p ON p.id=(SELECT id FROM predictions WHERE symbol=m.symbol AND horizon=horizons.h
      ORDER BY anchor DESC LIMIT 1) WHERE m.active=1`).all().map(decode);
  }
  due(symbol, through, limit = 180) {
    return this.db.prepare(`SELECT p.* FROM predictions p WHERE p.symbol=? AND p.expires<=?
      AND NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.prediction_id=p.id) ORDER BY p.expires LIMIT ?`)
      .all(symbol, through, limit).map(decode);
  }
  resolve(id, time, data) {
    this.db.prepare("INSERT OR IGNORE INTO outcomes VALUES (?,?,?)").run(id, time, stringify(data));
  }
  expiredUnresolved(now) {
    this.db.prepare(`INSERT OR IGNORE INTO outcomes
      SELECT id, ?, '{"status":"unresolved","reason":"Future candles unavailable after reconciliation window"}'
      FROM predictions WHERE expires<?`).run(now, now - 3 * 86400);
  }

  model(id) {
    if (!id) return null;
    const row = this.db.prepare("SELECT * FROM models WHERE id=?").get(id);
    if (!row || digest(row.artifact) !== row.artifact_hash) return null;
    return { ...row, artifact: parse(row.artifact) };
  }
  candidate(symbol, horizon) {
    const row = this.db.prepare(`SELECT id FROM models WHERE symbol=? AND horizon=? AND offline_pass=1
      AND NOT EXISTS (SELECT 1 FROM model_events e WHERE e.model_id=models.id AND e.state IN ('promoted','rejected','rolled_back'))
      ORDER BY created DESC LIMIT 1`).get(symbol, horizon);
    return this.model(row?.id);
  }
  active(symbol, horizon) {
    const row = this.db.prepare("SELECT * FROM active_models WHERE symbol=? AND horizon=?").get(symbol, horizon);
    if (!row) return null;
    const model = this.model(row.model_id);
    return model ? { ...row, model } : null;
  }
  register(artifact, now, passed) {
    const serialized = stringify(artifact);
    const hash = digest(serialized), id = `${VERSION}-${hash.slice(0, 16)}`;
    this.batch(() => {
      const insert = this.db.prepare("INSERT OR IGNORE INTO models VALUES (?,?,?,?,?,?,?,?)")
        .run(id, artifact.symbol, artifact.horizon, now, artifact.dataThrough, Number(passed), hash, serialized);
      if (insert.changes) this.event({ id, ...artifact }, now, passed ? "shadow" : "offline_rejected",
        passed ? "Offline gates passed; forward evidence required" : "Offline calibration or economic gate failed");
    });
    return id;
  }
  event(model, time, state, details) {
    this.db.prepare("INSERT INTO model_events(created,model_id,symbol,horizon,state,details) VALUES (?,?,?,?,?,?)")
      .run(time, model.id, model.symbol, model.horizon, state, stringify(details));
  }
  promote(candidate, active, now, gates, allowed) {
    if (!allowed || !candidate.offline_pass || !gates.okay) return false;
    this.batch(() => {
      this.db.prepare("INSERT OR REPLACE INTO active_models VALUES (?,?,?,?,?)")
        .run(candidate.symbol, candidate.horizon, candidate.id, active?.model_id ?? null, now);
      this.event(candidate, now, "promoted", gates);
    });
    return true;
  }
  rollback(active, time, reasons) {
    const previous = this.model(active.prior_id);
    this.batch(() => {
      if (previous) this.db.prepare("UPDATE active_models SET model_id=?,prior_id=NULL,promoted=? WHERE symbol=? AND horizon=?")
        .run(previous.id, time, active.symbol, active.horizon);
      else this.db.prepare("DELETE FROM active_models WHERE symbol=? AND horizon=?").run(active.symbol, active.horizon);
      this.event(active.model, time, "rolled_back", reasons);
    });
  }
  evidence(model, role, limit = 2400) {
    const field = role === "candidate" ? "candidate_id" : "model_id";
    return this.db.prepare(`SELECT p.starts,p.expires,p.created,p.data,o.data AS resolved FROM predictions p
      INNER JOIN outcomes o ON o.prediction_id=p.id WHERE p.${field}=? AND p.created>=? ORDER BY p.starts DESC LIMIT ?`)
      .all(model.id, model.created, limit).reverse()
      .map((row) => ({ ...row, data: parse(row.data), resolved: parse(row.resolved) }));
  }

  attempt(symbol, horizon, time, detail) {
    this.db.prepare("INSERT OR REPLACE INTO training_attempts VALUES (?,?,?,?)").run(symbol, horizon, time, stringify(detail));
  }
  nextHorizon(symbol, before) {
    const attempts = new Map(this.db.prepare("SELECT horizon,attempted FROM training_attempts WHERE symbol=?").all(symbol)
      .map((row) => [row.horizon, row.attempted]));
    return HORIZONS.filter((h) => (attempts.get(h) ?? 0) < before)
      .sort((a, b) => (attempts.get(a) ?? 0) - (attempts.get(b) ?? 0))[0];
  }
  research(symbol) {
    const events = this.db.prepare("SELECT * FROM model_events WHERE symbol=? ORDER BY sequence DESC LIMIT 48").all(symbol)
      .map((row) => ({ ...row, details: parse(row.details) }));
    return HORIZONS.map((horizon) => {
      const row = this.db.prepare("SELECT * FROM models WHERE symbol=? AND horizon=? ORDER BY created DESC LIMIT 1").get(symbol, horizon);
      const m = this.model(row?.id);
      const active = this.active(symbol, horizon);
      const attempt = this.db.prepare("SELECT detail,attempted FROM training_attempts WHERE symbol=? AND horizon=?").get(symbol, horizon);
      return { horizon, active: active?.model_id ?? null, version: m?.id ?? null, dataThrough: m?.data_through,
        holdout: m?.artifact?.validation, volatilityTest: m?.artifact?.volValidation, paper: m?.artifact?.paper,
        innovationTest: m?.artifact?.innovationTest, dataset: m?.artifact?.dataset, events: events.filter((event) => event.horizon === horizon),
        attempt: attempt && { time: attempt.attempted, detail: parse(attempt.detail) } };
    });
  }
  prune(before) {
    this.db.prepare("DELETE FROM quotes WHERE observed<?").run(before);
    this.db.prepare("DELETE FROM trades WHERE time_us<?").run(before * 1e6);
  }
  close() { this.db.close(); }
}
