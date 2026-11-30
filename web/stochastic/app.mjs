import { browserClient } from "./browser-client.mjs";

const $ = (id) => document.getElementById(id);
const api = new URL("../api/stochastic/", location.href);
const n = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const compact = new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat("en-IN", { dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Kolkata" });
const num = (x) => Number.isFinite(x) ? n.format(x) : "—";
const money = (x) => Number.isFinite(x) ? "$" + compact.format(x) : "—";
const pct = (x) => Number.isFinite(x) ? (100 * x).toFixed(2) + "%" : "—";
const stamp = (x) => Number.isFinite(x) ? date.format(x * 1000) : "—";
const tag = (type, text, css) => {
  const node = document.createElement(type);
  if (text != null) node.textContent = text;
  if (css) node.className = css;
  return node;
};
let synced = null;
const dt = () => synced ? synced.now + (performance.now() - synced.at) / 1000 : Date.now() / 1000;
let data = null, detail = null, selected = null, limit = 45, detailRequest;
let pending = false, browser = null, userPaused = false;
let controlCount = 0;

async function fetchApi(path, symbol, signal) {
  const url = new URL(path, api);
  if (symbol) url.searchParams.set("symbol", symbol);
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Research service returned " + response.status);
  return response.json();
}

async function connectRuntime() {
  const forced = new URL(location.href).searchParams.get("runtime");
  if (forced !== "browser") {
    try {
      const status = await fetchApi("status", null, AbortSignal.timeout(3000));
      if (typeof status.now === "number" && typeof status.policy === "string") return;
    } catch (error) {
      if (forced === "server") return;
    }
  }
  browser = browserClient();
  $("browserControls").hidden = false;
  $("journalApi").hidden = true;
  $("journalDownload").hidden = false;
  await setScanning(!document.hidden);
}

async function setScanning(active) {
  if (!browser) return;
  controlCount++;
  $("scanToggle").disabled = true;
  try {
    const status = await browser.call(active ? "resume" : "pause");
    $("service").textContent = status.state + " · " + status.feed;
    if (active && !status.enabled && !document.hidden) userPaused = true;
  } catch (error) {
    $("runtimeNotice").textContent = error.message;
  } finally {
    controlCount--;
    $("scanToggle").disabled = controlCount > 0;
    $("scanToggle").textContent = userPaused ? "Resume scanner" : "Pause scanner";
  }
}

async function get(path, symbol, signal) {
  return browser ? browser.call(path, symbol, signal) : fetchApi(path, symbol, signal);
}

function cards(id, pairs) {
  $(id).replaceChildren(...pairs.map(([key, value]) => {
    const box = tag("div");
    box.append(tag("dt", key), tag("dd", value));
    return box;
  }));
}

function row(table, cells) {
  const tr = document.createElement("tr");
  for (const cell of cells) {
    const td = tag("td");
    if (cell instanceof Node) td.append(cell);
    else td.textContent = cell;
    tr.append(td);
  }
  table.append(tr);
}

function latestFor(market) {
  const horizon = Number($("scanHorizon").value);
  const result = horizon ? market.forecasts.find((item) => item.horizon === horizon) : market.best;
  if (result && (result.signalExpires ?? result.expires) <= dt()) return { ...result, decision: "NO TRADE", mode: "Expired", rank: null, reason: "Signal expired" };
  return result;
}

function renderMarkets() {
  if (!data) return;
  const { markets, status } = data;
  const q = $("search").value.trim().toLowerCase(), sort = $("sort").value;
  const values = markets.filter((m) => `${m.symbol} ${m.asset}`.toLowerCase().includes(q)).map((m) => ({ m, signal: latestFor(m) }));
  const ranking = ({ m, signal }) => sort === "turnover" ? m.quote?.turnover : sort === "fresh" ?
    Math.max(0, ...m.forecasts.map((item) => item.created)) : signal?.rank;
  values.sort((a, b) => sort === "symbol" ? a.m.symbol.localeCompare(b.m.symbol) :
    (ranking(b) ?? -Infinity) - (ranking(a) ?? -Infinity) || (b.m.quote?.turnover ?? 0) - (a.m.quote?.turnover ?? 0) ||
    a.m.symbol.localeCompare(b.m.symbol));
  const table = $("marketRows");
  table.replaceChildren();
  for (const { m, signal } of values.slice(0, limit)) {
    const open = tag("button", m.symbol);
    open.type = "button";
    open.addEventListener("click", () => loadDetail(m.symbol, true));
    const latest = signal ?? m.forecasts.findLast((item) => item.annualVol != null);
    const current = signal && signal.mode === "Validated model";
    row(table, [open, tag("span", signal?.decision ?? "NO TRADE", (signal?.decision ?? "").toLowerCase()),
      signal ? signal.horizon + "m" : "—", current ? pct(signal.targetFirst) : "—", current ? pct(signal.netReturn) : "—",
      pct(latest?.annualVol), m.scan.reason, latest?.uncertainty != null ? pct(latest.uncertainty) + " path Δ" : "—",
      stamp(signal?.created ?? m.scan.at)]);
  }
  $("marketStatus").textContent = `${values.length} markets · ${values.filter(({ signal }) => ["LONG", "SHORT"].includes(signal?.decision)).length} active validated signals`;
  $("more").hidden = values.length <= limit;
  $("service").textContent = status.state + " · " + status.feed;
  if (status.storageError) $("runtimeNotice").textContent = status.storageError;
  cards("overview", [["Catalog", status.catalogSize ?? markets.length], ["Initial screens passed", status.eligible ?? "—"],
    ["Turnover floor (24h)", money(status.threshold)], ["Decision policy", status.policy],
    ["Promotion", status.autoPromotion ? "Gated automation enabled" : "Research mode · promotion disabled"],
    ["Last completed scan (IST)", stamp(status.lastFinished)]]);
}

function svg(type, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", type);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function plot(label, lists) {
  const figure = tag("figure");
  figure.append(tag("figcaption", label));
  const points = lists.flatMap((list) => list.rows);
  if (!points.length) { figure.append(tag("p", "Insufficient observations.", "subtle")); return figure; }
  const X = points.map(([x]) => x), Y = points.map(([, y]) => y);
  const left = Math.min(...X), right = Math.max(...X), bottom = Math.min(...Y), top = Math.max(...Y);
  const chart = svg("svg", { viewBox: "0 0 360 136", role: "img", "aria-label": label });
  for (const line of lists) {
    const xy = line.rows.map(([x, y]) => `${10 + 340 * (x - left) / (right - left || 1)},${126 - 116 * (y - bottom) / (top - bottom || 1)}`);
    chart.append(svg("polyline", { points: xy.join(" "), stroke: line.color, "stroke-width": 1.6, fill: "none" }));
    if (xy.length === 1) {
      const [cx, cy] = xy[0].split(",");
      chart.append(svg("circle", { cx, cy, r: 3.5, fill: line.color }));
    }
  }
  figure.append(chart);
  return figure;
}

function renderModel(out) {
  const horizon = Number($("detailHorizon").value), side = $("side").value;
  const research = out.research.find((row) => row.horizon === horizon);
  const container = $("modelReport");
  container.replaceChildren();
  if (!research?.holdout) {
    container.append(tag("p", research?.attempt?.detail?.reason ?? "Awaiting historical training observations.", "subtle"));
    return;
  }
  const report = research.holdout[side], directional = research.holdout.direction;
  const p = research.paper;
  container.append(tag("p", `${research.active ? "Active " + research.active : "Research only"} · latest candidate ${research.version} · ` +
    `dataset ${research.dataset.slice(0, 12)} · through ${stamp(research.dataThrough)} IST`),
  tag("p", `Independent holdout · ${report.performance.n} barrier labels · ${report.selected} calibrated · ` +
    `Brier ${num(report.performance.brier)} (baseline ${num(report.reference.brier)}) · ` +
    `Log loss ${num(report.performance.logLoss)} (baseline ${num(report.reference.logLoss)})`),
  tag("p", `Directional accuracy ${pct(directional.performance.accuracy)} · ${directional.performance.n} observations · ` +
    `Directional Brier ${num(directional.performance.brier)} · Log loss ${num(directional.performance.logLoss)}`),
  tag("p", `${p.n} hypothetical holdout trades · net sum ${pct(p.net)} · maximum drawdown ${pct(p.drawdown)} · ${p.unavailable} missing fill or cost observations`));
  const chart = (r, name) => plot(name, [
    { color: "#5e7898", rows: [[0, 0], [1, 1]] },
    { color: "#74dfac", rows: r.performance.calibration.map((bin) => [bin.forecast, bin.actual]) },
  ]);
  const plots = tag("div", null, "plots");
  plots.append(chart(directional, "Upside reliability · forecast vs observed"), chart(report, "Target-first reliability · forecast vs observed"));
  container.append(plots);
  const regimes = tag("ul");
  for (const [name, group] of Object.entries(report.regime)) {
    const payoffs = p.regimes[name];
    regimes.append(tag("li", `${name} · ${group.n} labels · Brier ${num(group.brier)} · ${payoffs?.trades ?? 0} hypothetical trades · ${pct(payoffs?.net)} net`));
  }
  container.append(regimes);
  if (research.volatilityTest) container.append(tag("p", "Holdout QLIKE · " + Object.entries(research.volatilityTest.scores)
    .map(([name, value]) => name + " " + num(value)).join(" · "), "subtle"));
  if (research.innovationTest) {
    const tail = research.innovationTest;
    container.append(tag("p", `Innovation research · Student-t(${tail.df}) loss ${num(tail.studentNLL)} · Gaussian loss ${num(tail.normalNLL)} · ` +
      `${pct(tail.tailRate)} beyond 3σ · ${tail.n} holdout returns`, "subtle"));
  }
  for (const event of research.events.slice(0, 5)) container.append(tag("p", `${stamp(event.created)} · ${event.state} · ${event.details?.reason ?? event.details}`, "subtle"));
}

function renderDetail() {
  if (!detail) return;
  const side = $("side").value, horizon = Number($("detailHorizon").value);
  const plan = detail.latest.find((item) => item.horizon === horizon);
  const quote = detail.quote;
  $("detailTitle").textContent = detail.market.symbol;
  $("detailStatus").textContent = detail.market.scan_state.reason;
  $("openChart").href = "../?symbol=" + encodeURIComponent(detail.market.symbol);
  const audit = new URL("journal", api);
  audit.searchParams.set("symbol", detail.market.symbol);
  $("journalApi").href = audit;
  cards("quoteDetails", [["Bid / ask", `${num(quote?.bid)} / ${num(quote?.ask)}`],
    ["24h turnover", money(quote?.turnover)], ["24h volume", num(quote?.volume)],
    ["Open interest", num(quote?.openInterest)], ["Funding", pct(quote?.funding)],
    ["10-level imbalance", pct(quote?.imbalance)], ["Quote timestamp (IST)", stamp(quote?.exchangeTime)]]);
  const expired = plan && (plan.signalExpires ?? plan.expires) <= dt();
  $("forecastStatus").textContent = plan ? `${expired ? "Expired forecast" : plan.decision} · ${plan.reason}` : "No forecast for this horizon.";
  const model = plan?.champion?.sides.find((item) => item.side === side);
  const research = plan?.research?.[side];
  const display = model?.p ?? research?.probabilities;
  const labels = model ? "Calibrated" : "Simulated";
  const up = plan?.champion?.direction;
  const advanced = plan?.context;
  cards("forecastMetrics", plan?.levels ? [
    ["Reference", num(plan.reference)], ["Entry zone", plan.entryZone.map(num).join(" – ")],
    ["Stop", num(plan.levels[side].stop)], ["Target", num(plan.levels[side].target)],
    ["Reward / risk", num(Math.abs((plan.levels[side].target - plan.reference) / (plan.levels[side].stop - plan.reference)))],
    [labels + " target first", pct(display?.[0])], [labels + " stop first", pct(display?.[1])], [labels + " neither", pct(display?.[2])],
    [up ? "Calibrated up / down" : "Simulated up / down", `${pct(up?.[0] ?? research?.up)} / ${pct(up?.[1] ?? research?.down)}`],
    ["GBM expected return", pct(research?.terminalMean)], ["Horizon volatility", pct(plan.horizonVol)],
    [model ? "Calibrated net EV" : "Simulated net EV", pct(model?.ev ?? research?.estimatedEV)],
    ["Path convergence Δ", pct(research?.convergence)],
    ["MC target interval", research?.intervals?.[0]?.map(pct).join(" to ") ?? "—"],
    ["Estimated fees, spread & slippage", pct(plan.costs.fee + plan.costs.spread + plan.costs.slip)],
    ["Estimated funding for side", pct(plan.costs.fundingEstimate * (side === "long" ? 1 : -1))],
    ["Regime", plan.regime], ["Feature snapshot (IST)", stamp(plan.featuresAt)],
    ["Expires (IST)", stamp(plan.signalExpires ?? plan.expires)], ["Validated model", plan.modelVersion ?? "—"],
    ["Turnover change (log)", num(advanced?.turnoverChange)], ["Open interest change (log)", num(advanced?.oiChange)],
    ["Funding change", pct(advanced?.fundingChange)],
  ] : []);
  const plots = $("researchExamples");
  plots.replaceChildren();
  if (research) {
    const paths = plan.research.long.paths;
    plots.append(plot("GBM research paths · simulated, starting at the observed quote", paths.map((p) =>
      ({ color: "#89b6ed", rows: p.map((v, i) => [i, v]) }))));
    plots.append(plot("Simulated terminal price quantiles · 5%, 25%, 50%, 75%, 95%", [{
      color: "#74dfac", rows: research.distribution.map(({ q, price }) => [q, price]),
    }]));
  }
  const journal = $("journalRows");
  journal.replaceChildren();
  for (const item of detail.journal) {
    const outcomes = item.outcome?.perSide;
    row(journal, [stamp(item.created), item.horizon + "m", item.decision, item.reason,
      outcomes ? `${["Up", "Down", "Flat"][item.outcome.direction]}${Object.values(outcomes).some((o) => o.ambiguous) ? " · ambiguous bar" : ""}` :
        item.outcome?.status ?? "Pending",
      num(item.outcome?.errors?.champion ?? item.outcome?.errors?.challenger ?? item.outcome?.errors?.simulated),
      outcomes ? `${pct(outcomes.long.net)} / ${pct(outcomes.short.net)}` : "—"]);
  }
  renderModel(detail);
}

async function loadDetail(symbol, scroll = false) {
  selected = symbol;
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  if (scroll) {
    detail = null;
    $("details").hidden = false;
    $("detailTitle").textContent = symbol;
    $("detailStatus").textContent = "Loading market details…";
    for (const id of ["quoteDetails", "forecastMetrics", "researchExamples", "modelReport", "journalRows"]) $(id).replaceChildren();
    $("details").scrollIntoView({ block: "start" });
  }
  try { detail = await get("detail", symbol, controller.signal); renderDetail(); }
  catch (error) { if (!controller.signal.aborted) $("detailStatus").textContent = error.message; }
}

async function refresh() {
  if (pending || document.hidden) return;
  pending = true;
  try {
    data = await get("markets", null, AbortSignal.timeout(12000));
    synced = { now: data.status.now, at: performance.now() };
    renderMarkets();
    if (selected) await loadDetail(selected);
  } catch {
    data = null;
    $("marketRows").replaceChildren();
    $("overview").replaceChildren();
    $("service").textContent = browser ? "Browser research unavailable" : "Research backend unavailable";
    $("marketStatus").textContent = browser ? "Check browser storage and reload to retry." :
      "Start the Stochastic Quant AI service to scan Delta India markets.";
    if (selected) $("detailStatus").textContent = "Disconnected · last displayed research may be stale";
  } finally { pending = false; }
}

for (const id of ["search", "sort", "scanHorizon"]) $(id).addEventListener("input", () => { limit = 45; renderMarkets(); });
for (const id of ["detailHorizon", "side"]) $(id).addEventListener("change", renderDetail);
$("more").addEventListener("click", () => { limit += 45; renderMarkets(); });
$("scanToggle").addEventListener("click", async () => {
  if (controlCount) return;
  userPaused = !userPaused;
  await setScanning(!userPaused && !document.hidden);
  void refresh();
});
$("journalDownload").addEventListener("click", async () => {
  if (!selected || !browser) return;
  try {
    const snapshot = await browser.call("journal", selected);
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }));
    const anchor = tag("a");
    anchor.href = url;
    anchor.download = selected + "-stochastic-journal.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { $("detailStatus").textContent = error.message; }
});
document.addEventListener("visibilitychange", async () => {
  if (browser) await setScanning(!userPaused && !document.hidden);
  if (!document.hidden) void refresh();
});
window.addEventListener("pagehide", () => { if (browser) void browser.call("pause").catch(() => {}); });
window.addEventListener("pageshow", ({ persisted }) => {
  if (persisted && browser) void setScanning(!userPaused && !document.hidden).then(refresh);
});
try { await connectRuntime(); }
catch (error) {
  $("service").textContent = "Browser research unavailable";
  $("marketStatus").textContent = error.message;
}
void refresh();
setInterval(refresh, browser ? 5000 : 15000);
