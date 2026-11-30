"""SQLite cache and append-only forecasting journal."""
from contextlib import closing, contextmanager
import json
import sqlite3


class Store:
    def __init__(self, path):
        self.path = path
        # CREATE IF NOT EXISTS lets an interrupted first start recover.
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS candle (
                    symbol TEXT, frame TEXT, time INTEGER, payload TEXT NOT NULL, PRIMARY KEY(symbol,frame,time)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS forecast (
                    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, profile TEXT NOT NULL,
                    anchor INTEGER NOT NULL, ends INTEGER NOT NULL, document TEXT NOT NULL,
                    UNIQUE(symbol,profile,anchor)
                );
                CREATE INDEX IF NOT EXISTS forecast_due ON forecast(symbol,profile,ends);
                CREATE INDEX IF NOT EXISTS forecast_scan ON forecast(profile,anchor);
                CREATE TABLE IF NOT EXISTS outcome (
                    id TEXT PRIMARY KEY REFERENCES forecast(id), document TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS evaluation (
                    symbol TEXT, profile TEXT, through INTEGER, document TEXT NOT NULL,
                    PRIMARY KEY(symbol,profile,through)
                );
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.path, timeout=8)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                yield db

    def cache(self, symbol, frame, rows):
        with self.connect() as db:
            db.executemany("INSERT OR IGNORE INTO candle VALUES (?,?,?,?)",
                           [(symbol, frame, bar.time, json.dumps(vars(bar))) for bar in rows])

    def candles(self, symbol, frame, start, end):
        from .market import Candle

        with self.connect() as db:
            return [Candle(**json.loads(row[0])) for row in db.execute(
                "SELECT payload FROM candle WHERE symbol=? AND frame=? AND time>=? AND time<? ORDER BY time",
                (symbol, frame, start, end))]

    def record(self, row):
        with self.connect() as db:
            return db.execute("INSERT OR IGNORE INTO forecast VALUES (?,?,?,?,?,?)",
                              (row["id"], row["symbol"], row["profile"], row["anchor"],
                               row["ends"], json.dumps(row, allow_nan=False))).rowcount == 1

    def exact(self, symbol, profile, anchor):
        with self.connect() as db:
            value = db.execute("SELECT document FROM forecast WHERE symbol=? AND profile=? AND anchor=?",
                               (symbol, profile, anchor)).fetchone()
        return json.loads(value[0]) if value else None

    def journal(self, symbol, profile, limit=36):
        with self.connect() as db:
            return [{"prediction": json.loads(row), "outcome": json.loads(outcome) if outcome else None}
                    for row, outcome in db.execute("""SELECT f.document,o.document FROM forecast f
                        LEFT JOIN outcome o ON f.id=o.id WHERE f.symbol=? AND f.profile=?
                        ORDER BY f.anchor DESC LIMIT ?""", (symbol, profile, limit))]

    def due(self, symbol, profile, through):
        with self.connect() as db:
            return [json.loads(x[0]) for x in db.execute("""SELECT f.document FROM forecast f
                LEFT JOIN outcome o ON f.id=o.id WHERE f.symbol=? AND f.profile=? AND f.ends<=?
                AND o.id IS NULL ORDER BY f.ends DESC LIMIT 4""", (symbol, profile, through))]

    def resolve(self, id_, document):
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO outcome VALUES (?,?)", (id_, json.dumps(document, allow_nan=False)))

    def evaluation(self, symbol, profile, through):
        with self.connect() as db:
            row = db.execute("""SELECT document FROM evaluation WHERE symbol=? AND profile=? AND through<?
                ORDER BY through DESC LIMIT 1""", (symbol, profile, through)).fetchone()
        return json.loads(row[0]) if row else None

    def save_evaluation(self, symbol, profile, report):
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO evaluation VALUES (?,?,?,?)",
                       (symbol, profile, report["through"], json.dumps(report, allow_nan=False)))

    def latest(self, profile, anchor):
        with self.connect() as db:
            return {s: json.loads(d) for s, d in db.execute(
                "SELECT symbol,json_remove(document,'$.historical','$.forecast') FROM forecast WHERE profile=? AND anchor=?", (profile, anchor))}
