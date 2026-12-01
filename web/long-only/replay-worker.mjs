import { replay } from "./replay.mjs";

let controller;
self.onmessage = async ({ data }) => {
  if (data.type === "cancel") { controller?.abort(); return; }
  if (controller) return;
  controller = new AbortController();
  try {
    const book = await replay({ ...data, signal: controller.signal, progress: (value) => self.postMessage({ type: "progress", value }) });
    self.postMessage({ type: "done", book });
  } catch (error) {
    self.postMessage({ type: "error", message: controller.signal.aborted ? "Backtest canceled." : error.message });
  } finally {
    controller = null;
  }
};
