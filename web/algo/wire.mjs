export const wire = new EventTarget();
export let marketCatalog = new Map();
export let connection = false;
export let paperSymbols = [];
export let atrSymbols = new Set();
export let atrPositions = new Set();
const atrWatchers = new Map();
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

const equal = (a, b) => a.size === b.size && [...a].every((value) => b.has(value));

export function watchAtr(direction, symbols, positions) {
  atrWatchers.set(direction, { symbols: new Set(symbols), positions: new Set(positions) });
  const watchers = [...atrWatchers.values()];
  const next = new Set(watchers.flatMap(({ symbols }) => [...symbols]));
  const open = new Set(watchers.flatMap(({ positions }) => [...positions]));
  if (equal(next, atrSymbols) && equal(open, atrPositions)) return;
  atrSymbols = next;
  atrPositions = open;
  wire.dispatchEvent(new Event("subscriptions"));
}

export function publishMessage(message) {
  if (message.type === "heartbeat") setClock(Number(message.ts_publish) / 1e6);
  if (paperSymbols.includes(message.sy)) wire.dispatchEvent(new CustomEvent("market", { detail: message }));
  if (message.type === "ticker" && atrSymbols.size && Array.isArray(message.d)) {
    for (const row of message.d) {
      for (const [direction, watcher] of atrWatchers) {
        if (watcher.symbols.has(row.s)) wire.dispatchEvent(new CustomEvent("atr-market:" + direction, {
          detail: { ...row, type: "ticker", sy: row.s, ts: message.ts },
        }));
      }
    }
  } else if (message.type === "trades" && atrPositions.has(message.sy)) {
    for (const [direction, watcher] of atrWatchers) {
      if (watcher.positions.has(message.sy)) wire.dispatchEvent(new CustomEvent("atr-market:" + direction, { detail: message }));
    }
  }
}
