function strategyStore(name, tables) {
  let db;
  function open() {
    db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        for (const table of tables) request.result.createObjectStore(table);
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); db = null; };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
    return db;
  }

  async function transaction(tables, mode, operation) {
    const storage = await open();
    return new Promise((resolve, reject) => {
      const tx = storage.transaction(tables, mode);
      let request;
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error ?? new Error("Storage transaction aborted"));
      try { request = operation(tx); }
      catch (error) { tx.abort(); reject(error); }
    });
  }

  const access = (table, mode, run) => transaction(table, mode, (tx) => run(tx.objectStore(table)));
  return {
    read: (table, key) => access(table, "readonly", (s) => s.get(key)),
    write: (table, key, value) => access(table, "readwrite", (s) => s.put(value, key)),
    runs: () => access("runs", "readonly", (s) => s.getAll()),
    configureBook: (book, archived) => transaction(archived ? ["state", "runs"] : ["state"], "readwrite", (tx) => {
      const table = tx.objectStore("state");
      table.put(book.config, "settings");
      table.put(book, "paper");
      if (archived) tx.objectStore("runs").add(archived, archived.id);
    }),
  };
}

const longStore = strategyStore("cryptoapp-long-only", ["state", "runs", "history"]);
const shortStore = strategyStore("cryptoapp-short-only", ["state", "runs"]);
export const storageFor = (direction) => direction === -1 ? shortStore : longStore;

// Only public and identical Delta candles are shared. Each portfolio and report has its own database.
const { read, write } = longStore;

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
  if (book.mode === "Paper" && book.direction !== -1 && book.trades.some((trade) => trade.pendingFunding)) fields.push("pendingFunding");
  function cell(value) {
    let text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (typeof value === "string" && /^[\s]*[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return [fields.join(","), ...book.trades.map((row) => fields.map((f) => cell(row[f])).join(","))].join("\r\n");
}
