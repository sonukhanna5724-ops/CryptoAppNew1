import { createHash } from "node:crypto";
import { HORIZONS, WINDOW, VERSION, barriers, contiguous, expected, features, outcome } from "./features.mjs";
import { compareVolatility, innovationTest, mean, quantile, random, seedFor, variance } from "./math.mjs";

export const POLICY = "sq-gates-v1";
export const KINDS = ["direction", "long", "short"];
const EPS = 1e-12;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function softmax(logits, temperature = 1) {
  const m = Math.max(...logits);
  const weights = logits.map((x) => Math.exp((x - m) / temperature));
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => w / sum);
}

function scale(rows, i) {
  const values = rows.map((row) => row.x[i]);
  return [mean(values), Math.max(Math.sqrt(variance(values)), 1e-8)];
}

function values(x, scaling) {
  return x.map((value, i) => clamp((value - scaling[i][0]) / scaling[i][1], -8, 8));
}

function logits(model, x) {
  const z = values(x, model.scaling);
  if (model.kind === "logit") return model.weights.map((row, c) =>
    model.offset[c] + row.reduce((sum, weight, i) => sum + weight * z[i], 0));
  const raw = model.offset.slice();
  for (const { column, at, left, right, c } of model.stumps) raw[c] += z[column] <= at ? left : right;
  return raw;
}

export function predict(model, x) {
  return softmax(logits(model, x), model.temperature);
}

export function baseline(rows, key) {
  const counts = [1, 1, 1];
  for (const row of rows) counts[row[key]]++;
  return counts.map((n) => n / (rows.length + 3));
}

export function fit(rows, key, method) {
  if (rows.length < 20) throw new Error("Insufficient labeled samples.");
  const scaling = rows[0].x.map((_, i) => scale(rows, i));
  const vectors = rows.map((row) => values(row.x, scaling));
  const base = baseline(rows, key);
  const model = { kind: method, scaling, offset: base.map(Math.log), temperature: 1, baseline: base };
  if (method === "logit") {
    model.weights = [0, 1, 2].map(() => vectors[0].map(() => 0));
    for (let step = 0; step < 85; step++) {
      const gradients = model.weights.map((row) => row.map((w) => 0.08 * w));
      const interceptGradient = [0, 0, 0];
      for (let i = 0; i < rows.length; i++) {
        const z = vectors[i];
        const p = softmax(model.weights.map((row, c) => model.offset[c] + row.reduce((n, w, j) => n + w * z[j], 0)));
        for (let c = 0; c < 3; c++) {
          const err = (p[c] - Number(rows[i][key] === c)) / rows.length;
          interceptGradient[c] += err;
          for (let j = 0; j < z.length; j++) gradients[c][j] += err * z[j];
        }
      }
      model.weights = model.weights.map((row, c) => row.map((w, j) => w - 0.22 * gradients[c][j]));
      model.offset = model.offset.map((value, c) => value - 0.22 * interceptGradient[c]);
    }
    return model;
  }
  model.stumps = [];
  const guesses = rows.map(() => model.offset.slice());
  const grid = vectors[0].flatMap((_, column) => [-1, -0.4, 0, 0.4, 1].map((at) => ({ column, at })));
  for (let step = 0; step < 24; step++) {
    const c = step % 3;
    const residuals = guesses.map((guess, i) => Number(rows[i][key] === c) - softmax(guess)[c]);
    const total = residuals.reduce((a, b) => a + b, 0);
    let best;
    for (const { column, at } of grid) {
      let n = 0, sum = 0;
      for (let i = 0; i < vectors.length; i++) if (vectors[i][column] <= at) { n++; sum += residuals[i]; }
      if (n < 10 || vectors.length - n < 10) continue;
      const rightSum = total - sum;
      const gain = sum ** 2 / n + rightSum ** 2 / (vectors.length - n);
      if (!best || gain > best.gain) {
        best = { column, c, at, gain, left: 0.55 * sum / n, right: 0.55 * rightSum / (vectors.length - n) };
      }
    }
    if (!best) continue;
    for (let i = 0; i < guesses.length; i++) guesses[i][c] += vectors[i][best.column] <= best.at ? best.left : best.right;
    delete best.gain;
    model.stumps.push(best);
  }
  return model;
}

export function calibrate(model, rows, key) {
  const raw = rows.map((row) => logits(model, row.x));
  let best = { temperature: 1, loss: Infinity };
  for (const temperature of [.5, .65, .8, 1, 1.25, 1.5, 2, 3, 4]) {
    const loss = mean(raw.map((z, i) => -Math.log(Math.max(EPS, softmax(z, temperature)[rows[i][key]]))));
    if (loss < best.loss) best = { temperature, loss };
  }
  return { ...model, temperature: best.temperature };
}

export function scores(observations) {
  const bins = [0, 1, 2].map(() => Array.from({ length: 8 }, () => ({ n: 0, forecast: 0, actual: 0 })));
  let brier = 0, loss = 0, correct = 0;
  for (const { p, actual } of observations) {
    brier += p.reduce((sum, value, i) => sum + (value - Number(i === actual)) ** 2, 0);
    loss -= Math.log(Math.max(EPS, p[actual]));
    const index = p.indexOf(Math.max(...p));
    correct += Number(index === actual);
    for (let i = 0; i < 3; i++) {
      const bin = bins[i][Math.min(7, Math.floor(p[i] * 8))];
      bin.n++;
      bin.forecast += p[i];
      bin.actual += Number(actual === i);
    }
  }
  const n = observations.length;
  const calibration = bins.map((group) => group.filter((bin) => bin.n)
    .map(({ n, forecast, actual }) => ({ n, forecast: forecast / n, actual: actual / n })));
  return { n, brier: n ? brier / n : null, logLoss: n ? loss / n : null, accuracy: n ? correct / n : null,
    ece: n ? Math.max(...calibration.map((group) => group.reduce((sum, b) => sum + b.n / n * Math.abs(b.actual - b.forecast), 0))) : null,
    calibration: calibration[0] };
}

export function samples(bars, horizon, tick, levelsConfig, maxRows = 8000) {
  const rows = [];
  const stride = Math.max(3, Math.floor(horizon / 3));
  for (let i = Math.max(WINDOW - 1, bars.length - maxRows * stride); i + horizon + 1 < bars.length; i += stride) {
    const input = bars.slice(i - WINDOW + 1, i + 1);
    const f = features(input);
    if (!f) continue;
    const future = bars.slice(i + 2, i + 2 + horizon);
    if (bars[i + 1].time !== f.featuresAt || future[0].time !== f.featuresAt + 60 || !contiguous(future)) continue;
    const reference = bars[i].close;
    const levels = barriers(reference, f.sigma, horizon, tick, levelsConfig.stop, levelsConfig.target);
    if (!levels) continue;
    const payoffLong = outcome(future, reference, levels.long, 1);
    const payoffShort = outcome(future, reference, levels.short, -1);
    const terminal = future.at(-1).close / reference - 1;
    rows.push({ t: f.featuresAt, end: f.featuresAt + (horizon + 1) * 60, x: f.vector, regime: f.regime, levels, reference,
      terminal, direction: terminal > 0 ? 0 : terminal < 0 ? 1 : 2,
      long: payoffLong.executable ? payoffLong.result : null, short: payoffShort.executable ? payoffShort.result : null,
      payoffLong, payoffShort });
  }
  return rows;
}

export function split(rows, first, second, finish = Infinity) {
  return {
    train: rows.filter((row) => row.end < first),
    validate: rows.filter((row) => row.t >= first && row.end < second),
    test: rows.filter((row) => row.t >= second && row.end < finish),
  };
}

export function independent(rows) {
  let last = -Infinity;
  return rows.filter((row) => {
    if (row.t < last) return false;
    last = row.end;
    return true;
  });
}

// Moving-block bootstrap with deterministic sampling. Values must be chronological and non-overlapping.
export function bootstrap(values, { alpha = 0.05, draws = 3000, block = 5, seed = 12 } = {}) {
  if (values.length < block || alpha * draws < 1) return null;
  const uniform = random(seed);
  const estimates = new Float64Array(draws);
  for (let i = 0; i < draws; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j += block) {
      const start = Math.floor(uniform() * values.length);
      for (let k = 0; k < Math.min(block, values.length - j); k++) sum += values[(start + k) % values.length];
    }
    estimates[i] = sum / values.length;
  }
  estimates.sort();
  return { estimate: mean(values), lower: quantile(estimates, alpha), upper: quantile(estimates, 1 - alpha) };
}

function evaluate(model, rows, key) {
  return scores(rows.map((row) => ({ p: predict(model, row.x), actual: row[key] })));
}

function usable(rows, key) { return rows.filter((row) => row[key] !== null); }

function trainKind(train, validation, type, key) {
  return calibrate(fit(usable(train, key), key, type), usable(validation, key), key);
}

export function action(models, f, reference, levels, costs) {
  const direction = predict(models.direction, f.vector);
  const sides = ["long", "short"].map((side) => {
    const p = predict(models[side], f.vector);
    const sign = side === "long" ? 1 : -1;
    return { side, p, ev: expected(p, reference, levels[side], sign, models[side].timeout, costs[side]) };
  });
  return { direction, sides, best: sides.slice().sort((a, b) => b.ev - a.ev)[0] };
}

function costFor(row, side, baseCost, interval, settlementRates) {
  const realized = side === "long" ? row.payoffLong : row.payoffShort;
  if (!realized.executable) return null;
  let funding = 0;
  if (interval > 0) {
    for (let boundary = (Math.floor(row.t / interval) + 1) * interval; boundary <= realized.at; boundary += interval) {
      const rate = settlementRates?.[boundary];
      if (!Number.isFinite(rate)) return null;
      funding += side === "long" ? rate : -rate;
    }
  }
  return { net: realized.rawReturn - baseCost - funding, funding };
}

function reportTrades(test, models, cost, interval, settlementRates, minimumEV) {
  let equity = 0, peak = 0, drawdown = 0, unavailable = 0;
  const trades = [], regimes = {};
  for (const row of test) {
    const estimate = action(models, { vector: row.x }, row.reference, row.levels, { long: cost, short: cost });
    const { side, ev } = estimate.best;
    if (!(ev > minimumEV)) continue;
    const realized = costFor(row, side, cost, interval, settlementRates);
    if (!realized) { unavailable++; continue; }
    equity += realized.net;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
    trades.push(realized.net);
    const group = regimes[row.regime] ?? { trades: 0, net: 0 };
    group.trades++;
    group.net += realized.net;
    regimes[row.regime] = group;
  }
  return { n: trades.length, net: equity, drawdown, unavailable, regimes, confidence: bootstrap(trades) };
}

export function train({ bars, symbol, horizon, tick, levelsConfig, cost, interval, settlementRates, previousCutoff = 0, minimumEV = 0 }) {
  if (!HORIZONS.includes(horizon) || !(cost >= 0)) throw new Error("Unsupported training horizon or costs.");
  const all = samples(bars, horizon, tick, levelsConfig);
  if (all.length < 200) return { reason: "Insufficient contiguous labeled samples", samples: all.length };
  const at = (fraction) => all[Math.floor(fraction * all.length)].t;
  const holdoutStart = Math.max(at(0.80), previousCutoff);
  const outer = split(all, at(0.60), holdoutStart);
  const outerTest = independent(outer.test);
  if (KINDS.some((key) => usable(outer.train, key).length < 60 || usable(outer.validate, key).length < 20 ||
    usable(outerTest, key).length < 15)) return { reason: "Insufficient purged or independent labels", samples: all.length };
  const models = {}, report = {};
  for (const key of KINDS) {
    const folds = [[.25, .35, .47], [.4, .5, .60]].map(([a, b, c]) => split(all, at(a), at(b), at(c)));
    const candidates = ["logit", "boost"].map((type) => {
      const foldScores = folds.filter((fold) => usable(fold.train, key).length >= 20 &&
        usable(fold.validate, key).length >= 10 && usable(independent(fold.test), key).length >= 10)
        .map((fold) => evaluate(trainKind(fold.train, fold.validate, type, key), usable(independent(fold.test), key), key));
      return { type, foldScores, loss: foldScores.length ? mean(foldScores.map((entry) => entry.logLoss)) : Infinity };
    }).sort((a, b) => a.loss - b.loss || Number(a.type === "boost") - Number(b.type === "boost"));
    const model = trainKind(outer.train, outer.validate, candidates[0].type, key);
    const conditional = outer.train.filter((row) => row[key] === 2);
    if (key !== "direction") {
      const property = key === "long" ? "payoffLong" : "payoffShort";
      model.timeout = conditional.length ? mean(conditional.map((row) => row[property].rawReturn)) : 0;
    }
    models[key] = model;
    const test = usable(outerTest, key);
    const performance = evaluate(model, test, key);
    const reference = scores(test.map((row) => ({ p: model.baseline, actual: row[key] })));
    const regime = Object.fromEntries([...new Set(test.map((row) => row.regime))].map((name) =>
      [name, evaluate(model, test.filter((row) => row.regime === name), key)]));
    report[key] = { selected: model.kind, candidates, performance, reference, regime };
  }
  let contiguousStart = bars.length - 1;
  while (contiguousStart > Math.max(0, bars.length - 3000) &&
    bars[contiguousStart].time === bars[contiguousStart - 1].time + 60) contiguousStart--;
  const volBars = bars.slice(contiguousStart);
  const dataset = createHash("sha256").update(JSON.stringify([VERSION, levelsConfig, symbol, horizon, bars])).digest("hex");
  return { dataset, symbol, horizon, featuresVersion: VERSION, tick, levelsConfig, minimumEV, models, validation: report, samples: all.length, testCount: outerTest.length,
    dataFrom: bars[0].time, dataThrough: bars.at(-1).time + 60,
    walkForward: { trainThrough: at(.60), calibrationThrough: holdoutStart }, volValidation: compareVolatility(volBars.slice(-1500)), innovationTest: innovationTest(volBars),
    paper: reportTrades(outerTest, models, cost, interval, settlementRates, minimumEV) };
}

export function offlineGates(candidate) {
  const models = candidate?.validation;
  if (!models) return false;
  return KINDS.every((key) => {
    const { performance, reference, candidates } = models[key];
    return performance.n >= 80 && performance.ece <= 0.08 && performance.brier < reference.brier &&
      performance.logLoss < reference.logLoss && candidates.some((model) => model.foldScores.length >= 2);
  }) && candidate.paper.n >= 25 && candidate.paper.confidence?.lower > 0 && candidate.paper.drawdown < 0.12;
}

export function shadowGate(observations, comparisons, key, existing = false) {
  const rows = independent(observations);
  if (rows.length < 100) return { okay: false, reason: "Need 100 independent post-training predictions" };
  const directional = scores(rows.map((row) => ({ p: row.p, actual: row.actual })));
  if (directional.ece > 0.08) return { okay: false, reason: "Forward directional calibration exceeded 0.08", directional };
  const barrierMetrics = Object.fromEntries(["long", "short"].map((side) => {
    const labels = rows.flatMap((row) => row.barriers?.[side] ? [row.barriers[side]] : []);
    return [side, { forecast: scores(labels), baseline: scores(labels.map(({ reference, actual }) => ({ p: reference, actual }))) }];
  }));
  if (Object.values(barrierMetrics).some(({ forecast, baseline }) =>
    forecast.n < 80 || forecast.ece > 0.08 || forecast.brier >= baseline.brier || forecast.logLoss >= baseline.logLoss)) {
    return { okay: false, reason: "Forward barrier calibration or baseline comparison failed", directional, barrierMetrics };
  }
  const count = Math.max(1, comparisons);
  const options = { alpha: 0.05 / count, draws: Math.min(600_000, Math.max(4000, 24 * count)), seed: seedFor(key) };
  if (options.alpha * options.draws < 1) return { okay: false, reason: "Bootstrap resolution insufficient at corrected significance" };
  const improvements = bootstrap(rows.map((row) => Math.log(Math.max(EPS, row.p[row.actual])) - Math.log(Math.max(EPS, row.reference[row.actual]))), options);
  const opportunities = rows.filter((row) => row.net !== null);
  if (opportunities.length < 40 || (existing && opportunities.some((row) => !Number.isFinite(row.competitorNet)))) {
    return { okay: false, reason: "Need 40 independent executable forward trades with paired costs", directional, improvements };
  }
  const returns = bootstrap(opportunities.map((row) => row.net), options);
  let cumulative = 0, peak = 0, drawdown = 0;
  for (const row of opportunities) {
    cumulative += row.net;
    peak = Math.max(peak, cumulative);
    drawdown = Math.max(drawdown, peak - cumulative);
  }
  const paired = existing ? bootstrap(opportunities.map((row) => row.net - row.competitorNet), options) : null;
  const okay = !!(improvements?.lower > 0 && returns?.lower > 0 && drawdown < 0.12 &&
    (!existing || paired?.lower >= 0));
  return { okay, reason: okay ? "Passed multiplicity-adjusted forward gates" : "Forward improvement, net return or drawdown gate failed",
    directional, barrierMetrics, improvements, returns, drawdown, paired };
}
