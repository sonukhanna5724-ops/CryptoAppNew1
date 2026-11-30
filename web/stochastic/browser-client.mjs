export function browserClient() {
  const worker = new Worker(new URL("./browser-worker.mjs", import.meta.url), { type: "module" });
  const pending = new Map();
  let next = 0;
  let failed;

  function finish(id, error, value) {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (error) waiter.reject(error);
    else waiter.resolve(value);
  }

  worker.addEventListener("message", ({ data }) => finish(data.id, data.error ? new Error(data.error) : null, data.value));
  worker.addEventListener("error", () => {
    failed = new Error("The browser research worker could not start.");
    for (const id of pending.keys()) finish(id, failed);
  });

  function call(method, symbol, signal) {
    signal?.throwIfAborted();
    if (failed) return Promise.reject(failed);
    return new Promise((resolve, reject) => {
      const id = ++next;
      const abort = () => finish(id, signal?.reason ?? new Error("Research request cancelled."));
      const timer = setTimeout(() => finish(id, new Error("The research worker is taking longer than expected.")), 20_000);
      pending.set(id, { resolve, reject, abort, timer, signal });
      signal?.addEventListener("abort", abort, { once: true });
      worker.postMessage({ id, method, symbol });
    });
  }

  return { call, close: () => worker.terminate() };
}
