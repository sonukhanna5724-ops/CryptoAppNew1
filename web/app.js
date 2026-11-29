// CryptoApp live chart: TradingView Lightweight Charts + Delta Exchange public REST/WebSocket (no login).
// History comes from REST /v2/history/candles. The forming candle streams over WebSocket `candlestick_<res>`,
// and the price panel over `all_trades` and `v2/ticker`. When a new candle opens, the oldest drops off,
// so the window length stays fixed.
(() => {
  const REST = "https://api.india.delta.exchange";
  const WSS = "wss://socket.india.delta.exchange";
  const SYMBOL = new URLSearchParams(location.search).get("symbol") || "BTCUSD";
  const IST = 5.5 * 3600;                                   // chart shows IST: shift UTC seconds by +5:30
  const WINDOW = { "1m": 2, "5m": 6, "15m": 18, "1h": 72 }; // hours of history per timeframe
  const SEC = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 };
  const RESYNC_MS = 60_000;

  const $ = (id) => document.getElementById(id);
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const fmt = (v, d = 1) => (v == null || isNaN(v)) ? "—" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  $("symName").textContent = SYMBOL;

  let res = localStorageGet("tf") || "5m";
  let bars = [], vols = [], skewMs = 0, lastPrice = null, ws, retry = 1000, pendingCandle = null, drawTimer = 0;

  // Chart setup
  const chart = LightweightCharts.createChart($("chart"), {
    autoSize: true,
    layout: { background: { type: "solid", color: "transparent" }, textColor: css("--muted"), fontFamily: "Inter, system-ui, sans-serif", fontSize: 11, attributionLogo: true },
    grid: { vertLines: { color: css("--grid") }, horzLines: { color: css("--grid") } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.24 } },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4, barSpacing: 9 },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    handleScroll: { vertTouchDrag: false },
  });
  const candles = chart.addCandlestickSeries({
    upColor: css("--up"), downColor: css("--dn"), borderVisible: false,
    wickUpColor: css("--up"), wickDownColor: css("--dn"),
    priceFormat: { type: "price", precision: 1, minMove: 0.5 },
  });
  const volume = chart.addHistogramSeries({ priceScaleId: "", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

  let quantSignals = [], drawnQuantId = null, quantLevels = [];

  function showQuantMarkers() {
    const visibleTimes = new Set(bars.map((bar) => bar.time));
    const markers = new Map();
    for (const signal of quantSignals) {
      if (signal.symbol !== SYMBOL || signal.mode !== "SHADOW") continue;
      const time = Math.floor(signal.predicted / SEC[res]) * SEC[res] + IST;
      if (!visibleTimes.has(time) || markers.has(time)) continue;
      markers.set(time, { time, position: signal.direction === "long" ? "belowBar" : "aboveBar",
        color: "#446285", shape: "circle", text: signal.outcome ? "Shadow · " + signal.outcome : "Shadow" });
    }
    candles.setMarkers([...markers.values()].sort((a, b) => a.time - b.time));
  }

  document.addEventListener("quant-chart-update", ({ detail }) => {
    if (!Array.isArray(detail?.signals)) return;
    quantSignals = detail.signals;
    showQuantMarkers();
    const selected = quantSignals.find((signal) => signal.id === detail.selected && signal.symbol === SYMBOL);
    if ((selected?.id ?? null) === drawnQuantId) return;
    quantLevels.forEach((line) => candles.removePriceLine(line));
    drawnQuantId = selected?.id ?? null;
    quantLevels = selected ? [
      ["Shadow entry", selected.entry, "#446285"], ["Shadow target", selected.target, css("--up")],
      ["Shadow stop", selected.stop, css("--dn")],
    ].filter(([, price]) => Number.isFinite(price)).map(([title, price, color]) => candles.createPriceLine({
      title, price, color, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true,
    })) : [];
  });

  function applyTheme() {
    const up = css("--up"), dn = css("--dn");
    chart.applyOptions({ layout: { textColor: css("--muted") }, grid: { vertLines: { color: css("--grid") }, horzLines: { color: css("--grid") } } });
    candles.applyOptions({ upColor: up, downColor: dn, wickUpColor: up, wickDownColor: dn });
    volume.setData(vols.map(withVolColor));
  }
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", applyTheme);

  // Keep the candles filling the chart width. Lightweight Charts keeps bar spacing on resize, which would
  // leave empty space when the window grows, so refit on every size change until the user pans or zooms
  // themselves. A double-click (or a timeframe switch) returns to the auto-fit view.
  let userMoved = false;
  const fit = () => chart.timeScale().fitContent();
  ["wheel", "pointerdown", "touchstart"].forEach((ev) => $("chart").addEventListener(ev, () => { userMoved = true; }, { passive: true }));
  $("chart").addEventListener("dblclick", () => { userMoved = false; fit(); });
  new ResizeObserver(() => { if (!userMoved) requestAnimationFrame(fit); }).observe($("chart"));

  const withVolColor = (v) => ({ time: v.time, value: v.value, color: (v.up ? css("--up") : css("--dn")) + "55" });
  const toBar = (k) => ({ time: k.time + IST, open: +k.open, high: +k.high, low: +k.low, close: +k.close });
  const toVol = (k) => ({ time: k.time + IST, value: +(k.volume || 0), up: +k.close >= +k.open });

  // History (REST)
  async function loadHistory(fit) {
    const end = Math.floor((Date.now() - skewMs) / 1000), start = end - WINDOW[res] * 3600;
    const params = new URLSearchParams({ symbol: SYMBOL, resolution: res, start, end });
    const r = await fetch(`${REST}/v2/history/candles?${params}`);
    const j = await r.json();
    if (!j.success) throw new Error(JSON.stringify(j.error));
    const rows = j.result.sort((a, b) => a.time - b.time);
    bars = rows.map(toBar); vols = rows.map(toVol);
    candles.setData(bars); volume.setData(vols.map(withVolColor));
    showQuantMarkers();
    if (fit) userMoved = false;
    if (!userMoved) chart.timeScale().fitContent();
    showLegend(bars[bars.length - 1], vols[vols.length - 1]);
    $("foot").textContent = `Last ${WINDOW[res]}h of ${res} candles (${bars.length}) · live over WebSocket · IST`;
  }

  // Forming candle (WebSocket)
  function onCandle(m) {
    const t = Math.round(m.candle_start_time / 1e6) + IST;
    const bar = { time: t, open: +m.open, high: +m.high, low: +m.low, close: +m.close };
    const vol = { time: t, value: +(m.volume || 0), up: bar.close >= bar.open };
    const last = bars[bars.length - 1];
    if (!last || t < last.time) return;                       // stale message
    if (t === last.time) {
      bars[bars.length - 1] = bar; vols[vols.length - 1] = vol;
      candles.update(bar); volume.update(withVolColor(vol));
    } else {                                                  // a new interval opened: append it, expire the oldest
      bars.push(bar); vols.push(vol);
      const keep = Math.round(WINDOW[res] * 3600 / SEC[res]);
      while (bars.length > keep) { bars.shift(); vols.shift(); }
      candles.setData(bars); volume.setData(vols.map(withVolColor));
      showQuantMarkers();
      if (!userMoved) chart.timeScale().fitContent();
    }
    if (!hovering) showLegend(bar, vol);
  }

  // Price and ticker (WebSocket)
  function onTrade(p) {
    const el = $("price");
    el.textContent = fmt(p);
    if (lastPrice !== null && p !== lastPrice) {
      el.classList.remove("flash-up", "flash-dn"); void el.offsetWidth;
      el.classList.add(p > lastPrice ? "flash-up" : "flash-dn");
    }
    lastPrice = p;
    document.title = `${fmt(p)} · ${SYMBOL}`;
  }
  function onTicker(m) {
    if (m.open && m.close) {
      const ch = m.close - m.open, pct = ch / m.open * 100, up = ch >= 0;
      $("chg").className = "chg mono " + (up ? "up" : "dn");
      $("chgAbs").textContent = (up ? "+" : "") + fmt(ch);
      $("chgPct").textContent = `(${up ? "+" : ""}${pct.toFixed(2)}%)`;
      if (lastPrice === null) onTrade(+m.close);
    }
  }

  function subscribe(type, channels) { ws && ws.readyState === 1 && ws.send(JSON.stringify({ type, payload: { channels } })); }
  function connect() {
    setConn(false, "Connecting…");
    ws = new WebSocket(WSS);
    ws.onopen = () => {
      retry = 1000; setConn(true, "Live");
      ws.send(JSON.stringify({ type: "enable_heartbeat" }));
      subscribe("subscribe", [
        { name: "all_trades", symbols: [SYMBOL] }, { name: "v2/ticker", symbols: [SYMBOL] },
        { name: "candlestick_" + res, symbols: [SYMBOL] },
      ]);
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.timestamp) skewMs = Date.now() - m.timestamp / 1000;
      if (m.symbol && m.symbol !== SYMBOL) return;
      if (m.type === "all_trades") onTrade(+m.price);
      else if (m.type === "v2/ticker") onTicker(m);
      else if (m.type === "candlestick_" + res) {
        pendingCandle = m;                                     // coalesce bursts; a timer keeps working in background tabs
        if (!drawTimer) drawTimer = setTimeout(() => { drawTimer = 0; if (pendingCandle) { onCandle(pendingCandle); pendingCandle = null; } }, 100);
      }
    };
    ws.onclose = () => { setConn(false, `Reconnecting in ${Math.round(retry / 1000)}s…`); setTimeout(connect, retry); retry = Math.min(retry * 2, 30000); };
    ws.onerror = () => ws.close();
  }
  function setConn(live, text) { $("dot").classList.toggle("live", live); $("connText").textContent = text; }

  // Legend (crosshair)
  let hovering = false;
  function showLegend(b, v) {
    if (!b) return;
    const up = b.close >= b.open, cls = up ? "up" : "dn";
    const d = new Date((b.time) * 1000);
    $("lgTime").textContent = d.toISOString().slice(5, 16).replace("T", " ").replace("-", "/");
    for (const [id, val] of [["lgO", b.open], ["lgH", b.high], ["lgL", b.low], ["lgC", b.close]]) { $(id).textContent = fmt(val); $(id).className = cls; }
    $("lgV").textContent = v ? Intl.NumberFormat("en-US", { notation: "compact" }).format(v.value) : "—";
  }
  chart.subscribeCrosshairMove((p) => {
    const b = p.time && p.seriesData.get(candles);
    hovering = !!b;
    if (b) showLegend(b, vols.find((v) => v.time === p.time));
    else showLegend(bars[bars.length - 1], vols[vols.length - 1]);
  });

  // Timeframe switch
  function markTf() { document.querySelectorAll("#tf button").forEach((b) => b.classList.toggle("on", b.dataset.res === res)); }
  $("tf").addEventListener("click", async (e) => {
    const nr = e.target.dataset && e.target.dataset.res;
    if (!nr || nr === res) return;
    subscribe("unsubscribe", [{ name: "candlestick_" + res, symbols: [SYMBOL] }]);
    res = nr; localStorageSet("tf", res); markTf();
    await loadHistory(true).catch(showError);
    subscribe("subscribe", [{ name: "candlestick_" + res, symbols: [SYMBOL] }]);
  });

  function showError(err) { $("foot").textContent = "Could not load candles: " + err.message + ". Retrying…"; }
  function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch { } }

  if (!SEC[res]) res = "5m";
  markTf();
  loadHistory(true).catch(showError).finally(connect);
  setInterval(() => loadHistory(false).catch(showError), RESYNC_MS); // periodic resync guards against missed messages
  document.addEventListener("visibilitychange", () => { if (!document.hidden) loadHistory(false).catch(showError); });
})();
