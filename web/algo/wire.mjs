export const wire = new EventTarget();
export let marketCatalog = new Map();
export let connection = false;
export let paperSymbols = [];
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

export function publishMessage(message) {
  if (message.type === "heartbeat") setClock(Number(message.ts_publish) / 1e6);
  if (paperSymbols.includes(message.sy)) wire.dispatchEvent(new CustomEvent("market", { detail: message }));
}
