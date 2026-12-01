export const wire = new EventTarget();
export let marketCatalog = new Map();
export let connection = false;
export let paperSymbols = [];
export let longSymbols = new Set();
export let longPositions = new Set();
let clockOffset = 0;
export const exchangeSeconds = () => Math.floor((Date.now() - clockOffset) / 1000);
export function setClock(seconds) {
  if (Number.isFinite(seconds) && seconds > 0) clockOffset = Date.now() - seconds * 1000;
}

export function publishCatalog(products) {
  marketCatalog = products;
  wire.dispatchEvent(new Event("catalog"));
}

export function publishConnection(open) {
  connection = open;
  wire.dispatchEvent(new CustomEvent("connection", { detail: open }));
}

export function watchSymbols(symbols) {
  paperSymbols = symbols;
  wire.dispatchEvent(new Event("subscriptions"));
}

export function watchLongOnly(symbols, positions) {
  const next = new Set(symbols), open = new Set(positions);
  const equal = (a, b) => a.size === b.size && [...a].every((value) => b.has(value));
  if (equal(next, longSymbols) && equal(open, longPositions)) return;
  longSymbols = next;
  longPositions = open;
  wire.dispatchEvent(new Event("subscriptions"));
}

export function publishMessage(message) {
  if (message.type === "heartbeat") setClock(Number(message.ts_publish) / 1e6);
  if (paperSymbols.includes(message.sy)) wire.dispatchEvent(new CustomEvent("market", { detail: message }));
  if (message.type === "ticker" && longSymbols.size && Array.isArray(message.d)) {
    for (const row of message.d) {
      if (longSymbols.has(row.s)) wire.dispatchEvent(new CustomEvent("long-market", {
        detail: { ...row, type: "ticker", sy: row.s, ts: message.ts },
      }));
    }
  } else if (message.type === "trades" && longPositions.has(message.sy)) {
    wire.dispatchEvent(new CustomEvent("long-market", { detail: message }));
  }
}
