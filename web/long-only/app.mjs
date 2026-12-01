import { day } from "../algo/analytics.mjs";
import { exchangeFx } from "../algo/data.mjs";
import { exchangeSeconds, marketCatalog, wire } from "../algo/wire.mjs";
import { futures } from "./data.mjs";
import { DEFAULTS, configOf } from "./strategy.mjs";
import { margin, totals, estimateSale, charges } from "./portfolio.mjs";
import { Paper } from "./paper.mjs";
import { csv, read, runs, write } from "./store.mjs";

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat("en-IN", { dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Kolkata" });
const safely = (format, n) => Number.isFinite(n) ? format.format(n) : "—";
const fmt = (n) => safely(number, n);
const money = (n) => safely(inr, n);
const time = (value) => Number.isFinite(value) && value > 0 ? date.format(value * 1000) : "—";
const percent = (n) => Number.isFinite(n) ? (100 * n).toFixed(2) + "%" : "—";
const node = (tag, text) => { const el = document.createElement(tag); if (text != null) el.textContent = text; return el; };

let config = { ...DEFAULTS }, reports = [], marketsLimit = 45, historyLimit = 50, worker, replayController;
let charts, curveKey, problem = "", renderPending = false;

function soon() {
  if (renderPending || $("longWorkspacePane").hidden) return;
  renderPending = true;
  requestAnimationFrame(() => { renderPending = false; render(); });
}

const paper = new Paper(soon);

function table(id, columns, rows, empty) {
  const target = $(id);
  if (!rows.length) { target.replaceChildren(node("p", empty)); return; }
  const t = node("table"), head = t.createTHead().insertRow(), body = t.createTBody();
  for (const title of columns) head.append(node("th", title));
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value instanceof Node ? value : String(value));
  }
  target.replaceChildren(t);
}

function metrics(id, cells) {
  $(id).replaceChildren(...cells.map(([title, value]) => {
    const item = node("div");
    item.append(node("dt", title), node("dd", value));
    return item;
  }));
}

function download(filename, value, type) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const link = node("a");
  link.href = url; link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function action(text, fn) {
  const button = node("button", text);
  button.type = "button";
  button.addEventListener("click", fn);
  return button;
}

function emergency(symbols) {
  if (!symbols.length || !confirm("Close the selected paper position(s) at current market prices?")) return;
  try { paper.emergency(symbols); problem = ""; }
  catch (error) { problem = error.message; }
  soon();
}

function marketLink(symbol) {
  const link = node("a", symbol);
  link.href = "?symbol=" + encodeURIComponent(symbol);
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

function renderMarkets() {
  const query = $("longSearch").value.trim().toUpperCase();
  const specs = paper.universe ?? futures(marketCatalog, exchangeSeconds());
  const filtered = specs.filter((spec) => spec.symbol.includes(query) && (!$("longEligible").checked || !spec.disabled));
  const open = paper.book?.positions ?? {};
  const current = exchangeSeconds();
  $("longMarketCount").textContent = filtered.length + " shown · " + specs.filter((s) => !s.disabled).length +
    " eligible of " + specs.length + " live futures";
  $("longMore").hidden = filtered.length <= marketsLimit;
  table("longMarkets", ["Instrument", "Price", "EMA 7", "EMA 12", "EMA 30", "ATR 14", "Crossover", "Signal time", "Position", "Entry status"],
    filtered.slice(0, marketsLimit).map((s) => {
      const signal = paper.signals.get(s.symbol), q = paper.quotes.get(s.symbol);
      const fresh = q && current - q.time < 20;
      return [marketLink(s.symbol), fmt(fresh ? q.price : undefined), fmt(signal?.emas?.fast), fmt(signal?.emas?.slow),
        fmt(signal?.emas?.trend), fmt(signal?.atr), signal?.crossover === 1 ? "Bullish" : signal?.crossover === -1 ? "Bearish" : "—",
        time(signal?.time), open[s.symbol] ? "Long" : "Flat", s.disabled || (!fresh && paper.state !== "stopped" ?
          "Stale or missing quote" : signal?.reason ?? "Awaiting closed candles")];
    }), "No matching futures instruments.");
}

function renderPortfolio() {
  const b = paper.book, v = b ? totals(b) : { equity: config.capital, available: config.capital, used: 0, exposure: 0, count: 0, unrealized: 0 };
  $("longStatus").textContent = problem || paper.status;
  $("longStart").textContent = paper.state === "stopped" ? "Start strategy" : "Resume strategy";
  $("longStart").disabled = paper.state === "running" || paper.starting || paper.storageFailed;
  $("longPause").disabled = paper.state !== "running";
  $("longStop").disabled = paper.state === "stopped" || paper.state === "draining";
  $("longEmergency").disabled = !v.count || !paper.release;
  $("longReset").disabled = paper.state !== "stopped" || !!v.count;
  metrics("longMetrics", [["Starting capital", money(b?.config.capital ?? config.capital)], ["Equity", money(v.equity)],
    ["Available margin", money(v.available)], ["Used margin", money(v.used)], ["Exposure", money(v.exposure)],
    ["Realized net", money(b?.realized ?? 0)], ["Unrealized net", money(v.unrealized)], ["Trading fees", money(b?.fees ?? 0)],
    ["GST", money(b?.gst ?? 0)], ["Slippage estimate", money(b?.slippage ?? 0)], ["Funding", money(b?.funding ?? 0)],
    ["Escalation level", b?.level ?? 0], ["Margin per new long", money(b ? margin(b) : config.baseMargin)],
    ["Consecutive losses", b?.streak ?? 0], ["Active positions", v.count + " / 10"], ["Maximum drawdown", percent(b?.maxDrawdown ?? 0)]]);
  table("longPositions", ["Instrument", "Entry time (IST)", "Entry", "Last price", "Price status", "Margin", "Leverage", "Contracts", "Entry ATR",
    "Fixed distance", "Initial stop", "Trailing stop", "Gross P&L", "Net P&L", "Entry level", "Est. liquidation", ""],
    Object.values(b?.positions ?? {}).map((p) => {
      const price = p.mark ?? p.entry;
      const close = estimateSale(b.config, p, price, p.bid), cost = charges(close * p.units, b.config);
      const gross = (close - p.entry) * p.units;
      return [marketLink(p.symbol), time(p.entryTime), fmt(p.entry), fmt(price), exchangeSeconds() - p.time < 20 &&
        !paper.needsRepair ? "Current" : "Last observed", money(p.margin), p.leverage + "×", fmt(p.quantity), fmt(p.atr),
        fmt(p.distance), fmt(p.initialStop), fmt(p.stop), money(gross), money(gross - p.entryFee - p.entryGst - cost.fees - cost.gst - p.funding),
        p.level, fmt(p.liquidation), action("Emergency close", () => emergency([p.symbol]))];
    }), "No open paper positions.");
}

function selectReport(preferred) {
  const existing = preferred ?? $("longReport").value;
  const options = [new Option("Current paper portfolio", "active"),
    ...reports.map((b) => new Option(b.mode + " · " + time(b.start ?? b.curve[0]?.time) + " · " + b.trades.length + " trades", b.id))];
  $("longReport").replaceChildren(...options);
  if (options.some((option) => option.value === existing)) $("longReport").value = existing;
}

function selectedBook() {
  const key = $("longReport").value;
  return key === "active" ? paper.book : reports.find((item) => item.id === key);
}

function grouped(items, field) {
  const totals = new Map();
  for (const t of items) {
    const key = field(t), old = totals.get(key) ?? { net: 0, gross: 0, count: 0 };
    if (Number.isFinite(t.net)) old.net += t.net;
    old.gross += t.gross;
    old.count++;
    totals.set(key, old);
  }
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, x.count, money(x.gross), money(x.net)]);
}

function draw(book) {
  const key = [book?.id, book?.curve.length, book?.curve.at(-1)?.equity, book?.curve.at(-1)?.drawdown].join(":");
  if (curveKey === key) return;
  curveKey = key;
  if (!globalThis.LightweightCharts) return;
  if (!charts) charts = ["longEquity", "longDrawdown"].map((id) => {
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const chart = globalThis.LightweightCharts.createChart($(id), { autoSize: true,
      layout: { background: { color: dark ? "#121a26" : "#ffffff" }, textColor: dark ? "#aeb8c6" : "#445064" },
      grid: { vertLines: { color: dark ? "#273445" : "#e8ecf2" }, horzLines: { color: dark ? "#273445" : "#e8ecf2" } },
      localization: { timeFormatter: time }, timeScale: { timeVisible: true, secondsVisible: false } });
    return { chart, series: chart.addLineSeries({ color: id === "longEquity" ? "#267af5" : "#de535c", lineWidth: 2 }) };
  });
  const points = book?.curve ?? [];
  for (const [i, { chart, series }] of charts.entries()) {
    series.setData(points.map((p) => ({ time: p.time, value: i === 0 ? p.equity : p.drawdown * 100 })));
    if (points.length) chart.timeScale().fitContent();
  }
}

function showReport() {
  const b = selectedBook(), trades = b?.trades ?? [], settled = trades.filter((t) => t.net !== null);
  const wins = settled.filter((t) => t.net > 0), losses = settled.filter((t) => t.net < 0);
  const sum = (list, field) => list.reduce((s, t) => s + t[field], 0);
  const gained = sum(wins, "net"), lost = -sum(losses, "net");
  const note = [];
  if (b?.mode === "Backtest") note.push(b.checkedMarkets + " eligible contracts · " + b.missingBars + " missing closed candles");
  if (b?.fundingGaps) note.push("Net results exclude trades awaiting confirmed funding and any later trade in the closing sequence");
  if (b?.priceGaps) note.push("Price gaps affected open positions; results are incomplete");
  if (Object.keys(b?.positions ?? {}).length) note.push(Object.keys(b.positions).length + " positions open; realized metrics exclude them");
  $("longReportNote").textContent = note.join(" · ");
  metrics("longPerformance", [["Gross trade P&L", money(sum(trades, "gross"))], ["Net realized P&L", money(b?.realized ?? 0)],
    ["Return on starting capital", percent(b && b.realized / b.config.capital)], ["Trades", trades.length], ["Wins", wins.length],
    ["Losses", losses.length], ["Win rate", percent(settled.length ? wins.length / settled.length : null)],
    ["Average winner", money(wins.length ? gained / wins.length : null)], ["Average loser", money(losses.length ? -lost / losses.length : null)],
    ["Profit factor", fmt(lost ? gained / lost : null)], ["Expectancy", money(settled.length ? sum(settled, "net") / settled.length : null)],
    ["Maximum drawdown", percent(b?.maxDrawdown ?? 0)], ["Longest loss run", b?.peakStreak ?? 0], ["Highest escalation", b?.peakLevel ?? 0],
    ["Trading fees", money(b?.fees ?? 0)], ["GST", money(b?.gst ?? 0)], ["Slippage estimate", money(b?.slippage ?? 0)], ["Funding", money(b?.funding ?? 0)]]);
  table("longByCoin", ["Coin", "Trades", "Gross P&L", "Net settled P&L"], grouped(trades, (t) => t.symbol), "No trades.");
  table("longByMonth", ["Month (IST)", "Trades", "Gross P&L", "Net settled P&L"], grouped(trades, (t) => day(t.exitTime).slice(0, 7)), "No trades.");
  table("longRejections", ["Entry rejection", "Count"], Object.entries(b?.rejections ?? {}), "No recorded entry rejections.");
  table("longEvents", ["Time (IST)", "Event", "Instrument", "Margin"], (b?.events ?? []).slice(-100).reverse().map((e) =>
    [time(e.time), e.type, e.symbol ?? "—", money(e.margin)]), "No recorded events.");
  $("longOlder").hidden = trades.length <= historyLimit;
  $("longCsv").disabled = $("longJson").disabled = !b;
  table("longTrades", ["ID", "Instrument", "Entry (IST)", "Exit (IST)", "Entry", "Exit", "Contracts", "Margin", "Leverage",
    "ATR", "Initial stop", "Final stop", "Trailing changes", "Gross", "Fees", "GST", "Slippage", "Funding", "Net",
    "Entry level", "Consecutive losses", "Cumulative", "Exit reason"],
    trades.slice(-historyLimit).reverse().map((t) => {
      const changes = node("details"), caption = node("summary", t.trailing.length + " levels");
      changes.append(caption, ...t.trailing.map((step) => node("div", time(step.time) + " · " + fmt(step.stop))));
      return [t.id, t.symbol, time(t.entryTime), time(t.exitTime), fmt(t.entry), fmt(t.exit), fmt(t.quantity), money(t.margin), t.leverage + "×",
        fmt(t.atr), fmt(t.initialStop), fmt(t.stop), changes, money(t.gross), money(t.fees), money(t.gst), money(t.slippage),
        money(t.funding), money(t.net), t.level, fmt(t.exitStreak), money(t.cumulative), t.reason + (t.reconstructed ? " · reconstructed" : "")];
    }), "No completed trades.");
  draw(b);
}

function render() {
  if ($("longWorkspacePane").hidden) return;
  renderPortfolio();
  renderMarkets();
  showReport();
}

const fields = [
  ["capital", "Starting capital (₹)"], ["baseMargin", "Base margin (₹)"], ["maxMargin", "Maximum margin (₹)"],
  ["maxLevel", "Maximum escalation level"], ["drawdownLimit", "Pause entries at drawdown (%)"],
  ["makerBps", "Maker fee (bps, reference)"], ["takerBps", "Taker fee (bps)"], ["gstPercent", "GST on trading fees (%)"],
  ["slippageBps", "Residual slippage (bps per side)"], ["spreadBps", "Historical spread (bps)"],
  ["fundingReserveBps", "Planned funding reserve (bps)"], ["liquidationBufferBps", "Liquidation buffer (bps)"],
  ["fx", "INR per USD (blank uses Delta)"],
];

for (const [name, label] of fields) {
  const input = node("input"); input.type = "number"; input.name = name; input.step = "any";
  const field = node("label", label);
  field.append(input);
  $("longFields").append(field);
}
function fillSettings() {
  for (const [name] of fields) $("longSettings").elements[name].value = config[name] ?? "";
  $("longBacktest").elements.capital.value = config.capital;
}

function readSettings() {
  return configOf(Object.fromEntries(fields.map(([name]) => {
    const text = $("longSettings").elements[name].value;
    return [name, !text && name === "fx" ? null : Number(text)];
  })));
}

$("longSettings").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const value = readSettings();
    await paper.configure(value, false);
    config = value;
    problem = "Settings saved.";
    fillSettings();
  } catch (error) { problem = error.message; }
  soon();
});

$("longWorkspace").addEventListener("click", () => {
  $("chartWorkspace").click();
  $("chartWorkspace").setAttribute("aria-pressed", "false");
  $("chartWorkspacePane").hidden = true;
  $("longWorkspacePane").hidden = false;
  $("longWorkspace").setAttribute("aria-pressed", "true");
  curveKey = null;
  soon();
});
$("longStart").addEventListener("click", () => { problem = ""; void paper.start(config); });
$("longPause").addEventListener("click", () => { problem = ""; paper.pause(); });
$("longStop").addEventListener("click", () => { problem = ""; void paper.stop(); });
$("longEmergency").addEventListener("click", () => emergency(Object.keys(paper.book?.positions ?? {})));
$("longReset").addEventListener("click", async () => {
  if (!confirm("Start a fresh paper portfolio? The current journal will be archived.")) return;
  try {
    const value = readSettings();
    await paper.configure(value, true);
    config = value;
    reports = await runs();
    selectReport("active");
    fillSettings();
    problem = "Started a fresh simulation. The prior journal is archived.";
  } catch (error) { problem = error.message; }
  soon();
});
$("longSearch").addEventListener("input", () => { marketsLimit = 45; soon(); });
$("longEligible").addEventListener("change", () => { marketsLimit = 45; soon(); });
$("longMore").addEventListener("click", () => { marketsLimit += 45; soon(); });
$("longOlder").addEventListener("click", () => { historyLimit += 50; soon(); });
$("longReport").addEventListener("change", () => { historyLimit = 50; soon(); });
$("longCsv").addEventListener("click", () => { const b = selectedBook(); if (b) download("long-only-journal.csv", csv(b), "text/csv"); });
$("longJson").addEventListener("click", () => { const b = selectedBook(); if (b) download("long-only-report.json", JSON.stringify(b), "application/json"); });

function setReplay(running, notice) {
  $("longRun").disabled = running;
  $("longCancelRun").hidden = !running;
  $("longBacktestStatus").textContent = notice;
}

$("longBacktest").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (worker || replayController) return;
  const controller = new AbortController();
  replayController = controller;
  setReplay(true, "Reading Delta instruments and settlement conversion…");
  try {
    const value = new FormData(event.currentTarget);
    const start = Date.parse(value.get("from") + "T00:00:00+05:30") / 1000;
    const last = Date.parse(value.get("through") + "T00:00:00+05:30") / 1000;
    const end = Math.min(last + 86400, exchangeSeconds());
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("Choose a valid historical date range.");
    const selected = new Set(value.get("symbols").toUpperCase().split(/[\s,]+/).filter(Boolean));
    const available = futures(marketCatalog, exchangeSeconds());
    for (const code of selected) {
      const market = available.find((s) => s.symbol === code);
      if (!market || market.disabled) throw new Error(code + " is unavailable: " + (market?.disabled || "outside the live futures universe"));
    }
    const specs = available.filter((s) => !s.disabled && (!selected.size || selected.has(s.symbol)));
    if (!specs.length) throw new Error("Wait for the Delta futures catalog to load.");
    const cfg = configOf({ ...config, capital: Number(value.get("capital")) });
    const fx = specs.some((spec) => spec.settle === "USD") ? await exchangeFx(cfg, controller.signal) : { value: 1, source: "INR contracts" };
    controller.signal.throwIfAborted();
    worker = new Worker(new URL("./replay-worker.mjs", import.meta.url), { type: "module" });
    worker.onerror = () => {
      worker.terminate(); worker = null;
      setReplay(false, "The backtest worker failed.");
    };
    worker.onmessage = async ({ data }) => {
      if (data.type === "progress") {
        const status = data.value;
        setReplay(true, status.message + " · " + status.done + " / " + status.total);
        return;
      }
      worker.terminate();
      worker = null;
      if (data.type === "error") { setReplay(false, data.message); return; }
      try {
        await write("runs", data.book.id, data.book);
        reports = await runs();
        selectReport(data.book.id);
        setReplay(false, "Backtest complete · " + data.book.trades.length + " closed trades. See performance and journal below.");
        soon();
      } catch (error) { setReplay(false, error.message); }
    };
    worker.postMessage({ config: cfg, specs, fx, from: start, to: end, id: crypto.randomUUID() });
  } catch (error) { setReplay(false, controller.signal.aborted ? "Backtest canceled." : error.message); }
  finally { replayController = null; }
});
$("longCancelRun").addEventListener("click", () => {
  replayController?.abort();
  if (worker) { worker.terminate(); worker = null; setReplay(false, "Backtest canceled."); }
});

const today = day(Date.now() / 1000);
$("longBacktest").elements.through.value = today;
$("longBacktest").elements.from.value = day(Date.now() / 1000 - 86400);
wire.addEventListener("connection", soon);
setInterval(soon, 1000);
try {
  config = configOf(await read("state", "settings") ?? DEFAULTS);
  reports = await runs();
  selectReport();
  fillSettings();
  await paper.restore();
} catch (error) {
  problem = error.message;
  selectReport();
  fillSettings();
}
soon();
