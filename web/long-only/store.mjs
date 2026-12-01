const db = new Promise((resolve, reject) => {
  if (!globalThis.indexedDB) { resolve(null); return; }
  const request = indexedDB.open("cryptoapp-long-only", 1);
  request.onupgradeneeded = () => {
    for (const name of ["state", "runs", "history"]) request.result.createObjectStore(name);
  };
  request.onsuccess = () => {
    request.result.onversionchange = () => request.result.close();
    resolve(request.result);
  };
  request.onerror = () => reject(request.error);
});

async function access(table, mode, run) {
  const storage = await db;
  if (!storage) throw new Error("Browser storage unavailable");
  return new Promise((resolve, reject) => {
    const tx = storage.transaction(table, mode);
    const request = run(tx.objectStore(table));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error("Storage transaction aborted"));
  });
}

export const read = (table, key) => access(table, "readonly", (s) => s.get(key));
export const write = (table, key, value) => access(table, "readwrite", (s) => s.put(value, key));
export const runs = () => access("runs", "readonly", (s) => s.getAll());

export async function configureBook(book, archived) {
  const storage = await db;
  return new Promise((resolve, reject) => {
    const tx = storage.transaction(archived ? ["state", "runs"] : ["state"], "readwrite");
    const table = tx.objectStore("state");
    table.put(book.config, "settings");
    table.put(book, "paper");
    if (archived) tx.objectStore("runs").add(archived, archived.id);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("Could not save the paper settings."));
  });
}

export async function cachedBars(spec, from, through, signal, load) {
  const key = [spec.symbol, from, through];
  const cached = await read("history", key);
  if (cached) return cached;
  const bars = await load(spec, from, through, signal);
  signal?.throwIfAborted();
  // Incomplete windows can be repaired by a later request.
  if (bars.length === (through - from) / 180) await write("history", key, bars);
  return bars;
}

export function csv(book) {
  const fields = ["id", "symbol", "direction", "signalTime", "entryTime", "exitTime", "entry", "exit",
    "margin", "leverage", "quantity", "atr", "distance", "initialStop", "trailing", "stop", "liquidation",
    "gross", "fees", "gst", "slippage", "funding", "net", "level", "entryStreak", "exitStreak",
    "cumulative", "reason", "reconstructed", "incompleteFunding"];
  function cell(value) {
    let text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (typeof value === "string" && /^[\s]*[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return [fields.join(","), ...book.trades.map((row) => fields.map((f) => cell(row[f])).join(","))].join("\r\n");
}
