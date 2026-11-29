"""SQLite migrations, atomic collection writes and validated research artifacts."""
import hashlib
import json
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import astuple
from pathlib import Path


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.execute("PRAGMA journal_mode=WAL")
            migrations = Path(__file__).with_name("migrations")
            for path in sorted(migrations.glob("[0-9]*.sql")):
                version = int(path.name.split("_", 1)[0])
                # A simultaneous process may have migrated while this process waited on the writer lock.
                db.execute("BEGIN IMMEDIATE")
                current = db.execute("PRAGMA user_version").fetchone()[0]
                if version > current:
                    statement = ""
                    for line in path.read_text(encoding="utf-8").splitlines(keepends=True):
                        statement += line
                        if sqlite3.complete_statement(statement):
                            db.execute(statement)
                            statement = ""
                    if statement.strip():
                        raise ValueError(f"Incomplete SQLite migration: {path.name}")
                    db.execute(f"PRAGMA user_version={version}")
                db.commit()

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    def candles(self, symbol, resolution="1m", start=0, end=2**62, limit=130_000, final=True):
        condition = "AND final=1" if final else ""
        with self.connection() as db:
            return list(reversed(db.execute(
                f"SELECT * FROM candles WHERE symbol=? AND resolution=? AND started BETWEEN ? AND ? {condition} "
                "ORDER BY started DESC LIMIT ?", (symbol, resolution, start, end, limit)
            ).fetchall()))

    def write_market(self, candles=(), events=()):
        with self.connection() as db:
            db.executemany(
                """INSERT INTO candles VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(symbol,resolution,started) DO UPDATE SET
                open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,
                volume=excluded.volume,source=excluded.source,final=excluded.final,
                event_us=excluded.event_us,received_us=excluded.received_us
                WHERE excluded.final > candles.final OR
                 (excluded.final=candles.final AND excluded.event_us > candles.event_us)""",
                ((c.symbol, c.resolution, c.started, c.open, c.high, c.low, c.close, c.volume,
                  c.source, c.final, c.event_us, c.received_us) for c in candles),
            )
            db.executemany(
                "INSERT OR IGNORE INTO market_events VALUES (?,?,?,?,?,?)",
                ((e.kind, e.symbol, e.identity, e.event_us, e.received_us, encoded(e.payload)) for e in events),
            )

    def product_catalog(self, products, now):
        with self.connection() as db:
            db.execute("DELETE FROM products")
            db.executemany("INSERT INTO products VALUES (?,?,?,?,?,?)",
                           ((*astuple(product), now) for product in products))

    def latest_event(self, symbol, kind, cutoff_us):
        with self.connection() as db:
            row = db.execute(
                "SELECT * FROM market_events WHERE symbol=? AND kind=? AND event_us<=? AND received_us<=? "
                "ORDER BY event_us DESC LIMIT 1", (symbol, kind, cutoff_us, cutoff_us)).fetchone()
        return None if row is None else {**dict(row), "payload": json.loads(row["payload"])}

    def health(self, component, status, checked=None, detail=None):
        checked = int(time.time()) if checked is None else checked
        with self.connection() as db:
            previous = db.execute("SELECT status,detail FROM health WHERE component=?", (component,)).fetchone()
            if previous is None or tuple(previous) != (status, detail):
                db.execute("INSERT INTO health_log(component,status,checked,detail) VALUES(?,?,?,?)",
                           (component, status, checked, detail))
            db.execute("INSERT INTO health VALUES (?,?,?,?) ON CONFLICT(component) DO UPDATE SET "
                       "status=excluded.status,checked=excluded.checked,detail=excluded.detail",
                       (component, status, checked, detail))

    def prune(self, now, event_days, history_days):
        with self.connection() as db:
            db.execute("DELETE FROM market_events WHERE event_us < ?", ((now - event_days * 86400) * 1_000_000,))
            db.execute("DELETE FROM health_log WHERE checked < ?", (now - 30 * 86400,))
            # Keep inputs for all persisted research predictions, even when the rolling feed expires.
            db.execute("DELETE FROM candles WHERE final=0 AND started < ?", (now - event_days * 86400,))
            db.execute("""DELETE FROM candles WHERE started < ?
                       AND started < COALESCE((SELECT min(predicted)-86400 FROM predictions), ?)""",
                       (now - history_days * 86400, now))

    def put_model(self, symbol, direction, horizon, feature_version, policy_version, trained, data_end, artifact, evaluation):
        artifact_text = encoded(artifact)
        identifier = digest(encoded([symbol, direction, horizon, feature_version, policy_version,
                                     data_end, digest(artifact_text)]))[:24]
        with self.connection() as db:
            db.execute("INSERT OR IGNORE INTO models VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                       (identifier, symbol, direction, horizon, feature_version, policy_version, trained,
                        data_end, artifact_text, digest(artifact_text), encoded(evaluation)))
        return identifier

    def training_run(self, started, finished, symbol, status, detail):
        with self.connection() as db:
            db.execute("INSERT INTO training_runs(started,finished,symbol,status,detail) VALUES(?,?,?,?,?)",
                       (started, finished, symbol, status, encoded(detail)))

    def current_models(self, symbol):
        with self.connection() as db:
            rows = db.execute("SELECT * FROM models WHERE symbol=? ORDER BY trained DESC, data_end DESC, id DESC LIMIT 48",
                              (symbol,)).fetchall()
        models = {}
        for row in rows:
            key = (row["direction"], row["horizon"])
            if key in models:
                continue
            if digest(row["artifact"]) != row["digest"]:
                continue
            models[key] = {**dict(row), "artifact": json.loads(row["artifact"]),
                           "evaluation": json.loads(row["evaluation"])}
        return models

    def lease(self, name, owner, now, duration):
        with self.connection() as db:
            result = db.execute(
                "INSERT INTO job_leases VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,"
                "expires=excluded.expires WHERE job_leases.owner=excluded.owner OR job_leases.expires<=?",
                (name, owner, now + duration, now),
            )
            return result.rowcount == 1

    def release_lease(self, name, owner):
        with self.connection() as db:
            db.execute("DELETE FROM job_leases WHERE name=? AND owner=?", (name, owner))
