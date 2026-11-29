import { replay } from "./replay.mjs";

let controller;
self.onmessage = async ({ data }) => {
  if (data.type === "cancel") { controller?.abort(); return; }
  controller = new AbortController();
  try {
    const result = await replay({ ...data, signal: controller.signal,
      progress: (message) => self.postMessage({ type: "progress", message }) });
    self.postMessage({ type: "done", result });
  } catch (error) {
    self.postMessage({ type: "error", message: controller.signal.aborted ? "Backtest cancelled." : error.message });
  }
};
