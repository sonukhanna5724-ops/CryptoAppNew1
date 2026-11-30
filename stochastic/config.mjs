import { resolve } from "node:path";

function setting(env, name, initial, low, high, whole = true) {
  const value = Number(env[name] ?? initial);
  if (!Number.isFinite(value) || value < low || value > high || (whole && !Number.isInteger(value))) {
    throw new Error(`${name} must be between ${low} and ${high}`);
  }
  return value;
}

export function config(env = process.env) {
  const get = (name, initial, low, high, whole) => setting(env, "SQ_" + name, initial, low, high, whole);
  return {
    bind: env.SQ_BIND ?? "127.0.0.1",
    port: get("PORT", 8071, 1024, 65535),
    database: resolve(env.SQ_DATABASE ?? ".stochastic-data/engine.sqlite"),
    scanSeconds: get("SCAN_SECONDS", 90, 30, 3600),
    maxQuoteAge: get("QUOTE_AGE", 90, 10, 600),
    batch: get("BATCH", 6, 1, 20),
    historyDays: get("HISTORY_DAYS", 30, 2, 120),
    historyPage: get("HISTORY_PAGE", 720, 180, 1000),
    simulations: get("PATHS", 384, 128, 4096),
    steps: get("STEPS", 4, 2, 12),
    turnoverPercentile: get("TURNOVER_PERCENTILE", 25, 0, 90),
    maxSpreadBps: get("MAX_SPREAD_BPS", 20, 1, 100, false),
    maxCostBps: get("MAX_COST_BPS", 55, 2, 300, false),
    slippageBps: get("SLIPPAGE_BPS", 3, 0, 100, false),
    stop: get("STOP_SIGMA", 1, 0.25, 5, false),
    target: get("TARGET_SIGMA", 1.5, 0.25, 8, false),
    minimumEV: get("MIN_EV_BPS", 5, 0, 200, false) / 10000,
    modelRefresh: get("MODEL_REFRESH_MINUTES", 720, 60, 10_080) * 60,
    autoPromote: get("AUTO_PROMOTE", 0, 0, 1) === 1,
    webSocket: get("WEBSOCKET", 1, 0, 1) === 1,
    enabled: get("ENABLED", 1, 0, 1) === 1,
  };
}
