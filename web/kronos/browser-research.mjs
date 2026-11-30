export function contiguous(rows, start, end, step) {
  return rows.length === (end - start) / step && rows.every((row, i) => row.time === start + step * i);
}

export function validated(rows, start, end, step) {
  const found = new Map(), invalid = new Set();
  for (const row of rows) {
    const { time, open, high, low, close, volume } = row;
    if (time < start || time >= end || time % step || !(low > 0 && low <= Math.min(open, close) &&
        high >= Math.max(open, close) && Number.isFinite(volume) && volume >= 0)) continue;
    const earlier = found.get(time);
    if (earlier && ["open", "high", "low", "close", "volume"].some((key) => row[key] !== earlier[key])) invalid.add(time);
    found.set(time, row);
  }
  return [...found.values()].filter((row) => !invalid.has(row.time)).sort((a, b) => a.time - b.time);
}

function average(values) { return values.reduce((sum, v) => sum + v, 0) / values.length; }
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b), pos = (sorted.length - 1) * p;
  const left = sorted[Math.floor(pos)], right = sorted[Math.ceil(pos)];
  return left + (right - left) * (pos % 1);
}

export function summarize(paths, reference, anchor, step) {
  if (paths.some((path) => path.some((bar) => bar.some((value) => !Number.isFinite(value) || value <= 0)))) {
    throw new Error("Kronos produced an invalid sampled price.");
  }
  const terminal = paths.map((path) => path.at(-1)[3]);
  const returns = terminal.map((price) => price / reference - 1);
  const expectedReturn = average(returns);
  const forecast = paths[0].map((_, i) => {
    const [open, high, low, close] = [0, 1, 2, 3].map((j) => percentile(paths.map((path) => path[i][j]), .5));
    const closes = paths.map((path) => path[i][3]);
    return { time: anchor + i * step, open, high: Math.max(high, open, close), low: Math.min(low, open, close),
      close, q10: percentile(closes, .1), q90: percentile(closes, .9) };
  });
  return { reference, forecast, forecastPrice: average(terminal), expectedReturn,
    volatility: Math.sqrt(average(returns.map((v) => (v - expectedReturn) ** 2))),
    upside: percentile(returns, .9), downside: percentile(returns, .1),
    upSample: returns.filter((r) => r > 0).length / paths.length,
    downSample: returns.filter((r) => r < 0).length / paths.length,
    flatSample: returns.filter((r) => r === 0).length / paths.length,
    tradeReturn: average(paths.map((path) => path.at(-1)[3] / path[1][0] - 1)) };
}
