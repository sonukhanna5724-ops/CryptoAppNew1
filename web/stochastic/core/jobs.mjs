import { evaluateMarket } from "./forecast.mjs";
import { shadowGate, train } from "./learning.mjs";

const jobs = {
  forecast: evaluateMarket,
  train,
  gate: ({ evidence, comparisons, id, hasActive }) => shadowGate(evidence, comparisons, id, hasActive),
};

export async function runJob(job, input, signal) {
  signal?.throwIfAborted();
  return jobs[job](input);
}
