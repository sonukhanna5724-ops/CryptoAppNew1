(() => {
  const $ = (id) => document.getElementById(id);
  const url = new URL(location.href);
  const chartSymbol = url.searchParams.get("symbol") || "BTCUSD";
  const money = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const ist = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium",
  });
  const stamp = (value) => value == null ? "—" : ist.format(value * 1000) + " IST";
  const pct = (value) => value == null ? "—" : (100 * value).toFixed(2) + "%";
  function probabilityLabels(signal) {
    const exact = [signal.p_target, signal.p_stop, signal.p_neither].map((value) => value * 10_000);
    const basisPoints = exact.map(Math.floor);
    const order = [0, 1, 2].sort((a, b) => (exact[b] - basisPoints[b]) - (exact[a] - basisPoints[a]));
    const residual = 10_000 - basisPoints.reduce((sum, value) => sum + value, 0);
    for (const index of order.slice(0, residual)) basisPoints[index]++;
    return basisPoints.map((value) => (value / 100).toFixed(2) + "%");
  }
  const num = (value) => value == null ? "—" : money.format(value);
  const age = (seconds) => seconds == null ? "—" : Math.max(0, Math.floor(seconds / 60)) + " min";
  const el = (tag, text) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    return node;
  };

  let signals = [], searchTimer, signalsRequest, marketsRequest, refreshing = false;
  let selected = url.searchParams.get("quant_signal");

  async function api(path, signal) {
    const res = await fetch("/api/quant/v1/" + path, { cache: "no-store", signal });
    if (!res.ok) throw new Error("Quant backend unavailable");
    return res.json();
  }

  function metrics(container, pairs) {
    container.replaceChildren(...pairs.map(([label, value]) => {
      const box = el("div");
      box.append(el("dt", label), el("dd", value));
      return box;
    }));
  }

  function chartEvent() {
    document.dispatchEvent(new CustomEvent("quant-chart-update", {
      detail: { signals, selected },
    }));
  }

  function setSelection(signal) {
    selected = signal.id;
    if (signal.symbol !== chartSymbol) {
      url.searchParams.set("symbol", signal.symbol);
      url.searchParams.set("quant_signal", signal.id);
      url.hash = "chart";
      location.assign(url);
      return;
    }
    const drivers = signal.explanation.map((item) => item.feature).join(", ");
    $("quantSelection").textContent = "Shadow " + signal.direction + " · " + signal.horizon +
      "m · Expires " + stamp(signal.expires) + " · Outcome " + (signal.outcome || "pending") +
      (drivers ? " · Model drivers: " + drivers : "");
    $("quantChartNote").textContent = "Shadow forecast · Expires " + stamp(signal.expires) +
      " · Outcome " + (signal.outcome || "pending");
    $("quantClear").hidden = false;
    chartEvent();
    $("chart").scrollIntoView({ block: "center" });
  }

  function drawSignals() {
    const horizon = Number($("quantHorizon").value), direction = $("quantDirection").value;
    const minimum = Number($("quantMinimum").value) / 100, sort = $("quantSort").value;
    const matches = signals.filter((signal) =>
      (!horizon || signal.horizon === horizon) && (!direction || signal.direction === direction) &&
      signal.p_target >= minimum,
    ).sort((a, b) => b[sort] - a[sort]);
    const rows = matches.slice(0, 80).map((signal) => {
      const row = el("tr");
      const button = el("button", signal.symbol);
      button.type = "button";
      button.addEventListener("click", () => setSelection(signal));
      const jump = el("td");
      jump.append(button);
      row.append(jump);
      for (const value of [signal.signal, signal.direction, signal.horizon + "m",
        ...probabilityLabels(signal), pct(signal.ev),
        num(signal.risk_reward), signal.regime + " · " + pct(signal.regime_strength) + " rule strength",
        num(signal.entry), num(signal.target), num(signal.stop),
        age(Date.now() / 1000 - signal.recorded), signal.outcome || "Pending"]) {
        row.append(el("td", value));
      }
      return row;
    });
    $("quantRows").replaceChildren(...rows);
    $("quantScannerStatus").textContent = rows.length ? "Shadow evaluation · " + rows.length + " displayed" :
      "No shadow predictions match this market and filter.";
  }

  async function refreshSignals() {
    signalsRequest?.abort();
    const request = new AbortController();
    signalsRequest = request;
    const symbol = $("quantSymbol").value;
    try {
      const result = await api("signals?symbol=" + encodeURIComponent(symbol), request.signal);
      if (signalsRequest !== request) return;
      signals = result.signals;
      drawSignals();
      const signal = signals.find((row) => row.id === selected);
      if (signal && signal.symbol === chartSymbol) {
        $("quantChartNote").textContent = "Shadow forecast · Expires " + stamp(signal.expires) +
          " · Outcome " + (signal.outcome || "pending");
        $("quantClear").hidden = false;
      }
      chartEvent();
    } catch (error) {
      if (error.name !== "AbortError") $("quantScannerStatus").textContent = "The Quant AI API is unavailable.";
    }
  }

  async function refreshMarkets() {
    marketsRequest?.abort();
    const request = new AbortController();
    marketsRequest = request;
    try {
      const result = await api("markets?q=" + encodeURIComponent($("quantSearch").value), request.signal);
      if (marketsRequest !== request) return;
      const pick = $("quantSymbol");
      const current = pick.value;
      const options = new Map([[current, new Option(current + (current === "BTCUSD" ? " · research" : " · catalog only"), current)]]);
      for (const market of result.markets) {
        options.set(market.symbol, new Option(market.symbol + " · " + market.coverage, market.symbol));
      }
      pick.replaceChildren(...options.values());
      pick.value = current;
    } catch (error) {
      if (error.name !== "AbortError") return; // existing selection stays available
    }
  }

  function graph(label, points) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 400 145");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
    const line = document.createElementNS(ns, "polyline");
    line.setAttribute("points", points.map(([x, y]) => `${12 + x * 376},${133 - y * 121}`).join(" "));
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "#2762a3");
    line.setAttribute("stroke-width", "2.5");
    svg.append(line);
    return svg;
  }

  function showModels(payload) {
    $("quantPolicy").textContent = "Champion: " + (payload.champion || "none") + " · " + payload.promotion;
    $("quantModels").replaceChildren(...payload.models.map((model) => {
      const details = el("details");
      const score = model.holdout.prediction, baseline = model.holdout.frequency_baseline;
      details.append(el("summary", model.direction + " · " + model.horizon + "m · " + model.state + " · " + model.id));
      details.append(el("p", "Holdout " + model.holdout.observations + " · Brier " + score.brier.toFixed(3) +
        " (frequency benchmark " + baseline.brier.toFixed(3) + ") · Log loss " + score.log_loss.toFixed(3) +
        " · Selected simulated trades " + model.holdout.backtest.trades));
      const checks = el("ul");
      for (const [label, passed] of Object.entries(model.offline_gates)) {
        checks.append(el("li", label.replaceAll("_", " ") + " · " + (passed ? "passed" : "failed")));
      }
      details.append(checks);
      if (score.target_calibration.length > 1) {
        details.append(graph("Target calibration, forecast probability versus observed frequency",
          score.target_calibration.map((bin) => [bin.forecast, bin.observed])));
      }
      return details;
    }));
    if (!payload.models.length) $("quantModels").append(el("p", "No trained challengers yet."));
    $("quantForward").replaceChildren(el("p", payload.forward_results.length ?
      payload.forward_results.map((group) => group.horizon + "m " + group.regime + " · " + group.observed +
        " resolved · Brier " + group.brier.toFixed(3)).join(" | ") : "No resolved forward predictions yet."));
    $("quantTraining").textContent = payload.trainings.length ?
      "Latest training: " + payload.trainings[0].status + " · " + stamp(payload.trainings[0].finished) : "";
  }

  function showPaper(payload) {
    metrics($("quantPaper"), [["Virtual cash", "$" + num(payload.cash)], ["Closed trades", payload.closed_trades],
      ["Net P&L", "$" + num(payload.net_pnl)], ["Trading costs", "$" + num(payload.costs)],
      ["Max drawdown", pct(payload.max_drawdown)], ["Profit factor", num(payload.profit_factor)],
      ["Win rate", pct(payload.win_rate)]]);
    const values = [payload.starting_capital, ...payload.curve.map((point) => point.equity)];
    const min = Math.min(...values), range = Math.max(...values) - min || 1;
    $("quantEquity").replaceChildren(payload.curve.length ? graph("Realized paper equity",
      values.map((value, index) => [index / (values.length - 1), (value - min) / range])) :
      el("p", "The equity curve will appear after the first closed paper position."));
    $("quantPositions").replaceChildren(...payload.positions.map((row) =>
      el("p", row.symbol + " · " + row.direction + " · " + row.status + " · " + stamp(row.opened) +
        (row.pnl == null ? (row.unrealized == null ? "" : " · Unrealized gross $" + num(row.unrealized)) :
          " · Net $" + num(row.pnl)))));
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const [health, models, paper] = await Promise.all([api("health"), api("models"), api("paper")]);
      $("quantStatus").textContent = health.status + " · Research only";
      showModels(models);
      showPaper(paper);
      await refreshSignals();
      metrics($("quantMetrics"), [["Data feed", health.websocket], ["Closed candles", num(health.final_candles)],
        ["Data quality", health.data_status + " · " + health.missing_last_60_minutes + " missing in 60m"],
        ["Last close", stamp(health.last_closed)], ["Data age", age(health.data_age_seconds)],
        ["Monitored", health.monitoring.join(", ")], ["Catalog", num(health.catalog_count)],
        ["Regime", health.data_status === "current" ? (health.health.regime?.status || "—") : "Awaiting current data"],
        ["Latest forecast", stamp(signals[0]?.recorded)],
        ["Active model", models.champion || "—"]]);
    } catch {
      $("quantStatus").textContent = "Quant backend unavailable. Start the Python service to view research data.";
    } finally {
      refreshing = false;
    }
  }

  $("quantSymbol").append(new Option(chartSymbol + " · catalog only", chartSymbol));
  if (chartSymbol === "BTCUSD") $("quantSymbol").remove(1);
  $("quantSymbol").value = chartSymbol;
  $("quantSearch").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshMarkets, 250);
  });
  $("quantSymbol").addEventListener("change", refreshSignals);
  for (const name of ["quantHorizon", "quantDirection", "quantMinimum", "quantSort"]) {
    $(name).addEventListener("input", drawSignals);
  }
  $("quantClear").addEventListener("click", () => {
    selected = null;
    url.searchParams.delete("quant_signal");
    history.replaceState(null, "", url);
    $("quantClear").hidden = true;
    $("quantSelection").textContent = "";
    $("quantChartNote").textContent = "";
    chartEvent();
  });
  refresh();
  refreshMarkets();
  setInterval(() => { if (!document.hidden) refresh(); }, 30_000);
})();
