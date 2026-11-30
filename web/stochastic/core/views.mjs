import { presentation } from "./engine.mjs";

function surfaced(row, status, store, market = null) {
  const result = presentation(row, status.now);
  if (!result || !["LONG", "SHORT"].includes(result.decision)) return result;
  let reason = null;
  if (!status.enabled || ["Stopped", "Waiting for Delta"].includes(status.state)) reason = "Research scanner unavailable";
  else {
    const current = market ?? store.market(row.symbol);
    if (!current?.active || (current.scan_state.liquidity === "Rejected" && current.scan_state.at >= row.created)) {
      reason = current?.scan_state.reason ?? "Market no longer active";
    } else if (!row.model_id || store.active(row.symbol, row.horizon)?.model_id !== row.model_id) {
      reason = "Model approval changed since prediction";
    }
  }
  return reason ? { ...result, decision: "NO TRADE", reason, rank: null } : result;
}

export function marketView(store, status) {
  const grouped = new Map();
  for (const row of store.latest()) {
    if (!grouped.has(row.symbol)) grouped.set(row.symbol, []);
    grouped.get(row.symbol).push(surfaced(row, status, store));
  }
  return store.markets().filter((row) => row.active).map(({ symbol, specification, scan_state }) => {
    const forecasts = (grouped.get(symbol) ?? []).sort((a, b) => a.horizon - b.horizon).map((row) => {
      const { champion, challenger, quote, context, levels, volatility, simulation, ...publicData } = row;
      return { ...publicData, targetFirst: champion?.best.p[0] ?? null, netReturn: champion?.best.ev ?? null,
        uncertainty: simulation ? Math.max(simulation.long.convergence, simulation.short.convergence) : null };
    });
    const best = forecasts.filter((row) => row.rank !== null).sort((a, b) => b.rank - a.rank)[0];
    return { symbol, asset: specification.asset, type: specification.type, scan: scan_state,
      quote: store.latestQuote(symbol) ?? null, best: best ?? null, forecasts };
  });
}

export function detailView(store, status, market, rows, research) {
  const { symbol } = market;
  const horizons = [...new Set(rows.map((row) => row.horizon))];
  const latest = horizons.map((h) => rows.find((row) => row.horizon === h)).filter(Boolean)
    .map((row) => ({ ...surfaced(row, status, store, market), research: row.data.research }));
  const journal = rows.map((row) => ({ id: row.id, created: row.created, starts: row.starts, expires: row.expires, horizon: row.horizon,
    model: row.model_id, candidate: row.candidate_id, decision: row.data.decision, reason: row.data.reason, outcome: row.outcome }));
  return { market, latest, journal, quote: store.latestQuote(symbol) ?? null, research };
}
