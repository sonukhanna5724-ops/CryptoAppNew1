import { browserClient } from "./browser-client.mjs";

const $ = (id) => document.getElementById(id);
const base = new URL("../api/kronos/", location.href);
const numbers = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const clock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "short", timeStyle: "medium" });
const chartClock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const showNumber = (x) => Number.isFinite(x) ? numbers.format(x) : "—";
const percent = (x) => Number.isFinite(x) ? (x * 100).toFixed(2) + "%" : "—";
const stamp = (t) => Number.isFinite(t) ? clock.format(t * 1000) : "—";
const stateLabels = { loading: "Loading Kronos-small weights", ready: "Kronos-small · scanning", "data-error": "Delta data unavailable",
  "model-unavailable": "Kronos model unavailable", idle: "Browser scanner ready to start",
  paused: "Browser scanner paused", busy: "Kronos is running in another tab" };
let data = null, selected = null, order = 0, detailOrder = 0, limit = 40, chart = null, chartKey;
let marketRequest, detailRequest, browser, wanted = false, toggleBusy = false;

async function http(path, params, signal) {
  const url = new URL(path, base);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(url, { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) throw new Error("Kronos service unavailable");
  return response.json();
}

async function chooseRuntime() {
  const force = new URL(location.href).searchParams.get("runtime");
  if (force !== "browser") {
    try {
      const service = await http("status", {}, AbortSignal.timeout(2500));
      if (service.service === "kronos" || force === "server") return;
    } catch {
      if (force === "server") return;
    }
  }
  browser = browserClient();
  $("browserControls").hidden = false;
}

function api(path, params, signal) { return browser ? browser(path, params, signal) : http(path, params, signal); }

async function setBrowserRun(active) {
  if (!browser) return;
  try { await browser(active ? "start" : "pause"); }
  catch (error) { $("service").textContent = error.message; }
}

function renderBrowser(result) {
  if (["busy", "model-unavailable"].includes(result.state)) wanted = false;
  $("toggleScanner").textContent = wanted ? "Pause scanner" :
    result.state === "idle" ? "Start scanner" : "Resume scanner";
  const progress = result.progress;
  $("downloadProgress").hidden = result.state !== "loading" || !progress;
  if (progress) {
    $("downloadProgress").max = progress.total;
    $("downloadProgress").value = progress.done;
    if (result.state === "loading") $("service").textContent += " · " +
      (progress.done === progress.total ? "Preparing model sessions" : Math.floor(progress.done / progress.total * 100) + "%");
  }
}

function element(tag, content) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  return node;
}

function row(values) {
  const tr = element("tr");
  for (const value of values) {
    const td = element("td");
    if (value instanceof Node) td.append(value);
    else td.textContent = value;
    tr.append(td);
  }
  return tr;
}

function options(target, values, label) {
  const select = $(target);
  const previous = select.value;
  if ([...select.options].map((option) => option.value).join() !== values.join()) {
    select.replaceChildren(...values.map((value) => new Option(label(value), value)));
  }
  if (values.map(String).includes(previous)) select.value = previous;
  select.disabled = false;
}

function renderMarkets() {
  if (!data) return;
  const query = $("search").value.trim().toUpperCase(), sort = $("sort").value;
  const rows = data.markets.filter((market) => market.symbol.includes(query));
  const key = { liquidity: "turnover", return: "expectedReturn", rank: "riskScore" }[sort];
  if (key) rows.sort((a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity) || (b.turnover ?? 0) - (a.turnover ?? 0));
  else rows.sort((a, b) => a.symbol.localeCompare(b.symbol));
  $("markets").replaceChildren(...rows.slice(0, limit).map((market) => {
    const button = element("button", market.symbol);
    button.type = "button";
    button.addEventListener("click", () => { selected = market.symbol; void loadDetail(true); });
    const signal = element("span", market.signal);
    signal.className = market.signal.toLowerCase();
    const probability = (side, frequency) => {
      const cell = element("span", percent(market.calibrated?.[side]));
      if (frequency != null) cell.append(element("small", percent(frequency) + " samples"));
      return cell;
    };
    return row([button, market.frame, showNumber(market.price), showNumber(market.forecastPrice),
      percent(market.expectedReturn), probability(0, market.upSample), probability(1, market.downSample),
      showNumber(market.riskScore), signal, market.status]);
  }));
  $("scanStatus").textContent = rows.length + " markets · " + rows.filter((market) => market.forecastPrice !== null).length + " with current forecasts";
  $("more").hidden = rows.length <= limit;
}

function removeChart() {
  chart?.remove();
  chart = null;
  chartKey = null;
  $("chartPanel").hidden = true;
}

function draw(forecast) {
  if (!forecast || !globalThis.LightweightCharts) { removeChart(); return; }
  if (chartKey === forecast.id) return;
  removeChart();
  $("chartPanel").hidden = false;
  chart = globalThis.LightweightCharts.createChart($("chart"), { autoSize: true,
    layout: { background: { color: "#131d2a" }, textColor: "#b7c5d8" },
    grid: { vertLines: { color: "#273445" }, horzLines: { color: "#273445" } },
    localization: { timeFormatter: stamp },
    timeScale: { timeVisible: true, secondsVisible: false, tickMarkFormatter: (time) => chartClock.format(time * 1000) },
  });
  const values = [...forecast.historical, ...forecast.forecast].flatMap((bar) => [bar.open, bar.high, bar.low, bar.close]);
  const low = Math.min(...values);
  const precision = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(low))));
  const priceFormat = { type: "price", precision, minMove: 10 ** -precision };
  const historical = chart.addCandlestickSeries({ upColor: "#45c397", downColor: "#ea784f", borderVisible: false,
    wickUpColor: "#45c397", wickDownColor: "#ea784f", priceFormat });
  const projected = chart.addCandlestickSeries({ upColor: "#b5a2fe", borderVisible: false, downColor: "#7364bd",
    wickUpColor: "#b5a2fe", wickDownColor: "#9889de", priceLineVisible: false, priceFormat });
  historical.setData(forecast.historical);
  projected.setData(forecast.forecast);
  for (const key of ["q10", "q90"]) {
    const range = chart.addLineSeries({ color: "#84b6ed", lineStyle: 2, lineWidth: 1,
      lastValueVisible: false, priceLineVisible: false, priceFormat });
    range.setData(forecast.forecast.map((bar) => ({ time: bar.time, value: bar[key] })));
  }
  chart.timeScale().fitContent();
  chartKey = forecast.id;
}

function renderDetail(out) {
  $("marketTitle").textContent = out.symbol;
  $("chartLink").href = "../?symbol=" + encodeURIComponent(out.symbol);
  $("detail").hidden = false;
  const f = out.forecast;
  const current = data.markets.find((market) => market.symbol === out.symbol);
  const live = !!f && data.state === "ready" && current?.forecastPrice != null && data.now < f.entry && current?.price != null;
  $("marketStatus").textContent = f ? (live ? f.reason : "Archived forecast · " + stamp(f.generated)) :
    current?.status ?? "Waiting for the first forecast";
  $("metrics").replaceChildren(...(f ? [
    ["Reference close", showNumber(f.reference)], ["Target time (IST)", stamp(f.ends)],
    ["Expected return", percent(f.expectedReturn)], ["Horizon volatility", percent(f.volatility)],
    ["10th / 90th return quantiles", percent(f.downside) + " / " + percent(f.upside)],
    ["Up / down / flat path samples", [f.upSample, f.downSample, f.flatSample].map(percent).join(" / ")],
    ["Round-trip execution estimate", percent(f.cost?.execution)], ["Estimated long funding", percent(f.cost?.funding)],
    ["Sample paths", showNumber(f.samples)],
  ].map(([key, value]) => {
    const card = element("div");
    card.append(element("dt", key), element("dd", value));
    return card;
  }) : []));
  draw(f);
  $("journal").replaceChildren(...out.journal.map(({ prediction: p, outcome }) => row([
    stamp(p.generated), stamp(p.ends), p.version, p.signal, showNumber(p.forecastPrice),
    showNumber(outcome?.actualPrice), percent(outcome?.actualReturn), percent(outcome?.paperNetReturn),
    outcome?.status ?? "Awaiting closed candles",
  ])));
  const report = out.evaluation;
  $("evaluationTable").hidden = !report;
  $("evaluationStatus").textContent = report ?
    (report.passed ? "Held-out validation passed" : "Held-out validation failed") + " · " + stamp(report.through) +
      " · " + report.folds.at(-1).kronos.windows + " test windows · " + percent(report.assumedSpread) + " assumed spread" :
    "No walk-forward evaluation has been run for this market, timeframe, and holding period.";
  const fold = report?.folds.at(-1);
  $("evaluation").replaceChildren(...(fold ? [["Calibrated Kronos", fold.kronos], ["Raw path samples", fold.rawSamples],
    ["Unconditional · no trade", fold.frequencyNoTrade], ["Always long", fold.alwaysLong]].map(([name, m]) => row([
    name, percent(m.accuracy), showNumber(m.brier), showNumber(m.logLoss), percent(m.ece),
    name === "Raw path samples" ? "—" : percent(m.netReturn), name === "Raw path samples" ? "—" : percent(m.maxDrawdown),
    showNumber(m.annualizedSharpe), showNumber(m.profitFactor),
  ])) : []));
}

async function loadDetail(scroll = false) {
  if (!selected || !data) return;
  const sequence = ++detailOrder;
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  try {
    const out = await api("detail", { frame: data.frame, horizon: data.horizon, symbol: selected }, controller.signal);
    if (sequence === detailOrder) {
      renderDetail(out);
      if (scroll) $("detail").scrollIntoView({ block: "start" });
    }
  } catch (error) {
    if (!controller.signal.aborted && sequence === detailOrder) {
      $("detail").hidden = false;
      $("marketTitle").textContent = selected;
      $("marketStatus").textContent = "Forecast detail unavailable.";
      $("metrics").replaceChildren();
      $("journal").replaceChildren();
      $("evaluation").replaceChildren();
      $("evaluationStatus").textContent = "";
      $("evaluationTable").hidden = true;
      removeChart();
    }
  }
}

async function refresh() {
  if (document.hidden) return;
  const sequence = ++order;
  marketRequest?.abort();
  const controller = new AbortController();
  marketRequest = controller;
  const profile = {};
  if ($("frame").value) profile.frame = $("frame").value;
  if ($("horizon").value) profile.horizon = $("horizon").value;
  try {
    const snapshot = await api("markets", profile, controller.signal);
    if (sequence !== order) return;
    data = snapshot;
    options("frame", data.frames, String);
    options("horizon", data.horizons, (n) => n + (n === 1 ? " candle" : " candles"));
    const source = browser ? "Browser" : "Backend";
    $("service").textContent = (data.state === "ready" ? source + " scanner · Kronos-small" : stateLabels[data.state] ?? data.state) +
      (data.error ? " · " + data.error : "");
    if (browser) renderBrowser(data);
    renderMarkets();
    void loadDetail();
  } catch (error) {
    if (controller.signal.aborted || sequence !== order) return;
    data = null;
    $("markets").replaceChildren();
    $("service").textContent = browser ? "Browser scanner unavailable" : "Kronos service unavailable";
    $("scanStatus").textContent = browser ? "Reload to try the browser scanner again." :
      "Start the Python Kronos service and open the terminal from that service.";
    $("more").hidden = true;
    $("detail").hidden = true;
    removeChart();
  }
}

for (const id of ["search", "sort"]) $(id).addEventListener("input", () => { limit = 40; renderMarkets(); });
for (const id of ["frame", "horizon"]) $(id).addEventListener("change", () => {
  detailOrder++;
  detailRequest?.abort();
  $("detail").hidden = true;
  removeChart();
  void refresh();
});
$("more").addEventListener("click", () => { limit += 40; renderMarkets(); });
$("toggleScanner").addEventListener("click", async () => {
  if (toggleBusy) return;
  wanted = !wanted;
  toggleBusy = true;
  $("toggleScanner").disabled = true;
  try { await setBrowserRun(wanted); }
  finally { toggleBusy = false; $("toggleScanner").disabled = false; }
  void refresh();
});
// The worker can keep scanning when the document is hidden. Chromium controls background suspension.
document.addEventListener("visibilitychange", refresh);
window.addEventListener("pagehide", () => { void setBrowserRun(false); });
window.addEventListener("pageshow", ({ persisted }) => { if (persisted) void setBrowserRun(wanted).then(refresh); });
try { await chooseRuntime(); }
catch (error) { $("service").textContent = error.message; }
setInterval(refresh, 3000);
void refresh();
