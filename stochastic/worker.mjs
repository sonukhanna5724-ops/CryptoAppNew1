import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { runJob } from "../web/stochastic/core/jobs.mjs";

if (!isMainThread) {
  parentPort.on("message", async ({ job, input }) => {
    try { parentPort.postMessage({ result: await runJob(job, input) }); }
    catch (error) { parentPort.postMessage({ error: error.message }); }
  });
}

export function run(job, input, signal) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 384 } });
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(signal.reason ?? new Error("Stopped"));
    function finish(error, result) {
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    worker.once("message", (message) => finish(message.error ? new Error(message.error) : null, message.result));
    worker.once("error", finish);
    worker.once("exit", (code) => { if (code !== 0) finish(new Error("Research worker exited.")); });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else { try { worker.postMessage({ job, input }); } catch (error) { finish(error); } }
  });
}
