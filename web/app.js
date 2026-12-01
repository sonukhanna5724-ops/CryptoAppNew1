import { bucket, CandleBook, change, FRAMES, getCandles, getTickers, number, priceFormat,
  rateLimitRemaining, readCandle, shiftBucket, SOCKET, sourceStep } from "./market-data.mjs";
import { createMarketPicker } from "./market-picker.mjs";
import { emaOverlay } from "./algo/strategy.mjs";
import { paperSymbols, longSymbols, longPositions, publishCatalog, publishConnection, publishMessage, wire } from "./algo/wire.mjs";
import { CHART_TYPES, EVENT_TYPES, initChartSettings, loadChartSettings } from "./chart-settings.mjs";
import { EventProjection, heikinAshi } from "./chart-projections.mjs";
import { EventSeries, eventIndex, eventRow, eventTime } from "./event-series.mjs";
import { validateChartSettings } from "./price-grid.mjs";

const IST = 19_800;
const RESYNC_MS = 60_000;
const FEED_TIMEOUT_MS = 35_000;
const MARKET_STALE_MS = 45_000;
const MIN_RECONNECT_MS = 2500;
const CACHE_TTL_MS = 20_000;
const MAX_CACHED_VIEWS = 8;
const $ = (id) => document.getElementById(id);
const css = (property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim();
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const timeLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour12: false, timeStyle: "medium" });

function loadSetting(key) { try { return localStorage.getItem(key); } catch { return null; } }
function saveSetting(key, value) { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } }

const url = new URL(location.href);
const initialSymbol = url.searchParams.get("symbol")?.trim().toUpperCase() || loadSetting("symbol") || "BTCUSD";
const savedFrame = loadSetting("tf");
let view, products = new Map(), displayed = [], precision = 1, userMoved = false, hovering = false;
let quote, socket, retry = MIN_RECONNECT_MS, lastMessage = 0, lastMarketMessage = 0, skewMs = 0, hasConnected = false;
let backfillTimer, confirmTimer, pendingSubscriptions = new Map();
const savedType = loadSetting("chartType");
let chartType = CHART_TYPES.includes(savedType) ? savedType : "candlestick";
const eventSettings = Object.fromEntries(EVENT_TYPES.map((type) => [type, loadChartSettings(type, loadSetting(type))]));
const eventMode = () => EVENT_TYPES.includes(chartType);
const marketTick = () => products.get(view.symbol)?.tick ?? (view.symbol === "BTCUSD" ? 0.5 : undefined);
let series, projection, previewBrick, transformed = [], rawRange, tradeOverlay;
const candleStamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short",
});
const stamp = (time) => `${candleStamp.format(time * 1000)} IST`;

const cache = new Map();

const chart = LightweightCharts.createChart($("chart"), {
  autoSize: true,
  layout: { background: { type: "solid", color: "transparent" }, textColor: css("--muted"),
    fontFamily: "Inter, system-ui, sans-serif", fontSize: 11, attributionLogo: true },
  grid: { vertLines: { color: css("--grid") }, horzLines: { color: css("--grid") } },
  rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.24 } },
  timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4, barSpacing: 9,
    tickMarkFormatter: (time) => eventMode() ? String(eventIndex(time) + 1) : null },
  localization: {
    timeFormatter: (time) => {
      if (!eventMode()) return stamp(time - IST);
      const row = eventRecord(time);
      return row ? stamp(row.sourceTime ?? row.endTime) : "";
    },
  },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  handleScroll: { vertTouchDrag: false },
});
function eventPrice(price) {
  if (!(price > 0) || !Number.isFinite(price)) return "—";
  const grid = projection?.engine.grid;
  if (!grid) return fmt(price);
  const spacing = grid.fixed ?? price * Math.expm1(grid.logStep);
  const digits = Math.max(precision, Math.min(16, Math.max(0, 1 - Math.floor(Math.log10(spacing)))));
  return price.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function eventRecord(time) {
  const index = eventIndex(time);
  const items = projection?.records;
  return items?.[index] ?? (index === items?.length ? previewBrick : null);
}

function createSeries() {
  if (series) chart.removeSeries(series);
  const format = { type: "price", minMove: chartTick, precision };
  if (eventMode()) {
    const pane = new EventSeries(chartType, eventSettings[chartType], () => css("--grid"));
    series = chart.addCustomSeries(pane, {
      lastValueVisible: false, priceLineVisible: false,
      priceFormat: { type: "custom", minMove: 1, formatter: (index) => eventPrice(projection?.engine.grid?.level(index)) },
    });
  } else if (chartType === "line") {
    series = chart.addLineSeries({ color: "#547aaf", lineWidth: 2, priceFormat: format });
  } else if (chartType === "bar") {
    series = chart.addBarSeries({ upColor, downColor, priceFormat: format });
  } else {
    series = chart.addCandlestickSeries({ upColor, downColor, borderVisible: false,
      wickUpColor: upColor, wickDownColor: downColor, priceFormat: format });
  }
}
const volume = chart.addHistogramSeries({
  priceScaleId: "", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false,
});
volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

const scale = chart.timeScale();
let upColor = css("--up"), downColor = css("--dn");
const withIST = (candle) => ({ ...candle, time: candle.time + IST });
const volumePoint = (candle) => candle.volume === null ? { time: candle.time + IST } :
  { time: candle.time + IST, value: candle.volume, color: (candle.close >= candle.open ? upColor : downColor) + "55" };
const latest = () => displayed.at(-1);
const exchangeMs = () => Date.now() - skewMs;
const exchangeNow = () => Math.floor(exchangeMs() / 1000);

const makePriceFormatter = () => new Intl.NumberFormat("en-US", {
    minimumFractionDigits: precision, maximumFractionDigits: precision,
});
let priceFormatter = makePriceFormatter();
const fmt = (value) => Number.isFinite(value) ? priceFormatter.format(value) : "—";

function fitRecent() {
  const size = eventMode() ? projection?.records.length : displayed.length;
  if (!size) return;
  const count = eventMode() ? 60 : view.frame.count;
  if (size <= count) scale.fitContent();
  else scale.setVisibleLogicalRange({ from: size - count - 1, to: size + 3 });
}

for (const event of ["wheel", "pointerdown", "touchstart"]) {
  $("chart").addEventListener(event, () => { userMoved = true; }, { passive: true });
}
$("chart").addEventListener("dblclick", () => { userMoved = false; fitRecent(); });
new ResizeObserver(() => { if (!userMoved) requestAnimationFrame(fitRecent); }).observe($("chart"));

function theme() {
  upColor = css("--up"); downColor = css("--dn");
  chart.applyOptions({ layout: { textColor: css("--muted") },
    grid: { vertLines: { color: css("--grid") }, horzLines: { color: css("--grid") } } });
  if (!eventMode() && chartType !== "line") {
    series.applyOptions({ upColor, downColor, wickUpColor: upColor, wickDownColor: downColor });
  }
  if (!eventMode()) volume.setData(displayed.map(volumePoint));
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", theme);

function showLegend(candle, size) {
  const up = candle ? (candle.close >= candle.open ? "up" : "dn") : "";
  $("lgTime").textContent = candle ? new Date(candle.time * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
  for (const [id, value] of [["lgO", candle?.open], ["lgH", candle?.high], ["lgL", candle?.low], ["lgC", candle?.close]]) {
    $(id).textContent = fmt(value);
    $(id).className = up;
  }
  $("lgV").textContent = Number.isFinite(size) ? compact.format(size) : "—";
}

function showEventLegend(record) {
  let text = "";
  if (record && chartType === "renko") {
    text = `${record.provisional ? "Provisional" : record.direction === 1 ? "Bullish" : "Bearish"} brick · ` +
      `Open ${eventPrice(record.open)} · Close ${eventPrice(record.close)} · Source candle ${stamp(record.sourceTime)}`;
  } else if (record) {
    const first = record.boxes[0].price, last = record.boxes.at(-1).price;
    text = `${record.direction === 1 ? "X" : "O"} column · ${record.boxes.length} boxes · ` +
      `${eventPrice(first)} to ${eventPrice(last)} · ${stamp(record.startTime)} → ${stamp(record.endTime)}`;
  }
  if ($("eventLegend").textContent !== text) $("eventLegend").textContent = text;
}

function showLatestLegend() {
  if (hovering) return;
  if (eventMode()) showEventLegend(projection?.invalid ? null : previewBrick ?? projection?.records.at(-1));
  else {
    const candle = chartType === "heikin-ashi" ? transformed.at(-1) : latest();
    showLegend(candle && withIST(candle), latest()?.volume);
  }
}

chart.subscribeCrosshairMove((point) => {
  if (eventMode()) {
    const record = point.time && eventRecord(point.time);
    hovering = !!record;
    if (record) showEventLegend(record);
    else showLatestLegend();
    return;
  }
  const row = point.time && point.seriesData.get(series);
  const candle = chartType === "line" && row ? view.book.at(point.time - IST) : row;
  hovering = !!candle;
  if (candle) showLegend(chartType === "line" ? withIST(candle) : candle, point.seriesData.get(volume)?.value);
  else showLatestLegend();
});

const same = (a, b) => a && b && a.time === b.time && a.open === b.open &&
  a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;

function timeRow(candle, index) {
  if (chartType === "line") return { time: candle.time + IST, value: candle.close };
  if (chartType !== "heikin-ashi") return withIST(candle);
  const ha = heikinAshi(candle, transformed[index - 1]);
  transformed[index] = ha;
  return withIST(ha);
}

function updateSeries(candle, index) {
  series.update(timeRow(candle, index));
  volume.update(volumePoint(candle));
}

function rebuildTimeSeries() {
  transformed = [];
  series.setData(displayed.map(timeRow));
  volume.setData(displayed.map(volumePoint));
}

function refreshProvisional(force = false) {
  if (chartType !== "renko" || !eventSettings.renko.provisional || !projection) return;
  const candle = latest();
  const opening = bucket(exchangeNow(), view.frame);
  let next = null;
  if (!projection.error && !view.gap && socket?.readyState === WebSocket.OPEN &&
      candle?.time === opening && view.lastCandleTimestamp / 1e6 >= opening && fresh(view.lastCandleTimestamp) &&
      view.book.closedThrough >= opening) {
    try { next = projection.engine.provisional(candle); }
    catch (error) { if (!(error instanceof RangeError)) throw error; }
  }
  if (force || previewBrick?.sourceTime !== next?.sourceTime ||
      previewBrick?.openIndex !== next?.openIndex || previewBrick?.closeIndex !== next?.closeIndex) {
    const index = projection.records.length;
    if (next) series.update(eventRow(chartType, next, index));
    else if (previewBrick) series.update({ time: eventTime(index) });
    previewBrick = next;
  }
}

function eventStatus(message) {
  if ($("eventStatus").textContent !== message) $("eventStatus").textContent = message;
}

function syncEventSeries() {
  const settings = eventSettings[chartType];
  const invalid = validateChartSettings(chartType, settings, number(marketTick()));
  if (invalid) {
    if (!projection.invalid) {
      series.setData([]);
      projection.invalid = true;
      previewBrick = null;
    }
    eventStatus(invalid + " Update chart settings for this market.");
    return;
  }
  if (projection.invalid) projection = new EventProjection(chartType, settings);
  const oldLength = projection.records.length;
  const range = userMoved && scale.getVisibleLogicalRange();
  const result = projection.sync(view.book);
  const records = projection.records;
  if (result.reset || (result.changed && (!oldLength || records.length - result.from > 128))) {
    previewBrick = null;
    series.setData(records.map((record, index) => eventRow(chartType, record, index)));
    if (range) {
      const shift = result.reset ? records.length - oldLength : 0;
      scale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
    }
  } else if (result.changed) {
    for (let i = result.from; i < records.length; i++) series.update(eventRow(chartType, records[i], i));
  }
  refreshProvisional(result.changed);
  if (result.changed && !userMoved) fitRecent();
  const unit = chartType === "renko" ? "bricks" : "columns";
  const count = records.length ? `${records.length.toLocaleString("en-US")} confirmed ${unit}` :
    (view.recent && !displayed.length ? "Loading source candles…" : `No confirmed ${unit} in the loaded range.`);
  eventStatus(projection.error || count);
}

function chartPresentation() {
  const synthetic = chartType === "heikin-ashi";
  $("legend").hidden = eventMode();
  $("chartDetails").hidden = !eventMode() && !synthetic;
  $("chartSettingsButton").hidden = !eventMode();
  $("eventLegend").textContent = "";
  eventStatus("");
  $("price").setAttribute("aria-label", "Actual exchange price");
  if (synthetic) $("chartMethod").textContent = "Synthetic Heikin Ashi OHLC · Volume from exchange candles";
  if (eventMode()) {
    const { mode, percent, fixed, atr, reversal, method } = eventSettings[chartType];
    const size = mode === "percent" ? `${percent}% logarithmic` : mode === "fixed" ? `${fixed} absolute` : `ATR(14) × ${atr} at initialization`;
    const scheme = method === "close" ? "Close Only" : "High–Low";
    const unit = chartType === "renko" ? "brick" : "box";
    $("chartMethod").textContent = `${size} · ${reversal}-${unit} reversal · ${scheme} · ${view.label} source · Event axis · Volume unavailable on this chart`;
  }
  chart.applyOptions({
    grid: { vertLines: { visible: !eventMode() }, horzLines: { visible: !eventMode() } },
    rightPriceScale: { scaleMargins: { top: 0.08, bottom: eventMode() ? 0.10 : 0.24 } },
  });
  scale.applyOptions({ timeVisible: eventMode() || sourceStep(view.frame) < 86_400,
    secondsVisible: eventMode(), barSpacing: eventMode() ? 14 : 9 });
}

function resetChartSeries() {
  projection = eventMode() ? new EventProjection(chartType, eventSettings[chartType]) : null;
  previewBrick = null;
  hovering = false;
  createSeries();
  chart.clearCrosshairPosition();
  chartPresentation();
  if (eventMode()) {
    volume.setData([]);
    syncEventSeries();
  } else rebuildTimeSeries();
  showLatestLegend();
}

function paintSnapshot(ctx) {
  const incoming = ctx.book.all();
  const previous = displayed;
  displayed = incoming;
  if (eventMode()) {
    syncEventSeries();
  } else if (previous.length && incoming.length >= previous.length &&
      previous.at(-1).time === incoming[previous.length - 1].time &&
      previous.slice(0, -1).every((bar, i) => same(bar, incoming[i]))) {
    for (let i = previous.length - 1; i < incoming.length; i++) {
      if (!same(previous[i], incoming[i])) updateSeries(incoming[i], i);
    }
  } else if (incoming.length || previous.length) {
    const range = userMoved && scale.getVisibleLogicalRange();
    const shift = previous.length && incoming.findIndex((bar) => bar.time === previous[0].time);
    rebuildTimeSeries();
    if (range && shift >= 0) scale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
    else if (!userMoved) fitRecent();
  }
  if (!products.has(ctx.symbol)) setPrecision();
  showLatestLegend();
  if (tradeOverlay?.ctx === ctx && tradeOverlay.lines) drawTradeOverlay();
  updateHistoryStatus(ctx);
}

function paintLive(ctx) {
  ctx.paintTimer = null;
  if (ctx !== view) return;
  const times = [...ctx.pending].sort((a, b) => a - b);
  ctx.pending.clear();
  if (times.some((time) => time < latest()?.time)) return paintSnapshot(ctx);
  for (const time of times) {
    const candle = ctx.book.at(time);
    if (!candle || same(latest(), candle)) continue;
    if (latest()?.time === time) displayed[displayed.length - 1] = candle;
    else displayed.push(candle);
    if (!eventMode()) updateSeries(candle, displayed.length - 1);
  }
  refreshProvisional();
  showLatestLegend();
  updateHistoryStatus(ctx);
}

function scheduleConfirmation() {
  clearTimeout(confirmTimer);
  if (!eventMode()) return;
  const ctx = view;
  const close = shiftBucket(bucket(exchangeNow(), ctx.frame), ctx.frame, 1);
  confirmTimer = setTimeout(() => {
    if (!document.hidden && exchangeNow() >= close) {
      if (ctx.recent) ctx.confirmAfter = close;
      else loadHistory(ctx);
    }
    scheduleConfirmation();
  }, Math.min(2_000_000_000, Math.max(500, (close - exchangeNow()) * 1000 + 1200)));
}

function updateHistoryStatus(ctx) {
  const status = ctx.recentError || ctx.olderError || (rateLimitRemaining() ? "Delta rate limit cooldown" : "") ||
    (ctx.older ? "Loading earlier candles…" : !displayed.length && ctx.recent ? "Loading candles…" :
      ctx.gap ? "Recovering missing candles…" : !displayed.length ? "No candles in the loaded range." : "");
  const description = displayed.length ?
    `${displayed.length.toLocaleString("en-US")} ${ctx.label} candles · IST${ctx.frame.aggregate ? " · From " + ctx.frame.source + " candles" : ""}` :
    `${ctx.symbol} · ${ctx.label}`;
  const summary = status ? `${status} · ${description}` : description;
  if ($("foot").textContent !== summary) $("foot").textContent = summary;
  $("older").hidden = ctx.book.coveredFrom === null;
  const atLimit = eventMode() && projection?.bars.length >= eventSettings[chartType].maxBars;
  $("older").disabled = !!ctx.older || !!ctx.endOfHistory || atLimit;
  $("older").textContent = ctx.endOfHistory ? "Start of market history" :
    atLimit ? "Source candle limit reached" : "Load earlier candles";
}

async function loadHistory(ctx, older = false) {
  const type = older ? "older" : "recent";
  if (ctx !== view || ctx[type] || (ctx.historical && !older)) return;
  if (older && (ctx.book.coveredFrom === null || ctx.endOfHistory ||
      (eventMode() && projection?.bars.length >= eventSettings[chartType].maxBars))) return;
  if (rateLimitRemaining()) return updateHistoryStatus(ctx);
  const { book, frame } = ctx;
  const now = exchangeNow();
  const end = older ? book.coveredFrom - 1 : now;
  const first = shiftBucket(bucket(end, frame), frame, 1 - frame.count);
  const from = older || book.checkedThrough === null ? first :
    Math.max(book.coveredFrom, Math.min(book.checkedThrough - 2 * sourceStep(frame), ctx.gap?.from ?? end));
  if (from > end) return;

  const request = new AbortController();
  ctx[type] = request;
  ctx[type + "Error"] = "";
  const revision = book.revision;
  updateHistoryStatus(ctx);
  try {
    const rows = await getCandles(ctx.symbol, frame, from, end, request.signal);
    if (ctx !== view) return;
    book.merge(rows, from, end, revision, exchangeNow(), now);
    for (const row of rows) ctx.latestSource = Math.max(ctx.latestSource, row.time);
    if (ctx.gap && from <= ctx.gap.from && end >= ctx.gap.through) ctx.gap = null;
    const launch = products.get(ctx.symbol)?.launch;
    if (Number.isFinite(launch) && from <= bucket(launch, frame)) ctx.endOfHistory = true;
    paintSnapshot(ctx);
  } catch (error) {
    if (!request.signal.aborted && ctx === view) {
      const reason = error.name === "TimeoutError" ? "Delta request timed out" : error.message;
      ctx[type + "Error"] = older ? `Earlier history unavailable: ${reason}` : `History unavailable: ${reason}`;
    }
  } finally {
    ctx[type] = null;
    if (ctx === view) {
      updateHistoryStatus(ctx);
      const missedClose = eventMode() && ctx.confirmAfter > end;
      if (!older) ctx.confirmAfter = null;
      const missedGap = ctx.gap && end < ctx.gap.through && exchangeNow() >= ctx.gap.through;
      if (!older && !ctx.recentError && (missedClose || missedGap)) {
        loadHistory(ctx);
      }
    }
  }
}

scale.subscribeVisibleLogicalRangeChange((range) => {
  if (!view || !range || !userMoved || range.from > 8 || !displayed.length) return;
  clearTimeout(backfillTimer);
  const ctx = view;
  backfillTimer = setTimeout(() => loadHistory(ctx, true), 200);
});
$("older").addEventListener("click", () => loadHistory(view, true));

function acceptCandle(message) {
  const ctx = view, { frame, book } = ctx;
  if (ctx.historical) return false;
  const candle = readCandle(Math.floor(number(message.cst) / 1e6), message.o, message.h, message.l, message.c, message.v);
  const time = number(message.ts);
  if (!candle || !fresh(time) || time / 1e6 < candle.time || candle.time < (book.coveredFrom ?? 0)) return false;
  const step = sourceStep(frame);
  if (candle.time > exchangeNow() + 10 || time / 1e6 >= candle.time + step || !book.live(candle, time)) return false;
  const target = bucket(candle.time, frame);
  const previous = ctx.latestSource;
  ctx.latestSource = Math.max(previous, candle.time);
  if (previous && candle.time > previous + step && candle.time > (book.checkedThrough ?? 0) && book.coveredFrom !== null) {
    const from = Math.max(book.coveredFrom, previous);
    ctx.gap = { from: Math.min(from, ctx.gap?.from ?? from), through: candle.time };
    loadHistory(ctx);
  }
  ctx.lastCandleTimestamp = time;
  ctx.pending.add(target);
  ctx.paintTimer ??= setTimeout(() => paintLive(ctx), 80);
  return markMarketTime(time);
}

function bookFor(symbol, label, frame) {
  const key = symbol + ":" + label;
  const book = cache.get(key) ?? new CandleBook(frame);
  cache.delete(key);
  cache.set(key, book);
  if (cache.size > MAX_CACHED_VIEWS) cache.delete(cache.keys().next().value);
  return book;
}

function productLabel() {
  const product = products.get(view.symbol);
  $("symName").textContent = view.symbol;
  $("instrumentName").textContent = product?.name || "Delta Exchange India";
  $("marketIcon").textContent = product?.asset?.slice(0, 4) || view.symbol.match(/^[A-Z0-9]{1,4}/)?.[0] || "Δ";
  $("funding").hidden = !!product?.type && product.type !== "perpetual_futures";
}

function setPrecision() {
  const base = quote.price ?? latest()?.close;
  const format = priceFormat(marketTick(), base);
  if (format.precision !== precision || format.minMove !== chartTick) {
    precision = format.precision;
    chartTick = format.minMove;
    priceFormatter = makePriceFormatter();
    if (!eventMode()) series.applyOptions({ priceFormat: format });
    showLatestLegend();
  }
}
let chartTick = 0.5;

function showPrice(price, timestamp, source) {
  const element = $("price");
  const previous = quote.price;
  quote.price = price;
  quote.priceTime = timestamp;
  quote.source = source;
  setPrecision();
  const formatted = fmt(price);
  if (element.textContent !== formatted) element.textContent = formatted;
  if (previous !== null && price !== previous) {
    element.classList.toggle("flash-up", price > previous);
    element.classList.toggle("flash-dn", price < previous);
  }
  const title = `${formatted} · ${view.symbol}`;
  if (document.title !== title) document.title = title;
  showPriceSource();
}

function showPriceSource() {
  if (quote.price === null || !quote.priceTime) {
    $("priceSource").textContent = "";
    return;
  }
  const live = socket?.readyState === WebSocket.OPEN && Date.now() - lastMarketMessage < MARKET_STALE_MS &&
    fresh(quote.priceTime);
  const label = quote.source === "snapshot" ? "REST snapshot" : quote.source === "trade" ?
    (live ? "Live trade" : "Last trade") : (live ? "Live ticker" : "Last ticker");
  $("priceSource").textContent = `${label} · ${timeLabel.format(quote.priceTime / 1000)} IST`;
}

function updateFunding(value, timestamp) {
  const rate = number(value);
  if (!Number.isFinite(rate) || timestamp < quote.fundingTime) return;
  quote.fundingTime = timestamp;
  $("fundingRate").textContent = rate.toFixed(4) + "%";
}

function applyTicker(open, close, timestamp, snapshot) {
  if (!Number.isFinite(close) || !Number.isFinite(timestamp) || timestamp <= 0 || timestamp < quote.tickerTime) return false;
  quote.tickerTime = timestamp;
  const pct = change(open, close);
  if (Number.isFinite(pct)) {
    const delta = close - open, sign = pct >= 0 ? "+" : "";
    $("chg").className = "chg mono " + (pct >= 0 ? "up" : "dn");
    $("chgAbs").textContent = sign + fmt(delta);
    $("chgPct").textContent = `(${sign}${pct.toFixed(2)}%)`;
  } else {
    $("chg").className = "chg";
    $("chgAbs").textContent = "—";
    $("chgPct").textContent = "";
  }
  // Keep real trades ahead of ticker snapshots unless the trade stream has been quiet.
  if (timestamp >= quote.priceTime && (!quote.tradeTime || timestamp - quote.tradeTime > 10_000_000)) {
    showPrice(close, timestamp, snapshot ? "snapshot" : "ticker");
  }
  return !snapshot && markMarketTime(timestamp);
}

async function refreshTicker(symbol, force = false) {
  const state = quote;
  if (state.request || (!force && Date.now() - state.restAt < RESYNC_MS) || rateLimitRemaining()) return;
  state.request = true;
  try {
    const ticker = await getTickers(symbol);
    if (state !== quote || ticker?.symbol !== symbol) return;
    state.restAt = Date.now();
    state.perpetual = ticker.contract_type === "perpetual_futures";
    if (state.perpetual) reconcileSubscriptions();
    const ts = number(ticker.timestamp);
    applyTicker(number(ticker.open), number(ticker.close), ts, true);
    updateFunding(ticker.funding_rate, ts);
  } catch { /* The stream or the next refresh can provide the quote. */ }
  finally { state.request = false; }
}

const picker = createMarketPicker({
  onSelect(symbol) {
    url.searchParams.set("symbol", symbol);
    history.replaceState(null, "", url);
    selectView(symbol, view.label);
  },
  onProducts(catalog) {
    products = catalog;
    publishCatalog(catalog);
    productLabel();
    setPrecision();
    if (eventMode()) { syncEventSeries(); showLatestLegend(); }
    if (quote.price !== null) $("price").textContent = fmt(quote.price);
    reconcileSubscriptions();
  },
});

function selectView(symbol, label, historical = false) {
  if (view?.symbol === symbol && view.label === label && !view.historical && !historical) return;
  clearTradeOverlay();
  const differentMarket = view?.symbol !== symbol;
  if (view) {
    view.recent?.abort(); view.older?.abort();
    clearTimeout(view.paintTimer);
    clearTimeout(backfillTimer);
  }
  const frame = FRAMES[label];
  const book = historical ? new CandleBook(frame) : bookFor(symbol, label, frame);
  view = { symbol, label, frame, book, historical, pending: new Set(), latestSource: 0 };
  displayed = []; userMoved = false; hovering = false;
  rawRange = null;
  if (differentMarket) {
    quote = { price: null, priceTime: 0, tradeTime: 0, tickerTime: 0, fundingTime: 0, restAt: 0 };
    lastMarketMessage = 0;
    $("price").textContent = "—";
    $("price").classList.remove("flash-up", "flash-dn");
    $("chg").className = "chg";
    $("chgAbs").textContent = "—";
    $("chgPct").textContent = "";
    $("fundingRate").textContent = "—";
    $("priceSource").textContent = "";
    document.title = symbol + " · CryptoAppNew1";
    if (socket?.readyState === WebSocket.OPEN) setConnection("Waiting for " + symbol + "…");
  }
  saveSetting("symbol", symbol);
  saveSetting("tf", label);
  for (const button of $("tf").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.frame === label));
  picker.setActive(symbol);
  resetChartSeries();
  productLabel();
  setPrecision();
  if (book.coveredFrom !== null) {
    for (const time of book.rows.keys()) view.latestSource = Math.max(view.latestSource, time);
    const launch = products.get(symbol)?.launch;
    view.endOfHistory = Number.isFinite(launch) && book.coveredFrom <= bucket(launch, frame);
    paintSnapshot(view);
  } else showLatestLegend();
  reconcileSubscriptions();
  if (book.checkedThrough === null || exchangeMs() - book.checkedThrough * 1000 > CACHE_TTL_MS) loadHistory(view);
  if (differentMarket) refreshTicker(symbol);
  scheduleConfirmation();
}

function sendChannels(action, channels) {
  if (!channels.length) return;
  const symbols = [], existing = [];
  for (const channel of channels) {
    if (channel.name === "ticker") symbols.push(...channel.symbols);
    else existing.push(channel);
  }
  if (symbols.length === 1) existing.push({ name: "ticker", symbols: symbols.splice(0) });
  if (existing.length) socket.send(JSON.stringify({ type: action, payload: { channels: existing } }));
  for (let i = 0; i < symbols.length; i += 40) {
    socket.send(JSON.stringify({ type: action, payload: { channels: [{ name: "ticker", symbols: symbols.slice(i, i + 40) }] } }));
  }
}

function reconcileSubscriptions() {
  if (socket?.readyState !== WebSocket.OPEN || !view) return;
  const { symbol, frame } = view;
  const names = ["ticker", "trades", "candlestick_" + frame.source];
  if (products.get(symbol)?.type === "perpetual_futures" || quote.perpetual) names.push("funding_rate");
  const desired = new Map(names.map((name) => [name + ":" + symbol, { name, symbols: [symbol] }]));
  for (const market of paperSymbols) {
    for (const name of ["trades", "funding_rate"]) desired.set(name + ":" + market, { name, symbols: [market] });
  }
  for (const market of longSymbols) desired.set("ticker:" + market, { name: "ticker", symbols: [market] });
  for (const market of longPositions) desired.set("trades:" + market, { name: "trades", symbols: [market] });
  sendChannels("unsubscribe", [...pendingSubscriptions].filter(([key]) => !desired.has(key)).map(([, channel]) => channel));
  sendChannels("subscribe", [...desired].filter(([key]) => !pendingSubscriptions.has(key)).map(([, channel]) => channel));
  pendingSubscriptions = desired;
}

function setConnection(text, live = false) {
  if ($("connText").textContent !== text) $("connText").textContent = text;
  $("dot").classList.toggle("live", live);
  showPriceSource();
}

function fresh(timestamp) {
  const age = exchangeMs() - timestamp / 1000;
  return age >= -5000 && age < MARKET_STALE_MS;
}

function markMarketTime(timestamp) {
  if (!fresh(timestamp)) return false;
  lastMarketMessage = Date.now();
  return true;
}

function onMessage(message) {
  publishMessage(message);
  if (message.type === "heartbeat" && Number.isFinite(message.ts_publish)) {
    skewMs = Date.now() - message.ts_publish / 1000;
    return;
  }
  if (message.sy !== view.symbol) return;
  let active = false;
  if (message.type === "trades") {
    const price = number(message.p), time = number(message.t);
    if (Number.isFinite(price) && time > quote.tradeTime && fresh(time)) {
      quote.tradeTime = time;
      active = markMarketTime(time);
      showPrice(price, time, "trade");
    }
  } else if (message.type === "ticker") {
    const entry = message.d?.find((item) => item.s === view.symbol);
    if (entry) active = applyTicker(number(entry.ohlc?.[0]), number(entry.ohlc?.[3]), number(message.ts), false);
  } else if (message.type === "candlestick_" + view.frame.source) {
    active = acceptCandle(message);
  } else if (message.type === "funding_rate" && fresh(number(message.ts))) {
    updateFunding(message.fr, number(message.ts));
  }
  if (active) setConnection("Live", true);
}

function connect() {
  setConnection("Connecting…");
  lastMessage = Date.now();
  const stream = new WebSocket(SOCKET);
  socket = stream;
  let openedAt = 0;
  stream.onopen = () => {
    openedAt = Date.now();
    pendingSubscriptions.clear();
    publishConnection(true);
    lastMarketMessage = 0;
    setConnection("Waiting for live data…");
    stream.send(JSON.stringify({ type: "enable_heartbeat" }));
    reconcileSubscriptions();
    if (hasConnected) loadHistory(view);
    hasConnected = true;
  };
  stream.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (stream !== socket || !message?.type) return;
    lastMessage = Date.now();
    if (openedAt && Date.now() - openedAt >= FEED_TIMEOUT_MS) retry = MIN_RECONNECT_MS;
    onMessage(message);
  };
  stream.onclose = () => {
    if (stream !== socket) return;
    publishConnection(false);
    lastMarketMessage = 0;
    if (previewBrick) { refreshProvisional(); showLatestLegend(); }
    setConnection(`Reconnecting in ${Math.ceil(retry / 1000)}s…`);
    setTimeout(connect, retry);
    retry = Math.min(30_000, retry * 2);
  };
  stream.onerror = () => stream.close();
}

for (const [label, frame] of Object.entries(FRAMES)) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.dataset.frame = label;
  button.setAttribute("aria-pressed", "false");
  if (frame.aggregate) button.title = "Aggregated from " + frame.source + " Delta candles";
  $("tf").append(button);
}
$("tf").addEventListener("click", (event) => {
  const label = event.target.closest("[data-frame]")?.dataset.frame;
  if (label) selectView(view.symbol, label);
});

function clearTradeOverlay() {
  if (!tradeOverlay) return;
  tradeOverlay.request.abort();
  for (const line of tradeOverlay.lines ?? []) chart.removeSeries(line);
  for (const line of tradeOverlay.levels ?? []) series.removePriceLine(line);
  series.setMarkers([]);
  tradeOverlay = null;
  $("algoTradeChart").hidden = true;
}

function drawTradeOverlay() {
  const { trade, lines } = tradeOverlay;
  const rows = emaOverlay(displayed);
  for (const [index, key] of ["fast", "slow", "trend"].entries()) {
    lines[index].setData(rows.map((row) => ({ time: row.time + IST, value: row[key] })));
  }
  const times = new Set(displayed.map((bar) => bar.time));
  const marks = [
    [trade.entryTime, "Entry · " + (trade.direction === 1 ? "Long" : "Short"), "#3584df", "belowBar", "arrowUp"],
    [trade.exitTime, "Exit", "#cf6b37", "aboveBar", "arrowDown"],
  ].map(([value, text, color, position, shape]) => ({ time: bucket(value, view.frame), text, color, position, shape }))
    .filter((mark) => times.has(mark.time)).map((mark) => ({ ...mark, time: mark.time + IST }));
  series.setMarkers(marks.sort((a, b) => a.time - b.time));
}

async function showTradeOnChart(trade) {
  if (chartType !== "candlestick") {
    $("chartType").value = "candlestick";
    changeChartType("candlestick");
  }
  selectView(trade.symbol, "3m", true);
  const ctx = view;
  const request = new AbortController();
  tradeOverlay = { trade, ctx, request };
  $("algoTradeChart").hidden = false;
  const title = `${trade.direction === 1 ? "Long" : "Short"} ${trade.symbol} · Net ₹${trade.net.toFixed(2)} · Entry ${stamp(trade.entryTime)} · Exit ${stamp(trade.exitTime)}`;
  $("algoTradeDetails").textContent = title + " · Loading historical 3m candles…";
  const first = bucket(trade.entryTime, ctx.frame) - 120 * 180;
  const last = Math.min(exchangeNow(), bucket(trade.exitTime, ctx.frame) + 40 * 180);
  const long = last - first > 7 * 86400;
  const windows = long ? [[first, first + 160 * 180], [bucket(trade.exitTime, ctx.frame) - 120 * 180, last]] : [[first, last]];
  try {
    for (const [from, to] of windows) {
      const rows = await getCandles(trade.symbol, ctx.frame, from, to, request.signal);
      request.signal.throwIfAborted();
      ctx.book.merge(rows, from, to, ctx.book.revision, exchangeNow());
    }
    const colors = ["#38a6db", "#d68425", "#9a72db"];
    tradeOverlay.lines = colors.map((color) => chart.addLineSeries({ color, lineWidth: 2, lastValueVisible: false, priceLineVisible: false }));
    tradeOverlay.levels = [["Stop", trade.stop, "#d34a5a"], ["Target", trade.target, "#138d75"]]
      .map(([title, price, color]) => series.createPriceLine({ title, price, color, lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true }));
    paintSnapshot(ctx);
    if (displayed.length) scale.fitContent();
    $("algoTradeDetails").textContent = title + " · EMA7 blue · EMA12 amber · EMA30 purple" +
      (long ? " · Showing the entry and exit windows" : "") + (!displayed.length ? " · Delta returned no candles" : "");
  } catch (error) {
    if (!request.signal.aborted) $("algoTradeDetails").textContent = title + " · History unavailable: " + error.message;
  }
}

wire.addEventListener("subscriptions", reconcileSubscriptions);
wire.addEventListener("trade", ({ detail }) => showTradeOnChart(detail));
$("closeAlgoOverlay").addEventListener("click", () => selectView(view.symbol, view.label));

function changeChartType(type) {
  if (view?.historical) {
    if (type === "candlestick") return;
    selectView(view.symbol, view.label);
  }
  const wasEvent = eventMode();
  const range = userMoved && scale.getVisibleLogicalRange();
  if (!wasEvent && EVENT_TYPES.includes(type)) rawRange = range;
  chartType = type;
  saveSetting("chartType", type);
  userMoved = false;
  resetChartSeries();
  const previous = eventMode() ? null : wasEvent ? rawRange : range;
  if (previous) {
    userMoved = true;
    scale.setVisibleLogicalRange(previous);
  } else fitRecent();
  updateHistoryStatus(view);
  scheduleConfirmation();
}

$("chartType").value = chartType;
$("chartType").addEventListener("change", (event) => changeChartType(event.target.value));
initChartSettings({
  frames: Object.keys(FRAMES),
  current: () => ({ type: chartType, settings: eventSettings[chartType], frame: view.label,
    tick: number(marketTick()) }),
  apply(settings, frame) {
    eventSettings[chartType] = settings;
    saveSetting(chartType, JSON.stringify(settings));
    if (frame === view.label) changeChartType(chartType);
    else selectView(view.symbol, frame);
  },
});
selectView(initialSymbol, Object.hasOwn(FRAMES, savedFrame) ? savedFrame : "5m");
picker.refreshProducts();
connect();
setInterval(() => {
  if (!document.hidden) {
    loadHistory(view);
    refreshTicker(view.symbol);
  }
}, RESYNC_MS);
setInterval(() => {
  if (socket?.readyState <= WebSocket.OPEN && Date.now() - lastMessage > FEED_TIMEOUT_MS) socket.close();
  if (socket?.readyState === WebSocket.OPEN && lastMarketMessage && Date.now() - lastMarketMessage >= MARKET_STALE_MS) {
    setConnection("Waiting for fresh market data…");
  }
  if (previewBrick) { refreshProvisional(); showLatestLegend(); }
}, 5000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (view.book.checkedThrough === null || exchangeMs() - view.book.checkedThrough * 1000 > CACHE_TTL_MS) loadHistory(view);
  refreshTicker(view.symbol);
  picker.refreshProducts();
  scheduleConfirmation();
});
