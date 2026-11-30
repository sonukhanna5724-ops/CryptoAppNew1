export function browserClient() {
  const worker = new Worker(new URL("./browser-worker.mjs", import.meta.url), { type: "module" });
  const inflight = new Map();
  let sequence = 0, failure;
  worker.addEventListener("message", ({ data }) => {
    inflight.get(data.id)?.(data.error ? new Error(data.error) : null, data.value);
  });
  worker.addEventListener("error", () => {
    failure = new Error("Kronos could not start the browser worker.");
    for (const settle of inflight.values()) settle(failure);
  });
  return function call(method, params = {}, signal) {
    signal?.throwIfAborted();
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const cancel = () => finish(signal.reason);
      const timer = setTimeout(() => finish(new Error("The browser worker is busy. Try again shortly.")), 20000);
      function finish(error, value) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        inflight.delete(id);
        if (error) reject(error);
        else resolve(value);
      }
      inflight.set(id, finish);
      signal?.addEventListener("abort", cancel, { once: true });
      worker.postMessage({ id, method, params });
    });
  };
}
