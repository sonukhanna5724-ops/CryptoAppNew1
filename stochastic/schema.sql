CREATE TABLE IF NOT EXISTS markets (
  symbol TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  specification TEXT NOT NULL,
  scan_state TEXT NOT NULL,
  updated INTEGER NOT NULL,
  last_processed INTEGER NOT NULL DEFAULT 0,
  historical_cursor INTEGER
);
CREATE INDEX IF NOT EXISTS market_priority ON markets(active, last_processed, symbol);
CREATE TABLE IF NOT EXISTS quotes (
  symbol TEXT NOT NULL, observed INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(symbol, observed)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS candles (
  symbol TEXT NOT NULL, opening INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL,
  l REAL NOT NULL, c REAL NOT NULL, v REAL,
  PRIMARY KEY(symbol, opening)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rates (
  symbol TEXT NOT NULL, settlement INTEGER NOT NULL, rate REAL NOT NULL,
  PRIMARY KEY(symbol, settlement)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS trades (
  symbol TEXT NOT NULL, event_key TEXT NOT NULL, time_us INTEGER NOT NULL, price REAL NOT NULL,
  quantity REAL, source TEXT NOT NULL, PRIMARY KEY(symbol, event_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS trades_time ON trades(time_us);
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY, symbol TEXT NOT NULL, horizon INTEGER NOT NULL, created INTEGER NOT NULL,
  data_through INTEGER NOT NULL, offline_pass INTEGER NOT NULL,
  artifact_hash TEXT NOT NULL, artifact TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_pair ON models(symbol,horizon,created DESC);
CREATE TABLE IF NOT EXISTS model_events (
  sequence INTEGER PRIMARY KEY, created INTEGER NOT NULL, model_id TEXT, symbol TEXT NOT NULL,
  horizon INTEGER NOT NULL, state TEXT NOT NULL, details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS active_models (
  symbol TEXT NOT NULL, horizon INTEGER NOT NULL, model_id TEXT NOT NULL REFERENCES models(id),
  prior_id TEXT REFERENCES models(id), promoted INTEGER NOT NULL,
  PRIMARY KEY(symbol,horizon)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS training_attempts (
  symbol TEXT NOT NULL, horizon INTEGER NOT NULL, attempted INTEGER NOT NULL, detail TEXT NOT NULL,
  PRIMARY KEY(symbol,horizon)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY, symbol TEXT NOT NULL, horizon INTEGER NOT NULL,
  anchor INTEGER NOT NULL, created INTEGER NOT NULL, starts INTEGER NOT NULL, expires INTEGER NOT NULL,
  model_id TEXT REFERENCES models(id), candidate_id TEXT REFERENCES models(id), data TEXT NOT NULL,
  UNIQUE(symbol,horizon,anchor)
);
CREATE INDEX IF NOT EXISTS latest_prediction ON predictions(symbol, horizon, anchor DESC);
CREATE INDEX IF NOT EXISTS due_predictions ON predictions(symbol, expires);
CREATE INDEX IF NOT EXISTS candidate_predictions ON predictions(candidate_id, starts);
CREATE INDEX IF NOT EXISTS champion_predictions ON predictions(model_id, starts);
CREATE TABLE IF NOT EXISTS outcomes (
  prediction_id TEXT PRIMARY KEY REFERENCES predictions(id), resolved INTEGER NOT NULL, data TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS predictions_no_update BEFORE UPDATE ON predictions
BEGIN SELECT RAISE(ABORT, 'Prediction journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS predictions_no_delete BEFORE DELETE ON predictions
BEGIN SELECT RAISE(ABORT, 'Prediction journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS outcomes_no_update BEFORE UPDATE ON outcomes
BEGIN SELECT RAISE(ABORT, 'Outcome journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS outcomes_no_delete BEFORE DELETE ON outcomes
BEGIN SELECT RAISE(ABORT, 'Outcome journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_no_update BEFORE UPDATE ON models
BEGIN SELECT RAISE(ABORT, 'Model artifact is immutable'); END;
CREATE TRIGGER IF NOT EXISTS model_no_delete BEFORE DELETE ON models
BEGIN SELECT RAISE(ABORT, 'Model artifact is immutable'); END;
CREATE TABLE IF NOT EXISTS engine_state (key TEXT PRIMARY KEY, data TEXT NOT NULL);
PRAGMA user_version=1;
