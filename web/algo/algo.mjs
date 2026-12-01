import { analyze, day, grouped } from "./analytics.mjs";
import { discover, exchangeFx } from "./data.mjs";
import { Paper } from "./paper.mjs";
import { estimateExit, metrics } from "./portfolio.mjs";
import { csv, list, read, readBackup, write } from "./storage.mjs";
import { COINS, DEFAULTS, STEP, validate } from "./strategy.mjs";
import { exchangeSeconds as now, marketCatalog, wire } from "./wire.mjs";

const $ = (id) => document.getElementById(id);
const ist = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const num = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const stamp = (value) => value ? ist.format(value * 1000) + " IST" : "—";
const inr = (value) => Number.isFinite(value) ? money.format(value) : "—";
const number = (value) => Number.isFinite(value) ? num.format(value) : "—";
const pct = (ratio) => Number.isFinite(ratio) ? (100 * ratio).toFixed(2) + "%" : "—";
const sign = (v) => v > 0 ? "gain" : v < 0 ? "loss" : "";
const direction = (side) => side === 1 ? "Long" : "Short";
const duration = (seconds) => `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
const reasonNames = ["Stop-loss hit", "Profit target hit", "Opposite EMA crossover", "Manual paper square-off"];
const sections = [
  ["strategy", "Strategies"], ["backtest", "Backtesting"], ["paper", "Live Paper Trading"], ["positions", "Open Positions"],
  ["journal", "Trade Journal"], ["analytics", "Performance Analytics"], ["settings", "Strategy Settings"],
];
const labels = [
  ["capital", "Initial capital (INR)"], ["allocation", "Base allocation (INR)"], ["riskPct", "Risk per position (%)"],
  ["maxPositions", "Maximum open positions"], ["reward", "Reward-to-risk"], ["feeBps", "Fees (bps, blank uses Delta rate)"],
  ["slippageBps", "Slippage per side (bps)"], ["maxLeverage", "Maximum leverage"],
  ["maxLevel", "Maximum level"], ["maxAllocation", "Maximum allocation (INR)"], ["fx", "INR per USD (blank uses Delta rate)"],
];
let config = { ...DEFAULTS }, records = [], section = "strategy", activeWorker, replayResult, activeWorkspace = false;
let lookup = discover(marketCatalog);
const paper = new Paper(() => { if (activeWorkspace) render(); });

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(label, action, disabled = false, className) {
  const node = el("button", label, className);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", action);
  return node;
}

function cards(id, data) {
  $(id).replaceChildren(...data.map(([key, value, color]) => {
    const box = el("div");
    box.append(el("dt", key), el("dd", value, color));
    return box;
  }));
}

function table(id, columns, data, empty) {
  const frame = $(id);
  if (!data.length) { frame.replaceChildren(el("p", empty)); return; }
  const grid = el("table"), head = grid.createTHead().insertRow(), body = grid.createTBody();
  columns.forEach((column) => head.append(el("th", column)));
  for (const row of data) {
    const target = body.insertRow();
    for (const value of row) {
      const cell = target.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value;
    }
  }
  frame.replaceChildren(grid);
}

function notice(message = "") {
  $("algoNotice").textContent = message;
  $("algoNotice").hidden = !message;
}

function workspace(algo) {
  activeWorkspace = algo;
  $("longWorkspacePane").hidden = true;
  $("longWorkspace").setAttribute("aria-pressed", "false");
  if ($("shortWorkspacePane")) $("shortWorkspacePane").hidden = true;
  $("shortWorkspace")?.setAttribute("aria-pressed", "false");
  $("algoWorkspacePane").hidden = !algo;
  $("chartWorkspacePane").hidden = algo;
  $("algoWorkspace").setAttribute("aria-pressed", String(algo));
  $("chartWorkspace").setAttribute("aria-pressed", String(!algo));
  if (algo) render();
}
function openSection(id) {
  section = id;
  for (const [key] of sections) $(key + "Pane").hidden = key !== id;
  for (const node of $("algoNav").children) node.setAttribute("aria-pressed", String(node.dataset.name === id));
  notice();
  render();
}

function available() {
  return lookup.filter((p) => p.available && config.coins.includes(p.coin));
}

function controls() {
  const stopped = paper.state === "stopped", paused = paper.state === "paused";
  const start = button(paused ? "Resume" : "Start paper trading", async () => {
    if (paused) { paper.resume(); return; }
    start.disabled = true;
    await paper.start(config, available());
  }, paper.starting || !(stopped || paused) || (!paper.book && !available().length), "algo-primary");
  return [
    start, button("Pause new entries", () => paper.pause(), stopped || paused),
    button("Stop", () => paper.stop(), stopped),
  ];
}

function account(book) {
  if (!book) return [["Initial capital", inr(config.capital)], ["Base allocation", inr(config.allocation)],
    ["Risk budget", inr(config.allocation * config.riskPct / 100)],
    ["Gross target budget", inr(config.allocation * config.riskPct / 100 * config.reward)]];
  const m = metrics(book);
  const count = Object.keys(book.positions).length;
  const marked = Object.keys(book.positions).every((symbol) => now() - (paper.live[symbol]?.time ?? 0) < 25);
  const fresh = book.mode !== "paper" || !count || (paper.ready && marked);
  return [
    ["Total net P&L" + (fresh ? "" : " (last marks)"), inr(book.net + m.unrealized), sign(book.net + m.unrealized)],
    ["Realized P&L", inr(book.net), sign(book.net)], ["Unrealized P&L" + (fresh ? "" : " (last marks)"), inr(m.unrealized), sign(m.unrealized)],
    ["Initial capital", inr(book.config.capital)], ["Account equity" + (fresh ? "" : " (last marks)"), inr(m.equity)],
    ["Available capital", inr(m.available)], ["Allocated capital", inr(m.allocated)], ["Recovery allocation", inr(m.allocation)],
    ["Open portfolio risk", inr(m.risk)], ["Peak combined risk", inr(book.peakRisk)],
    ["Additional funding for next slot", inr(m.required)], ["Peak additional requirement", inr(book.peakRequired)],
    ["Simulated deposits", inr(book.injected)], ["Maximum drawdown", inr(book.drawdown)],
    ["Recovery level", book.level], ["Consecutive stops", book.streak],
  ];
}

function renderStrategy() {
  const b = paper.book, a = analyze(b), c = b?.config ?? config;
  $("strategyStatus").textContent = `${paper.state} · ${c.mode === "hypothetical" ? "Hypothetical recovery" : "Capital-constrained"} · 3m candlestick · ${c.coins.join(", ")}`;
  cards("strategyMetrics", [["Open positions", `${Object.keys(b?.positions ?? {}).length} / ${c.maxPositions}`],
    ["Completed trades", a.count], ["Win rate", pct(a.winRate)], ...account(b)]);
  $("strategyActions").replaceChildren(...controls(), ...["positions", "journal", "analytics", "settings"].map((id) =>
    button(sections.find(([key]) => key === id)[1], () => openSection(id))));
  $("strategyMarkets").replaceChildren(...lookup.map((item) => el("li", item.available ?
    `${item.coin} · ${item.symbol} · ${item.multiplier} ${item.coin} per contract` :
    `${item.coin} · ${marketCatalog.size ? "Unavailable or unsupported contract specification" : "Waiting for Delta product catalog"}`)));
}

function positions() {
  cards("positionMetrics", account(paper.book));
  const rows = Object.values(paper.book?.positions ?? {}).map((p) => {
    const mark = paper.book.marks[p.symbol], result = estimateExit(paper.book, p, mark?.price);
    const fresh = paper.ready && now() - (paper.live[p.symbol]?.time ?? 0) < 25;
    return [p.symbol, direction(p.direction), stamp(p.entryTime), number(p.entry), number(mark?.price),
      p.quantity, inr(p.allocation), inr(p.margin), number(p.stop), number(p.target),
      el("span", inr(result?.net), sign(result?.net)), pct(result?.net / p.allocation), inr(p.risk), duration(now() - p.entryTime),
      fresh ? "Monitoring" : "Last mark", button("Square off", () => {
        if (confirm(`Square off the ${p.symbol} paper position?`)) {
          try { paper.square(p.symbol); } catch (error) { notice(error.message); }
        }
      }, !fresh)];
  });
  table("positionsTable", ["Symbol", "Side", "Entry (IST)", "Entry", "Market price", "Contracts", "Allocation", "Margin",
    "Stop", "Target", "Net P&L", "Return", "Planned risk", "Duration", "Status", "Action"], rows, "No open paper positions.");
}

function renderPaper() {
  $("paperStatus").textContent = `${paper.state} · ${paper.status}`;
  cards("paperMetrics", account(paper.book));
  $("paperActions").replaceChildren(...controls(), button("Reset strategy", async () => {
    if (confirm("Archive this paper session and reset its portfolio?")) {
      try { await paper.reset(); records = await list("runs"); render(); } catch (error) { notice(error.message); }
    }
  }, paper.state !== "stopped" || !paper.book));
  const events = [...(paper.book?.events ?? []), ...(paper.book?.alerts ?? [])].sort((a, b) => b.time - a.time);
  $("paperEvents").replaceChildren(...events.slice(0, 40).map((e) => el("li",
    `${stamp(e.time)} · ${e.message ?? e.type}${e.symbol ? " · " + e.symbol : ""}${e.amount ? " · " + inr(e.amount) : ""}`)));
}

function books() {
  return [...(paper.book ? [paper.book] : []), ...records.slice().reverse()];
}

function fillRuns(select, all) {
  const choice = select.value;
  const results = books();
  const options = results.map((b) => new Option((b.imported ? "Imported " : "") +
    (b.mode === "backtest" ? `Backtest ${b.from ? day(b.from) : ""}` : "Paper session") +
    ` · ${b.trades.length} trades · ${b.id.slice(-8)}`, b.id));
  select.replaceChildren(...(all ? [new Option("All runs", "")] : []), ...options);
  if (options.some((option) => option.value === choice)) select.value = choice;
}
const filteredJournal = () => {
  const f = $("journalFilter").elements;
  return books().filter((b) => (!f.run.value || b.id === f.run.value) && (!f.mode.value || b.mode === f.mode.value))
    .flatMap((b) => b.trades).filter((t) => (!f.coin.value || f.coin.value === t.coin) &&
      (!f.direction.value || Number(f.direction.value) === t.direction) &&
      (!f.outcome.value || (f.outcome.value === "profit" ? t.net > 0 : t.net < 0)) &&
      (!f.reason.value || f.reason.value === t.reason) && (!f.level.value || Number(f.level.value) === t.level) &&
      (!f.from.value || f.from.value <= day(t.exitTime)) && (!f.to.value || f.to.value >= day(t.exitTime)))
    .sort((a, b) => b.exitTime - a.exitTime);
};

function inspectTrade(trade) {
  workspace(false);
  window.scrollTo(0, 0);
  wire.dispatchEvent(new CustomEvent("trade", { detail: trade }));
}

function journal() {
  fillRuns($("journalFilter").elements.run, true);
  const rows = filteredJournal();
  $("journalCount").textContent = rows.length > 300 ? `${rows.length} matching trades · Showing newest 300. CSV includes all matches.` :
    `${rows.length} matching ${rows.length === 1 ? "trade" : "trades"}`;
  table("journalTable", ["Trade", "Symbol", "Side", "Entry (IST)", "Exit (IST)", "Entry", "Exit", "Stop", "Target",
    "Contracts", "Net P&L", "Fees", "Funding", "Slippage", "Return", "R", "Level", "Reason", "Fill quality"], rows.slice(0, 300)
    .map((t) => [button("View chart", () => inspectTrade(t)), t.symbol, direction(t.direction), stamp(t.entryTime),
      stamp(t.exitTime), number(t.entry), number(t.exit), number(t.stop), number(t.target), t.quantity,
      el("span", inr(t.net), sign(t.net)), inr(t.fees), inr(t.funding), inr(t.slippage), pct(t.returnPct / 100),
      number(t.rMultiple), t.level, t.reason, [t.ambiguous ? "Stop first" : "", t.reconstructed ? "Reconstructed" : ""].filter(Boolean).join(" · ") || t.mode]),
    "No matching trades.");
}
function download(filename, data, kind) {
  const url = URL.createObjectURL(new Blob([data], { type: kind }));
  const link = el("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function svg(tag, attributes) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function plot(label, values, bars = false) {
  const box = el("figure");
  box.append(el("figcaption", label));
  if (!values.length) { box.append(el("p", "No data")); return box; }
  const svgRoot = svg("svg", { viewBox: "0 0 300 115", role: "img", "aria-label": label });
  const step = Math.max(1, Math.ceil(values.length / 150));
  const rows = values.filter((_, i) => !(i % step) || i === values.length - 1);
  const domain = rows.map(([, value]) => value);
  const min = bars ? Math.min(0, ...domain) : Math.min(...domain);
  const max = bars ? Math.max(0, ...domain) : Math.max(...domain);
  const x = (i) => 10 + (i + (bars ? .5 : 0)) * 280 / Math.max(1, rows.length - (bars ? 0 : 1));
  const y = (v) => 102 - 90 * (v - min) / (max - min || 1);
  const baseline = bars ? y(0) : 102;
  const valueLabel = el("p", `${rows.at(-1)[0]} · ${inr(rows.at(-1)[1])}`);
  svgRoot.append(svg("line", { x1: 7, x2: 293, y1: baseline, y2: baseline, stroke: "#51617b" }));
  if (!bars) svgRoot.append(svg("polyline", { points: rows.map(([, v], i) => `${x(i)},${y(v)}`).join(" "),
    fill: "none", stroke: "#88b4ed", "stroke-width": 2 }));
  rows.forEach(([key, value], index) => {
    const color = value >= 0 ? "#79e1b0" : "#ff9caa";
    const node = bars ? svg("rect", { x: x(index) - 100 / rows.length, y: Math.min(y(value), baseline),
      width: Math.max(1, 200 / rows.length), height: Math.max(.5, Math.abs(baseline - y(value))), fill: color }) :
      svg("circle", { cx: x(index), cy: y(value), r: rows.length > 40 ? 2 : 3, fill: "#88b4ed" });
    node.addEventListener("pointerenter", () => { valueLabel.textContent = `${key} · ${inr(value)}`; });
    svgRoot.append(node);
  });
  box.append(svgRoot, valueLabel);
  return box;
}

function analytics() {
  const select = $("analyticsRun");
  fillRuns(select, false);
  const book = books().find((item) => item.id === select.value), a = analyze(book);
  const rows = book?.trades ?? [], curve = book?.curve ?? [];
  cards("analyticsMetrics", [
    ["Completed", a.count], ["Winners", a.wins], ["Losers", a.losses], ["Win rate", pct(a.winRate)],
    ["Gross profit", inr(a.grossProfit)], ["Gross loss", inr(a.grossLoss)], ["Net P&L", inr(book?.net), sign(book?.net)],
    ["Net profit factor", a.profitFactor === null && a.wins ? "No losses" : number(a.profitFactor)],
    ["Expectancy", inr(a.expectancy)], ["Average winner", inr(a.avgWin)], ["Average loser", inr(a.avgLoss)],
    ["Average R", number(a.avgR)], ["Longest loss run", a.maxLoss], ["Longest stop run", a.maxStops],
    ["Max drawdown", inr(book?.drawdown)], ["Peak allocated capital", inr(book?.peakAllocation)],
    ["Peak required capital", inr(book?.peakDemand)], ["Peak additional funding", inr(book?.peakRequired)], ["Highest recovery level", a.highLevel],
    ["Capital doublings", a.doubling], ["Capital resets", a.resets],
  ]);
  const byDay = grouped(rows, (t) => day(t.exitTime));
  const byMonth = grouped(rows, (t) => day(t.exitTime).slice(0, 7));
  $("analyticsPlots").replaceChildren(
    ...[["Equity", "equity"], ["Net realized P&L", "net"], ["Drawdown (excludes deposits)", "dd"], ["Recovery allocation", "allocation"]]
      .map(([label, key]) => plot(label, curve.map((p) => [stamp(p.time), p[key]]))),
    plot("Daily P&L", [...byDay], true), plot("Monthly P&L", [...byMonth], true),
    plot("By coin", [...grouped(rows, (t) => t.coin)], true), plot("Long vs short", [...grouped(rows, (t) => direction(t.direction))], true),
  );
  const month = $("calendarMonth").value;
  const first = Date.parse(month + "-01T00:00:00Z");
  if (!Number.isFinite(first)) return;
  const offset = new Date(first).getUTCDay();
  const days = Array.from({ length: 31 }, (_, i) => day(first / 1000 + i * 86400)).filter((date) => date.startsWith(month));
  $("algoCalendar").replaceChildren(...["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map((weekday) => el("span", weekday)),
    ...Array.from({ length: offset }, () => el("span")), ...days.map((date) => {
      const pnl = byDay.get(date);
      const node = button(date.slice(-2), () => {
        openSection("journal");
        const f = $("journalFilter");
        f.reset();
        f.elements.run.value = book.id;
        f.elements.from.value = f.elements.to.value = date;
        journal();
      }, !byDay.has(date), sign(pnl));
      node.title = `${date} · ${byDay.has(date) ? inr(pnl) : "No trades"}`;
      node.setAttribute("aria-label", node.title);
      return node;
    }));
}

function render() {
  if (section === "strategy") renderStrategy();
  if (section === "paper") renderPaper();
  if (section === "positions") positions();
  if (section === "journal") journal();
  if (section === "analytics") analytics();
  if (section === "backtest" && replayResult) cards("replayMetrics", [
    ["Completed trades", replayResult.trades.length], ["Realized P&L", inr(replayResult.net), sign(replayResult.net)],
    ["Open at end", Object.keys(replayResult.positions).length], ...account(replayResult).slice(3),
  ]);
}

function coins(container, selected) {
  container.replaceChildren(...COINS.map((coin) => {
    const label = el("label"), check = el("input");
    check.type = "checkbox";
    check.name = "coins";
    check.value = coin;
    check.checked = selected.includes(coin);
    label.append(check, document.createTextNode(coin));
    return label;
  }));
}

function settings() {
  const form = $("algoSettingsForm");
  form.replaceChildren(...labels.map(([key, caption]) => {
    const label = el("label", caption), input = el("input");
    input.type = "number"; input.step = "any"; input.name = key; input.value = config[key] ?? "";
    label.append(input);
    return label;
  }));
  for (const [key, labelText, options] of [
    ["mode", "Funding mode", [["constrained", "Capital constrained"], ["hypothetical", "Hypothetical recovery"]]],
    ["losingCross", "Losing crossover exit", [["break", "Break stop-loss streak"], ["keep", "Keep stop-loss streak"]]],
  ]) {
    const label = el("label", labelText), select = el("select");
    select.name = key;
    select.append(...options.map(([value, label]) => new Option(label, value)));
    select.value = config[key];
    label.append(select);
    form.append(label);
  }
  const group = el("fieldset"), checks = el("div", null, "algo-coins");
  group.append(el("legend", "Paper-trading coins"), checks); coins(checks, config.coins);
  const actions = el("div", null, "algo-actions"), save = el("button", "Save settings", "algo-primary");
  save.type = "submit";
  actions.append(save);
  form.append(group, actions);
}

$("algoSettingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  try {
    const next = validate({ ...config, ...Object.fromEntries(labels.map(([k]) =>
      [k, data.get(k) === "" && ["feeBps", "fx"].includes(k) ? null : Number(data.get(k))])),
      mode: data.get("mode"), losingCross: data.get("losingCross"), coins: data.getAll("coins") });
    await write("settings", "default", next);
    config = next;
    coins($("replayCoins"), config.coins);
    notice("Strategy settings saved.");
  } catch (error) { notice(error.message); }
});

$("backtestForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (activeWorker) return;
  const data = new FormData(event.currentTarget);
  const run = $("backtestForm").querySelector('button[type="submit"]'), status = $("replayStatus");
  const selected = data.getAll("coins");
  const from = Date.parse(data.get("from") + "T00:00:00+05:30") / 1000;
  const requestedTo = Date.parse(data.get("to") + "T00:00:00+05:30") / 1000 + 86400;
  const to = Math.min(requestedTo, Math.floor(now() / STEP) * STEP);
  run.disabled = true;
  try {
    if (!(to > from && to - from <= 90 * 86400)) throw new Error("Choose an elapsed range of at most 90 days.");
    const spec = lookup.filter((item) => item.available && selected.includes(item.coin));
    if (!spec.length) throw new Error("No selected coins have validated live Delta contracts.");
    const missing = selected.filter((coin) => !spec.some((m) => m.coin === coin));
    const snapshot = validate({ ...config, coins: selected });
    status.textContent = "Reading Delta settlement settings…";
    const fx = await exchangeFx(snapshot);
    const worker = new Worker(new URL("./replay-worker.mjs", import.meta.url), { type: "module" });
    const finish = (message) => {
      activeWorker = null;
      worker.terminate();
      run.disabled = false;
      $("cancelReplay").disabled = true;
      status.textContent = message;
    };
    activeWorker = worker;
    $("cancelReplay").disabled = false;
    worker.onmessage = async ({ data }) => {
      if (data.type === "progress") { status.textContent = data.message; return; }
      if (data.type === "error") { finish(data.message); return; }
      const result = data.result;
      try {
        await write("runs", result.id, result);
        records.push(result);
        replayResult = result;
        const gaps = Object.values(result.gaps).reduce((a, b) => a + b, 0);
        const funding = Object.values(result.unfunded).reduce((a, b) => a + b, 0);
        finish(`Backtest saved · ${result.usable.join(", ")} · ${gaps} missing 3m candles · ${funding} unavailable funding observations` +
          (missing.length ? " · Unavailable: " + missing.join(", ") : ""));
        render();
      } catch (error) { finish("Could not save the backtest: " + error.message); }
    };
    worker.onerror = (error) => finish("Backtest worker error: " + error.message);
    const end = Number.isFinite(fx.observedAt) ? Math.min(to, Math.floor(fx.observedAt / STEP) * STEP) : to;
    if (end <= from) { finish("The selected range has no completed exchange candles."); return; }
    worker.postMessage({ config: snapshot, specs: spec, from, to: end, fx, id: crypto.randomUUID() });
  } catch (error) { run.disabled = false; status.textContent = error.message; }
});
$("cancelReplay").addEventListener("click", () => activeWorker?.postMessage({ type: "cancel" }));
$("chartWorkspace").addEventListener("click", () => workspace(false));
$("algoWorkspace").addEventListener("click", () => workspace(true));
$("backtestForm").querySelector("[data-section]").addEventListener("click", () => openSection("settings"));
for (const [id, name] of sections) {
  const item = button(name, () => openSection(id));
  item.dataset.name = id; item.setAttribute("aria-pressed", String(id === section)); $("algoNav").append(item);
}
for (const coin of COINS) $("journalFilter").elements.coin.add(new Option(coin, coin));
for (const reason of reasonNames) $("journalFilter").elements.reason.add(new Option(reason, reason));
$("journalFilter").addEventListener("input", journal);
$("analyticsRun").addEventListener("change", analytics);
$("calendarMonth").addEventListener("input", analytics);
$("journalCsv").addEventListener("click", () => download("cryptoapp-journal.csv", csv(filteredJournal()), "text/csv"));
$("journalJson").addEventListener("click", () => download("cryptoapp-algo-backup.json", JSON.stringify({ version: 1, books: books() }), "application/json"));
$("journalImport").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 50_000_000) throw new Error("Choose a backup no larger than 50 MB.");
    for (const book of readBackup(JSON.parse(await file.text()))) {
      await write("runs", book.id, book); records.push(book);
    }
    notice("Journal archive imported for review. The active paper session was preserved.");
    journal();
  } catch (error) { notice(error.message); }
  finally { event.target.value = ""; }
});
wire.addEventListener("catalog", () => { lookup = discover(marketCatalog); if (activeWorkspace) render(); });
$("backtestForm").elements.from.value = day(now() - 6 * 86400);
$("backtestForm").elements.to.value = day(now());
$("calendarMonth").value = day(now()).slice(0, 7);
settings(); coins($("replayCoins"), config.coins);
try {
  const saved = await read("settings", "default");
  if (saved) { config = validate({ ...DEFAULTS, ...saved }); settings(); coins($("replayCoins"), config.coins); }
  records = await list("runs");
  await paper.restore();
} catch (error) { notice("Browser storage unavailable: " + error.message); }
