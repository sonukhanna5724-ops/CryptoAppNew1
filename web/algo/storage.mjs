function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("cryptoapp-algo", 1);
    request.onupgradeneeded = () => {
      for (const name of ["settings", "paper", "runs"]) request.result.createObjectStore(name);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function access(store, mode, action) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = action(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Browser storage failed."));
    });
  } finally { db.close(); }
}

export const read = (store, key) => access(store, "readonly", (table) => table.get(key));
export const list = (store) => access(store, "readonly", (table) => table.getAll());
export const write = (store, key, value) => access(store, "readwrite", (table) => table.put(value, key));

const fields = [
  "id", "strategy", "mode", "symbol", "timeframe", "direction", "signalTime", "entryTime", "entry", "exitTime", "exit",
  "ema7", "ema12", "ema30", "stop", "target", "quantity", "allocation", "margin", "notional", "risk", "gross",
  "fees", "funding", "slippage", "net", "cumulative", "returnPct", "rMultiple", "level", "entryStreak", "exitStreak",
  "recovery", "reason", "duration", "ambiguous", "reconstructed",
];

export function csv(trades) {
  const cell = (value) => {
    if (value == null) return "";
    const text = String(value);
    // External symbols and imported text must not become spreadsheet formulas.
    const safe = typeof value === "string" && /^[\s]*[=+\-@]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return [fields.join(","), ...trades.map((trade) => fields.map((key) => cell({
    ...trade, ema7: trade.emas?.fast, ema12: trade.emas?.slow, ema30: trade.emas?.trend,
    recovery: trade.recoveryEvent?.type, direction: trade.direction === 1 ? "Long" : "Short",
  }[key])).join(","))].join("\r\n");
}

export function readBackup(payload) {
  const validStamp = (time) => Number.isFinite(time) && time >= 0 && time < 253402300800;
  const safeNumber = (val) => typeof val === "number" && Number.isFinite(val);
  const numberFields = ["entry", "exit", "stop", "target", "quantity", "risk", "net", "gross", "cumulative", "margin", "funding",
    "fees", "slippage", "allocation", "level", "notional", "returnPct", "rMultiple"];
  if (payload?.version !== 1 || !Array.isArray(payload.books) || payload.books.length > 50) throw new Error("Invalid backup format.");
  return payload.books.map((book) => {
    if (!book || !["paper", "backtest"].includes(book.mode) || !safeNumber(book.config?.capital) ||
        !Array.isArray(book.trades) || book.trades.length > 100000 ||
        !Array.isArray(book.events) || !Array.isArray(book.curve) ||
        book.trades.some((t) => !t || typeof t.id !== "string" || !/^[a-zA-Z0-9_.:-]{1,60}$/.test(t.symbol) ||
          ![1, -1].includes(t.direction) || !validStamp(t.entryTime) || !validStamp(t.exitTime) ||
          !numberFields.every((key) => safeNumber(t[key]))) ||
        book.curve.some((row) => !row || !validStamp(row.time) ||
          !["equity", "net", "dd", "allocation"].every((key) => safeNumber(row[key])))) {
      throw new Error("Backup contains invalid journal or analytics data.");
    }
    return { ...book, id: "archive-" + crypto.randomUUID(), imported: true, positions: {}, marks: {} };
  });
}
