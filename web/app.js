// CryptoAppNew1 live chart: TradingView Lightweight Charts + Delta Exchange India public market data.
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
  const HEARTBEAT_TIMEOUT_MS = 35_000;
  const REQUEST_TIMEOUT_MS = 10_000;

  const $ = (id) => document.getElementById(id);
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const fmt = (v, d = 1) => (v == null || isNaN(v)) ? "—" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  $("symName").textContent = SYMBOL;

  let res = localStorageGet("tf") || "5m";
  let bars = [], vols = [], skewMs = 0, lastPrice = null, lastTradeTime = 0, lastTickerTime = 0;
  let ws, socketLive = false, lastMessageAt = 0, retry = 1000, drawTimer = 0;
  let historyRequest, historyReady = false, candleRevision = 0;
  const liveCandles = new Map(), pendingCandles = new Map();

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
  const number = (value) => value == null || value === "" ? NaN : Number(value);
  function readCandle(k, seconds) {
    const time = seconds + IST;
    const [open, high, low, close] = [k.open, k.high, k.low, k.close].map(number);
    if (!Number.isInteger(seconds) || seconds <= 0 || ![open, high, low, close].every(Number.isFinite)) return null;
    const value = number(k.volume);
    return { bar: { time, open, high, low, close },
             vol: { time, value: Number.isFinite(value) ? value : 0, up: close >= open } };
  }

  function pruneWindow() {
    const earliest = bars[bars.length - 1].time - (WINDOW[res] * 3600 - SEC[res]);
    while (bars.length && bars[0].time < earliest) { bars.shift(); vols.shift(); }
    for (const time of liveCandles.keys()) {
      if (time < earliest) liveCandles.delete(time);
    }
  }

  function renderHistory() {
    candles.setData(bars);
    volume.setData(vols.map(withVolColor));
    if (!userMoved) fit();
  }

  function updateFooter() {
    if (historyReady) {
      $("foot").textContent = `Last ${WINDOW[res]}h of ${res} candles (${bars.length}) · IST`;
    }
  }

  async function getPublic(path, signal) {
    const r = await fetch(REST + path, { signal, cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (!data.success) throw new Error(data.error?.code || data.error || "Delta Exchange API error");
    return data.result;
  }

  // History (REST)
  async function loadHistory() {
    historyRequest?.abort();
    const request = new AbortController();
    historyRequest = request;
    const revision = candleRevision;
    const end = Math.floor((Date.now() - skewMs) / 1000), start = end - WINDOW[res] * 3600;
    const params = new URLSearchParams({ symbol: SYMBOL, resolution: res, start, end });
    const timeout = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
    try {
      const rows = await getPublic("/v2/history/candles?" + params, request.signal);
      if (request !== historyRequest) return;
      const history = new Map();
      for (const row of rows) {
        const candle = readCandle(row, number(row.time));
        if (candle) history.set(candle.bar.time, candle);
      }
      if (!history.size) throw new Error(`No ${res} candles returned for ${SYMBOL}`);
      const lastHistoryTime = Math.max(...history.keys());
      // Keep candles received while the snapshot was in flight and any interval it doesn't cover yet.
      for (const [time, candle] of liveCandles) {
        if (candle.revision > revision || time > lastHistoryTime) history.set(time, candle);
      }
      const times = [...history.keys()].sort((a, b) => a - b);
      bars = times.map((time) => history.get(time).bar);
      vols = times.map((time) => history.get(time).vol);
      pruneWindow();
      renderHistory();
      if (!hovering) showLegend(bars[bars.length - 1], vols[vols.length - 1]);
      historyReady = true;
      updateFooter();
    } catch (err) {
      if (request === historyRequest) {
        historyReady = false;
        $("foot").textContent = `Could not load candles: ${request.signal.aborted ? "request timed out" : err.message}. Retrying…`;
      }
    } finally {
      clearTimeout(timeout);
      if (request === historyRequest) historyRequest = null;
    }
  }

  // Forming candle (WebSocket)
  function updateCandle({ bar, vol }) {
    const lastTime = bars[bars.length - 1]?.time;
    if (bar.time < lastTime) return;
    if (bar.time === lastTime) {
      bars[bars.length - 1] = bar; vols[vols.length - 1] = vol;
      candles.update(bar); volume.update(withVolColor(vol));
    } else {
      bars.push(bar); vols.push(vol);
      pruneWindow();
      renderHistory();
      updateFooter();
    }
    if (!hovering) showLegend(bar, vol);
  }

  function onCandle(m) {
    const candle = readCandle(m, Math.floor(number(m.candle_start_time) / 1e6));
    if (!candle) return;
    const time = candle.bar.time, updated = Number(m.last_updated || m.timestamp) || 0;
    if (time < bars[bars.length - 1]?.time || updated < (liveCandles.get(time)?.updated ?? 0)) return;
    liveCandles.set(time, { ...candle, updated, revision: ++candleRevision });
    pendingCandles.set(time, candle);
    if (drawTimer) return;
    drawTimer = setTimeout(() => {
      drawTimer = 0;
      // Coalesce updates to the same interval without dropping its final update on a rollover.
      for (const time of [...pendingCandles.keys()].sort((a, b) => a - b)) updateCandle(pendingCandles.get(time));
      pendingCandles.clear();
    }, 100);
  }

  // Price and ticker (WebSocket)
  function showPrice(p) {
    const el = $("price");
    el.textContent = fmt(p);
    if (lastPrice !== null && p !== lastPrice) {
      el.classList.remove("flash-up", "flash-dn"); void el.offsetWidth;
      el.classList.add(p > lastPrice ? "flash-up" : "flash-dn");
    }
    lastPrice = p;
    document.title = `${fmt(p)} · ${SYMBOL}`;
  }
  function onTrade(m) {
    const price = number(m?.price), time = Number(m?.timestamp) || 0;
    if (!Number.isFinite(price) || time < lastTradeTime) return;
    lastTradeTime = time;
    showPrice(price);
  }
  function onTicker(m, priceFallback = false) {
    if (!m || m.symbol !== SYMBOL) return;
    const time = Number(m.timestamp) || 0;
    if (time < lastTickerTime) return;
    lastTickerTime = time;
    const open = number(m.open), close = number(m.close), funding = number(m.funding_rate);
    if (Number.isFinite(open) && open !== 0 && Number.isFinite(close)) {
      const ch = close - open, pct = ch / open * 100, up = ch >= 0;
      $("chg").className = "chg mono " + (up ? "up" : "dn");
      $("chgAbs").textContent = (up ? "+" : "") + fmt(ch);
      $("chgPct").textContent = `(${up ? "+" : ""}${pct.toFixed(2)}%)`;
    }
    if ((lastPrice === null || priceFallback) && Number.isFinite(close)) showPrice(close);
    $("funding").hidden = !!m.contract_type && m.contract_type !== "perpetual_futures" && !Number.isFinite(funding);
    $("fundingRate").textContent = Number.isFinite(funding) ? funding.toFixed(4) + "%" : "—";
  }

  async function loadTicker() {
    try {
      const data = await getPublic("/v2/tickers/" + encodeURIComponent(SYMBOL), AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      onTicker(data, !socketLive);
    } catch {
      // The stream and the next REST resync can still supply the ticker.
    }
  }

  function resync() {
    loadHistory();
    loadTicker();
  }

  function subscribe(type, names) {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, payload: { channels: names.map((name) => ({ name, symbols: [SYMBOL] })) } }));
    }
  }
  function connect() {
    setConn(false, "Connecting…");
    lastMessageAt = Date.now();
    const socket = new WebSocket(WSS);
    ws = socket;
    socket.onopen = () => {
      setConn(false, "Waiting for live data…");
      socket.send(JSON.stringify({ type: "enable_heartbeat" }));
      subscribe("subscribe", ["all_trades", "v2/ticker", "candlestick_" + res]);
    };
    socket.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (!m?.type) return;
      lastMessageAt = Date.now();
      if (m.type === "heartbeat" && Number.isFinite(m.ts_publish)) skewMs = lastMessageAt - m.ts_publish / 1000;
      if (m.symbol !== SYMBOL) return;
      if (m.type === "all_trades") onTrade(m);
      else if (m.type === "all_trades_snapshot") onTrade(m.trades?.[0]);
      else if (m.type === "v2/ticker") onTicker(m);
      else if (m.type === "candlestick_" + res) onCandle(m);
      else return;
      if (!socketLive) {
        if (retry !== 1000) resync();
        retry = 1000;
        setConn(true, "Live");
      }
    };
    socket.onclose = () => {
      setConn(false, `Reconnecting in ${Math.round(retry / 1000)}s…`);
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30000);
    };
    socket.onerror = () => socket.close();
  }
  function setConn(live, text) {
    socketLive = live;
    $("dot").classList.toggle("live", live);
    $("connText").textContent = text;
  }

  // Legend (crosshair)
  let hovering = false;
  function showLegend(b, v) {
    const cls = b ? (b.close >= b.open ? "up" : "dn") : "";
    $("lgTime").textContent = b ? new Date(b.time * 1000).toISOString().slice(5, 16).replace("T", " ").replace("-", "/") : "";
    for (const [id, val] of [["lgO", b?.open], ["lgH", b?.high], ["lgL", b?.low], ["lgC", b?.close]]) {
      $(id).textContent = fmt(val);
      $(id).className = cls;
    }
    $("lgV").textContent = v ? Intl.NumberFormat("en-US", { notation: "compact" }).format(v.value) : "—";
  }
  chart.subscribeCrosshairMove((p) => {
    const b = p.time && p.seriesData.get(candles);
    hovering = !!b;
    if (b) showLegend(b, vols.find((v) => v.time === p.time));
    else showLegend(bars[bars.length - 1], vols[vols.length - 1]);
  });

  // Timeframe switch
  function markTf() {
    document.querySelectorAll("#tf button").forEach((button) => {
      const active = button.dataset.res === res;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }
  $("tf").addEventListener("click", (e) => {
    const nr = e.target.dataset?.res;
    if (!Object.hasOwn(SEC, nr) || nr === res) return;
    subscribe("unsubscribe", ["candlestick_" + res]);
    res = nr; localStorageSet("tf", res); markTf();
    clearTimeout(drawTimer);
    drawTimer = 0;
    pendingCandles.clear();
    liveCandles.clear();
    bars = []; vols = []; userMoved = false; hovering = false; historyReady = false;
    candles.setData([]); volume.setData([]); showLegend();
    $("foot").textContent = `Loading ${res} candles…`;
    subscribe("subscribe", ["candlestick_" + res]);
    loadHistory();
  });

  function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch { } }

  if (!Object.hasOwn(SEC, res)) res = "5m";
  markTf();
  resync();
  connect();
  setInterval(resync, RESYNC_MS); // periodic resync guards against missed messages
  setInterval(() => {
    if (Date.now() - lastMessageAt > HEARTBEAT_TIMEOUT_MS && ws?.readyState <= WebSocket.OPEN) ws.close();
  }, 5_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) resync(); });
})();
