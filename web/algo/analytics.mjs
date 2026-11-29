const istDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});
export const day = (seconds) => istDay.format(seconds * 1000);

export function grouped(trades, key) {
  const groups = new Map();
  for (const t of trades) {
    const label = key(t);
    groups.set(label, (groups.get(label) ?? 0) + t.net);
  }
  return groups;
}

export function analyze(book) {
  const trades = book?.trades ?? [];
  let wins = 0, losses = 0, won = 0, lost = 0, grossProfit = 0, grossLoss = 0;
  let lossRun = 0, stopRun = 0, maxLoss = 0, maxStops = 0, rTotal = 0, highLevel = 1;
  for (const t of trades) {
    highLevel = Math.max(highLevel, t.level);
    if (t.net > 0) { wins++; won += t.net; }
    if (t.net < 0) { losses++; lost -= t.net; }
    grossProfit += Math.max(0, t.gross);
    grossLoss += Math.max(0, -t.gross);
    lossRun = t.net < 0 ? lossRun + 1 : 0;
    stopRun = t.reason === "Stop-loss hit" ? stopRun + 1 : 0;
    maxLoss = Math.max(maxLoss, lossRun);
    maxStops = Math.max(maxStops, stopRun);
    rTotal += t.rMultiple;
  }
  const events = book?.events ?? [];
  for (const e of events) if (e.type === "capital doubling") highLevel = Math.max(highLevel, e.to);
  return { count: trades.length, wins, losses, won, lost, grossProfit, grossLoss, maxLoss, maxStops, highLevel,
    winRate: trades.length ? wins / trades.length : null, profitFactor: lost ? won / lost : null,
    expectancy: trades.length ? (won - lost) / trades.length : null,
    avgWin: wins ? won / wins : null, avgLoss: losses ? -lost / losses : null,
    avgR: trades.length ? rTotal / trades.length : null,
    doubling: events.filter((e) => e.type === "capital doubling").length,
    resets: events.filter((e) => e.type === "capital reset").length };
}
