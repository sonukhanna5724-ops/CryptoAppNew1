CREATE TABLE candles (
    symbol TEXT NOT NULL,
    resolution TEXT NOT NULL,
    started INTEGER NOT NULL,
    open REAL NOT NULL CHECK(open > 0),
    high REAL NOT NULL CHECK(high >= open AND high >= close AND high >= low),
    low REAL NOT NULL CHECK(low <= open AND low <= close AND low > 0),
    close REAL NOT NULL CHECK(close > 0),
    volume REAL CHECK(volume >= 0),
    source TEXT NOT NULL CHECK(source IN ('rest', 'ws')),
    final INTEGER NOT NULL CHECK(final IN (0, 1)),
    event_us INTEGER NOT NULL,
    received_us INTEGER NOT NULL,
    PRIMARY KEY (symbol, resolution, started)
) WITHOUT ROWID;

CREATE TABLE market_events (
    kind TEXT NOT NULL,
    symbol TEXT NOT NULL,
    identity TEXT NOT NULL,
    event_us INTEGER NOT NULL,
    received_us INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (kind, symbol, identity)
) WITHOUT ROWID;
CREATE INDEX market_events_time ON market_events(event_us);
CREATE INDEX market_events_latest ON market_events(symbol, kind, event_us DESC);

CREATE TABLE products (
    symbol TEXT PRIMARY KEY,
    kind TEXT,
    description TEXT,
    index_symbol TEXT,
    taker_fee REAL,
    updated INTEGER NOT NULL
);

CREATE TABLE health (component TEXT PRIMARY KEY, status TEXT NOT NULL, checked INTEGER NOT NULL, detail TEXT);
CREATE TABLE health_log (id INTEGER PRIMARY KEY, component TEXT NOT NULL, status TEXT NOT NULL, checked INTEGER NOT NULL, detail TEXT);
CREATE INDEX health_log_time ON health_log(checked);

CREATE TABLE models (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('long', 'short')),
    horizon INTEGER NOT NULL CHECK(horizon > 0),
    feature_version TEXT NOT NULL,
    policy_version TEXT NOT NULL,
    trained INTEGER NOT NULL,
    data_end INTEGER NOT NULL,
    artifact TEXT NOT NULL,
    digest TEXT NOT NULL,
    evaluation TEXT NOT NULL
);
CREATE INDEX model_run ON models(symbol, direction, horizon, trained DESC);

CREATE TABLE training_runs (
    id INTEGER PRIMARY KEY, started INTEGER NOT NULL, finished INTEGER NOT NULL,
    symbol TEXT NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL
);

CREATE TABLE predictions (
    id TEXT PRIMARY KEY,
    model_id TEXT NOT NULL REFERENCES models(id),
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('long', 'short')),
    horizon INTEGER NOT NULL,
    predicted INTEGER NOT NULL,
    recorded INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    entry REAL NOT NULL,
    target REAL NOT NULL,
    stop REAL NOT NULL,
    p_target REAL NOT NULL CHECK(p_target BETWEEN 0 AND 1),
    p_stop REAL NOT NULL CHECK(p_stop BETWEEN 0 AND 1),
    p_neither REAL NOT NULL CHECK(p_neither BETWEEN 0 AND 1),
    ev REAL NOT NULL,
    cost REAL NOT NULL CHECK(cost >= 0),
    regime TEXT NOT NULL,
    spread_available INTEGER NOT NULL CHECK(spread_available IN (0, 1)),
    features TEXT NOT NULL,
    explanation TEXT NOT NULL,
    CHECK(abs(p_target + p_stop + p_neither - 1) < 0.000001),
    UNIQUE (model_id, predicted)
);
CREATE INDEX predictions_lookup ON predictions(symbol, predicted DESC);

CREATE TABLE outcomes (
    prediction_id TEXT PRIMARY KEY REFERENCES predictions(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('target','stop','neither','data_gap')),
    exited INTEGER NOT NULL,
    exit_price REAL,
    gross_return REAL,
    net_return REAL,
    brier REAL,
    ambiguous INTEGER NOT NULL CHECK(ambiguous IN (0, 1)),
    recorded INTEGER NOT NULL
);

CREATE TABLE paper_positions (
    prediction_id TEXT PRIMARY KEY REFERENCES predictions(id),
    opened INTEGER NOT NULL,
    notional REAL NOT NULL CHECK(notional > 0),
    entry REAL NOT NULL CHECK(entry > 0),
    closed INTEGER,
    status TEXT NOT NULL CHECK(status IN ('open','closed','void')),
    pnl REAL,
    costs REAL
);

CREATE TABLE job_leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
