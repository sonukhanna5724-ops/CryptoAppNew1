import { annualize, seedFor, simulate } from "./math.mjs";
import { HORIZONS, VERSION, barriers, contiguous, expected, outcome } from "./features.mjs";
import { action } from "./learning.mjs";
import { actualCost, forecastCosts } from "./exchange.mjs";

export function evaluateMarket({ spec, f, quote, context, settings, starts, models }) {
  const reference = quote.mid;
  const variant = (row, horizon, levels, side) => {
    const direction = side === "long" ? 1 : -1;
    const [lower, upper] = side === "long" ? [levels.stop, levels.target] : [levels.target, levels.stop];
    const drift = f.mean * 0.15;
    const args = { price: reference, drift, sigma: f.sigma, driftSE: f.standardError * 0.15, horizon, lower, upper, samples: settings.simulations };
    const seed = seedFor(`${spec.symbol}:${f.featuresAt}:${horizon}:${side}`);
    const coarse = simulate({ ...args, steps: settings.steps, seed });
    const fine = simulate({ ...args, steps: settings.steps * 2, seed: seed ^ 0x4F29AE, display: side === "long" ? 6 : 0 });
    const convergence = Math.max(...fine.probabilities.map((p, i) => Math.abs(p - coarse.probabilities[i])));
    const probabilities = side === "long" ? fine.probabilities : [fine.probabilities[1], fine.probabilities[0], fine.probabilities[2]];
    const intervals = side === "long" ? fine.intervals : [fine.intervals[1], fine.intervals[0], fine.intervals[2]];
    const ev = fine.timeoutMean === null ? null : expected(probabilities, reference, levels, direction, direction * fine.timeoutMean, row.costs[side]);
    return { ...fine, probabilities, intervals, convergence, estimatedEV: ev };
  };
  return HORIZONS.map((horizon) => {
    const levels = barriers(reference, f.sigma, horizon, Number(spec.tick), settings.stop, settings.target);
    const costs = forecastCosts(spec, quote, starts, horizon, settings);
    if (!levels || !costs) return { horizon, reason: !levels ? "Tick-aligned barriers unavailable" : "Funding input unavailable" };
    const entryRadius = Math.max(quote.spread / 2 + settings.slippageBps / 10000, f.sigma / 2);
    const base = {
      horizon, starts, reference, minimumEV: settings.minimumEV, signalExpires: Math.min(starts + horizon * 60, Math.floor(quote.exchangeTime + settings.maxQuoteAge)), entryZone: [reference * (1 - entryRadius), reference * (1 + entryRadius)], levels, costs,
      volatility: f.volatility, annualVol: annualize(f.sigma, 60), horizonVol: f.sigma * Math.sqrt(horizon),
      featuresAt: f.featuresAt, featureVersion: VERSION, regime: f.regime, f, quote, context,
    };
    const research = Object.fromEntries(["long", "short"].map((side) => [side, variant(base, horizon, levels[side], side)]));
    const window = models[horizon] ?? {};
    const comparable = starts === f.featuresAt + 60 &&
      Math.abs(Math.log(reference / f.lastClose)) <= Math.max(1.5 * f.sigma, quote.spread + Number(spec.tick) / reference);
    const compatibleModel = (model) => model?.artifact?.featuresVersion === VERSION &&
      model.artifact.tick === Number(spec.tick) && model.artifact.levelsConfig.stop === settings.stop &&
      model.artifact.levelsConfig.target === settings.target && model.artifact.minimumEV === settings.minimumEV;
    const apply = (model) => comparable && compatibleModel(model) ? action(model.artifact.models, f, reference, levels, costs) : null;
    const champion = apply(window.active);
    const challenger = apply(window.candidate);
    const best = champion?.best;
    const quality = best && research[best.side].convergence <= 0.10 && f.sigma > 0;
    const admissible = quality && base.signalExpires > starts && best.ev > settings.minimumEV &&
      Math.max(costs.long, costs.short) * 10000 <= settings.maxCostBps;
    const decision = admissible ? best.side.toUpperCase() : "NO TRADE";
    return { ...base, research, champion, challenger, decision, modelVersion: window.active?.id ?? null,
      modelDataset: window.active?.artifact?.dataset ?? null,
      candidateVersion: window.candidate?.id ?? null, candidateDataset: window.candidate?.artifact?.dataset ?? null, riskReward: best ?
        Math.abs((levels[best.side].target - reference) / (levels[best.side].stop - reference)) : null,
      rank: admissible ? best.ev / base.horizonVol : null,
      reason: !comparable ? "Quote or entry timing outside the calibrated feature domain" :
        window.active && !compatibleModel(window.active) ? "Active artifact was trained for different specification or settings" :
        !best ? "No validated champion; Monte Carlo is research only" :
        !quality ? "Path discretization check exceeded tolerance" :
        !admissible ? "Estimated edge or execution costs did not clear policy" : "Validated champion cleared the decision gates" };
  });
}

export function resolveDecision(row, future, rates) {
  const plan = row.data;
  if (!plan.levels) return { status: "screened", reason: plan.reason };
  if (future.length !== row.horizon || future[0].time !== row.starts || !contiguous(future)) return null;
  const closeReturn = future.at(-1).close / plan.reference - 1;
  const make = (side) => {
    const hit = outcome(future, plan.reference, plan.levels[side], side === "long" ? 1 : -1);
    const costs = hit.executable ? actualCost(plan, side, hit.at, rates) : null;
    const inZone = hit.entry >= plan.entryZone[0] && hit.entry <= plan.entryZone[1];
    return { ...hit, inZone, costs, net: costs && inZone ? hit.rawReturn - costs.cost : null };
  };
  const direction = closeReturn > 0 ? 0 : closeReturn < 0 ? 1 : 2;
  const perSide = { long: make("long"), short: make("short") };
  const error = (values) => values.map((p, i) => (p - Number(i === direction)) ** 2).reduce((a, b) => a + b, 0);
  return { status: "resolved", direction, closeReturn, perSide,
    errors: { champion: plan.champion ? error(plan.champion.direction) : null,
      challenger: plan.challenger ? error(plan.challenger.direction) : null,
      simulated: error([plan.research.long.up, plan.research.long.down, 1 - plan.research.long.up - plan.research.long.down]) } };
}
