export const YEAR = 365 * 24 * 60 * 60;
export const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
export const variance = (values, center = mean(values)) =>
  values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1);
export const logReturns = (prices) => {
  if (prices.some((price) => !Number.isFinite(price) || price <= 0)) throw new RangeError("Positive prices required.");
  return prices.slice(1).map((price, i) => Math.log(price / prices[i]));
};
export const annualize = (sigma, seconds) => {
  if (!Number.isFinite(sigma) || sigma < 0 || !(seconds > 0)) throw new RangeError("Invalid volatility or period.");
  return sigma * Math.sqrt(YEAR / seconds);
};

export function gbm(price, mu, sigma, time, z) {
  if (!(price > 0) || sigma < 0 || time < 0 || ![price, mu, sigma, time, z].every(Number.isFinite)) {
    throw new RangeError("Invalid GBM input.");
  }
  return price * Math.exp((mu - sigma ** 2 / 2) * time + sigma * Math.sqrt(time) * z);
}

// Infinitesimal drift, diffusion and quadratic-variation rate for f(S,t).
export function ito({ price, mu, sigma, ft = 0, fs, fss }) {
  const diffusion = sigma * price * fs;
  return { drift: ft + mu * price * fs + sigma ** 2 * price ** 2 * fss / 2, diffusion, qv: diffusion ** 2 };
}

export function ewma(returns, lambda = 0.94) {
  if (returns.length < 24 || !(lambda > 0 && lambda < 1)) throw new RangeError("EWMA needs 24 returns and a decay in (0,1).");
  return returns.slice(24).reduce((v, x) => lambda * v + (1 - lambda) * x ** 2, variance(returns.slice(0, 24)));
}

export function volatility(bars) {
  const returns = logReturns(bars.map((row) => row.close));
  return {
    historical: Math.sqrt(variance(returns)),
    ewma: Math.sqrt(ewma(returns)),
    parkinson: Math.sqrt(mean(bars.map((r) => Math.log(r.high / r.low) ** 2)) / (4 * Math.log(2))),
    garmanKlass: Math.sqrt(Math.max(0, mean(bars.map((r) => Math.log(r.high / r.low) ** 2 / 2 -
      (2 * Math.log(2) - 1) * Math.log(r.close / r.open) ** 2)))),
  };
}

// Stationary, variance-targeted Gaussian quasi maximum likelihood on a small fixed grid.
// The persistence and innovation coefficients are selected using only the supplied training prefix.
export function garch(returns) {
  if (returns.length < 256) return null;
  const center = mean(returns);
  const unconditional = variance(returns, center);
  if (!(unconditional > 0)) return null;
  const squares = returns.map((x) => (x - center) ** 2);
  let best;
  for (const alpha of [0.025, 0.05, 0.1, 0.16, 0.24]) {
    for (const persistence of [0.80, 0.90, 0.95, 0.975, 0.99]) {
      const beta = persistence - alpha, omega = (1 - persistence) * unconditional;
      let loss = 0, next = unconditional;
      for (const square of squares) {
        loss += Math.log(next) + square / next;
        next = omega + alpha * square + beta * next;
      }
      if (!best || loss < best.loss) best = { alpha, beta, omega, loss, next, center };
    }
  }
  return best;
}

export function compareVolatility(bars) {
  if (bars.length < 400) return null;
  const split = Math.floor(bars.length * 0.75);
  const ahead = logReturns(bars.slice(split - 1).map((bar) => bar.close));
  const fit = bars.slice(0, split);
  const initial = volatility(fit);
  const parameters = garch(logReturns(fit.map((bar) => bar.close)));
  const forecasts = { ...Object.fromEntries(Object.entries(initial).map(([name, value]) => [name, value ** 2])) };
  const scores = Object.fromEntries([...Object.keys(forecasts), ...(parameters ? ["garch"] : [])].map((k) => [k, 0]));
  let conditional = parameters?.next;
  const qlike = (v, x) => Math.log(Math.max(v, 1e-16)) + x ** 2 / Math.max(v, 1e-16);
  for (const x of ahead) {
    for (const [key, value] of Object.entries(forecasts)) scores[key] += qlike(value, x);
    forecasts.ewma = 0.94 * forecasts.ewma + 0.06 * x ** 2;
    if (parameters) {
      scores.garch += qlike(conditional, x);
      conditional = parameters.omega + parameters.alpha * (x - parameters.center) ** 2 + parameters.beta * conditional;
    }
  }
  for (const key in scores) scores[key] /= ahead.length;
  return { scores, observations: ahead.length };
}

export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let z = Math.imul(state ^ state >>> 15, state | 1);
    z ^= z + Math.imul(z ^ z >>> 7, z | 61);
    return ((z ^ z >>> 14) >>> 0) / 4294967296;
  };
}

export function seedFor(key) {
  let hash = 2166136261;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

export function gaussian(uniform) {
  return Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
}

export function wilson(success, n) {
  const z = 1.95996398454, p = success / n;
  const scale = 1 + z ** 2 / n, center = (p + z ** 2 / (2 * n)) / scale;
  const radius = z * Math.sqrt(p * (1 - p) / n + z ** 2 / (4 * n ** 2)) / scale;
  return [Math.max(0, center - radius), Math.min(1, center + radius)];
}

export function quantile(sorted, p) {
  const index = (sorted.length - 1) * p;
  const floor = Math.floor(index);
  return sorted[floor] + (sorted[Math.ceil(index)] - sorted[floor]) * (index - floor);
}

// Inputs are minute log drift, per-sqrt-minute volatility and fractional distances in units of price.
export function simulate({ price, drift, sigma, driftSE = 0, horizon, lower, upper, samples, steps, seed, display = 0 }) {
  if (!(price > lower && upper > price && lower > 0 && sigma >= 0 && horizon > 0) ||
      !Number.isInteger(samples) || samples < 1 || !Number.isInteger(steps) || steps < 1) throw new RangeError("Invalid path parameters.");
  const n = horizon * steps, dt = horizon / n;
  const range = [Math.log(lower / price), Math.log(upper / price)];
  const deviations = sigma * Math.sqrt(dt);
  const uniform = random(seed);
  const counts = [0, 0, 0]; // upper, lower, neither
  const terminal = new Float64Array(samples);
  const paths = [];
  let up = 0, down = 0, timeout = 0;
  for (let i = 0; i < samples; i++) {
    const increment = dt * (drift + (driftSE ? gaussian(uniform) * driftSE : 0));
    let x = 0, outcome = 2;
    const path = i < display ? [price] : null;
    for (let j = 1; j <= n; j++) {
      const next = x + increment + (sigma ? deviations * gaussian(uniform) : 0);
      if (outcome === 2) {
        if (next >= range[1]) outcome = 0;
        else if (next <= range[0]) outcome = 1;
      }
      x = next;
      if (path && j % steps === 0) path.push(price * Math.exp(x));
    }
    counts[outcome]++;
    if (x > 0) up++;
    if (x < 0) down++;
    const result = Math.expm1(x);
    terminal[i] = result;
    if (outcome === 2) timeout += result;
    if (path) paths.push(path);
  }
  const returns = terminal.sort();
  return { probabilities: counts.map((count) => count / samples), counts, up: up / samples, down: down / samples,
    intervals: counts.map((count) => wilson(count, samples)), terminalMean: mean(returns),
    timeoutMean: counts[2] ? timeout / counts[2] : null,
    distribution: [0.05, 0.25, .5, .75, .95].map((q) => ({ q, price: price * (1 + quantile(returns, q)) })),
    paths, samples, steps };
}

// Student-t innovations are evaluated in unit-variance space. Degrees of freedom
// are selected on an earlier prefix and scored on a later, untouched suffix.
export function innovationTest(bars) {
  if (bars.length < 500) return null;
  const returns = logReturns(bars.map((b) => b.close));
  const split = Math.floor(returns.length * 0.75);
  const train = returns.slice(0, split), test = returns.slice(split);
  const center = mean(train), sigma = Math.sqrt(variance(train, center));
  if (!(sigma > 0)) return null;
  const prior = train.map((r) => (r - center) / sigma);
  const held = test.map((r) => (r - center) / sigma);
  const normalNLL = (x) => (Math.log(2 * Math.PI) + x ** 2) / 2;
  function studentNLL(df) {
    const m = df / 2;
    let coefficient = -0.5 * Math.log(df - 2);
    for (let i = 0; i < m; i++) coefficient += Math.log(i + 0.5);
    for (let i = 1; i < m; i++) coefficient -= Math.log(i);
    return (x) => (df + 1) / 2 * Math.log1p(x ** 2 / (df - 2)) - coefficient;
  }
  const alternatives = [4, 6, 8, 12, 20, 30].map((df) => ({ df, loss: mean(prior.map(studentNLL(df))) }));
  alternatives.sort((a, b) => a.loss - b.loss);
  const { df } = alternatives[0];
  return { n: held.length, df, normalNLL: mean(held.map(normalNLL)), studentNLL: mean(held.map(studentNLL(df))),
    tailRate: held.filter((r) => Math.abs(r) >= 3).length / held.length, normalTailReference: 0.0026997961 };
}
