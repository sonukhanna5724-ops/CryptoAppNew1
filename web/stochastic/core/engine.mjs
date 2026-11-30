import { HORIZONS, VERSION, WINDOW, features, marketFeatures } from "./features.mjs";
import { Delta, PublicFeed, compatible, depth, derivative, relativeThreshold, screen, ticker, trade } from "./exchange.mjs";
import { resolveDecision } from "./forecast.mjs";
import { offlineGates, POLICY, independent, scores } from "./learning.mjs";
import { runJob } from "./jobs.mjs";

export const utc = () => Math.floor(Date.now() / 1000);
const floor = (x) => Math.floor(x / 60) * 60;
const DAY = 86400;

export function presentation(row, now) {
  if (!row) return null;
  const expired = (row.data.signalExpires ?? row.expires) <= now;
  const { research, f, ...visible } = row.data;
  return { ...visible, horizon: row.horizon, created: row.created, starts: row.starts, expires: row.expires,
    mode: expired ? "Expired" : row.data.champion ? "Validated model" : "Research",
    decision: expired ? "NO TRADE" : row.data.decision, expired,
    reason: expired ? "Signal expired" : row.data.reason, rank: expired ? null : row.data.rank,
    simulation: research && Object.fromEntries(Object.entries(research).map(([side, values]) => {
      const { paths, distribution, ...compact } = values;
      return [side, compact];
    })) };
}

export function forwardRows(store, model, role) {
  return store.evidence(model, role).flatMap((row) => {
    const field = role === "candidate" ? "challenger" : "champion";
    const forecast = row.data[field], resolved = row.resolved;
    if (!forecast || resolved.status !== "resolved") return [];
    const side = forecast.best.side;
    const competing = row.data.champion?.best;
    const observed = resolved.perSide[side];
    // Trading score uses only predeclared positive-EV opportunities.
    const floorEV = row.data.minimumEV ?? 0;
    const net = forecast.best.ev > floorEV ? observed.net : null;
    const competitorNet = !competing || competing.ev <= floorEV ? 0 : resolved.perSide[competing.side].net;
    return [{ t: row.starts, end: row.expires, p: forecast.direction, actual: resolved.direction,
      reference: model.artifact.models.direction.baseline, net, competitorNet,
      barriers: Object.fromEntries(["long", "short"].flatMap((side) => {
        const hit = resolved.perSide[side];
        return hit.executable ? [[side, { p: forecast.sides.find((item) => item.side === side).p,
          actual: hit.result, reference: model.artifact.models[side].baseline }]] : [];
      })) }];
  });
}

export class Engine {
  controller = null;
  timer = null;
  task = null;
  quoteQueue = new Map();
  status = { state: "Idle", feed: "Stopped", scanned: 0 };
  catalogsAt = 0;

  constructor(settings, store, { delta = new Delta(), clock = utc, compute = runJob, feed = null } = {}) {
    Object.assign(this, { settings, store, delta, clock, compute });
    this.feed = feed ?? new PublicFeed({
      onTrade: (trade) => {
        if (this.quoteQueue.size < 8000) this.quoteQueue.set(`${trade.symbol}:${trade.key}`, trade);
      },
      onState: (feed) => { this.status.feed = feed; },
    });
  }

  start() {
    if (this.controller || !this.settings.enabled) return;
    this.controller = new AbortController();
    if (this.settings.webSocket) this.feed.start();
    this.schedule(0);
  }

  schedule(seconds) {
    if (!this.controller || this.controller.signal.aborted || this.store.failed) return;
    this.timer = setTimeout(() => {
      this.task = this.scan(this.controller.signal).catch((error) => {
        if (!this.controller?.signal.aborted) Object.assign(this.status, { state: "Waiting for Delta", error: error.message });
      }).finally(() => this.schedule(this.settings.scanSeconds));
    }, seconds * 1000);
  }

  async stop() {
    this.controller?.abort();
    clearTimeout(this.timer);
    this.feed.stop();
    await this.task;
    this.controller = null;
    this.status.state = "Stopped";
  }

  async scan(signal) {
    const { store, settings, delta } = this;
    const now = this.clock(), anchor = floor(now - 2);
    if (delta.cooldown?.()) throw new Error("Delta REST cooldown active.");
    Object.assign(this.status, { state: "Scanning", lastStarted: now, error: null });
    if (!this.catalogsAt || now - this.catalogsAt > 1800) {
      const catalog = await delta.products(signal);
      signal?.throwIfAborted();
      if (!(catalog instanceof Map) || catalog.size === 0) throw new Error("Delta returned an empty product catalog.");
      store.catalog([...catalog.values()].filter(derivative), now);
      this.catalogsAt = now;
    }
    const result = await delta.tickers(signal);
    signal?.throwIfAborted();
    if (!Array.isArray(result) || !result.length) throw new Error("Delta returned no public tickers.");
    const observed = this.clock();
    const markets = store.markets().filter((row) => row.active);
    const known = new Set(markets.map((row) => row.symbol));
    const quotes = new Map(result.filter((row) => known.has(row.symbol)).flatMap((row) => {
      const normalized = ticker(row, observed);
      return normalized ? [[row.symbol, normalized]] : [];
    }));
    store.quotes([...quotes.values()]);
    const threshold = relativeThreshold([...quotes.entries()]
      .filter(([symbol]) => compatible(store.market(symbol).specification, observed)).map(([, quote]) => quote), settings.turnoverPercentile);
    const accepted = [];
    for (const row of markets) {
      const quote = quotes.get(row.symbol);
      const failure = screen(row.specification, quote, threshold, observed, settings);
      if (failure) {
        store.scanState(row.symbol, { reason: failure, at: observed, liquidity: "Rejected" });
        this.noTrade(row.symbol, anchor, observed, failure, quote);
      } else accepted.push(row);
    }
    await store.checkpoint?.();
    const batch = accepted.sort((a, b) => a.last_processed - b.last_processed ||
      quotes.get(b.symbol).turnover - quotes.get(a.symbol).turnover || a.symbol.localeCompare(b.symbol)).slice(0, settings.batch);
    if (settings.webSocket) this.feed.watch(batch.map((row) => row.symbol));
    this.status.eligible = accepted.length;
    this.status.catalogSize = known.size;
    this.status.threshold = threshold;
    let processed = 0;
    for (const row of batch) {
      signal?.throwIfAborted();
      try {
        await store.prepareSymbol?.(row.symbol, this.clock() - settings.historyDays * DAY);
        signal?.throwIfAborted();
        await this.collect(row, quotes.get(row.symbol), threshold, markets.length * HORIZONS.length * 3, signal);
        processed++;
      } catch (error) {
        signal?.throwIfAborted();
        store.scanState(row.symbol, { reason: "Delta reconciliation: " + error.message, at: this.clock(), liquidity: "Pending" }, this.clock());
        this.noTrade(row.symbol, anchor, this.clock(), "Delta reconciliation failed", quotes.get(row.symbol));
      }
      await store.checkpoint?.();
    }
    if (this.quoteQueue.size) {
      store.recordTrades(this.quoteQueue.values());
      this.quoteQueue.clear();
    }
    store.expiredUnresolved(observed);
    if (!store.get("lastPruned") || observed - store.get("lastPruned") > DAY) {
      store.prune(observed - settings.historyDays * DAY);
      store.set("lastPruned", observed);
    }
    await store.checkpoint?.();
    Object.assign(this.status, { state: "Waiting for next scan", lastFinished: this.clock(), scanned: this.status.scanned + processed });
  }

  noTrade(symbol, anchor, now, reason, quote) {
    if (this.store.repeatScreen?.(symbol, now, reason)) return;
    const starts = Math.ceil((now + 1) / 60) * 60;
    this.store.batch(() => {
      for (const horizon of HORIZONS) {
        const id = this.store.decision({ symbol, horizon, anchor, created: now, starts, expires: starts + horizon * 60,
          data: { horizon, decision: "NO TRADE", rank: null, reason, quote: quote ?? null, featureVersion: VERSION } });
        if (id) this.store.resolve(id, now, { status: "screened", reason });
      }
    });
  }

  async collect(row, quote, threshold, comparisons, signal) {
    const { settings, store, delta } = this, spec = row.specification;
    const now = this.clock(), before = floor(now - 2);
    const span = settings.historyPage * 60, retain = before - settings.historyDays * DAY;
    const { first, last } = store.bounds(spec.symbol);
    const launch = Number.isFinite(spec.launch) ? Math.ceil(spec.launch / 60) * 60 : 0;
    const freshFrom = Math.max(launch, retain, last === null ? before - span : Math.min(last - 4 * 60, before - WINDOW * 60));
    store.saveCandles(spec.symbol, await delta.candles(spec.symbol, Math.max(freshFrom, before - span), before, signal), before);
    const prior = row.historical_cursor ?? first ?? before - span;
    let cursor = prior;
    if (prior > Math.max(retain, launch)) {
      cursor = Math.max(launch, retain, prior - span);
      store.saveCandles(spec.symbol, await delta.candles(spec.symbol, cursor, prior, signal), prior);
    }
    if (last !== null && freshFrom < before - span) {
      const end = freshFrom + span;
      const repair = store.get("repair:" + spec.symbol) ?? freshFrom;
      if (repair < before - span) {
        const through = Math.min(repair + span, before - span);
        if (through > repair) store.saveCandles(spec.symbol, await delta.candles(spec.symbol, Math.max(repair, retain), through, signal), through);
        store.set("repair:" + spec.symbol, through || end);
      }
    }
    if (spec.type === "perpetual_futures" && now - (store.get("funding:" + spec.symbol) ?? 0) >= 3600) {
      try {
        const recent = await delta.funding(spec, before - 4 * DAY, before, signal);
        store.funding(spec.symbol, recent);
        store.set("funding:" + spec.symbol, now);
      } catch { signal?.throwIfAborted(); }
    }
    this.resolve(spec.symbol, before);
    const overdue = store.due(spec.symbol, before, 1)[0];
    if (overdue?.data.levels && overdue.starts > retain && before - (store.get("lastGapRepair:" + spec.symbol) ?? 0) >= 3600) {
      try {
        store.set("lastGapRepair:" + spec.symbol, before);
        const verified = await delta.candles(spec.symbol, overdue.starts, overdue.expires, signal);
        store.saveCandles(spec.symbol, verified, overdue.expires);
        this.resolve(spec.symbol, before);
      } catch { signal?.throwIfAborted(); }
    }
    const data = await delta.book(spec.symbol, signal).catch(() => null);
    signal?.throwIfAborted();
    const asOf = this.clock();
    const book = depth(data, asOf);
    const failure = screen(spec, quote, threshold, asOf, settings);
    const recent = store.bars(spec.symbol, before - WINDOW * 60, before, WINDOW);
    const f = features(recent);
    const blocked = failure || (!book ? "No valid order-book depth" : book.depthSpread * 10000 > settings.maxSpreadBps ?
      "Depth spread above research limit" : !f || f.featuresAt !== before ? "Need 90 contiguous closed minutes" : null);
    store.scanState(spec.symbol, { reason: blocked || "Screen passed", liquidity: blocked ? "Rejected" : "Passed",
      at: asOf, historyFrom: store.bounds(spec.symbol).first, historyThrough: before }, asOf, cursor);
    if (blocked) {
      this.noTrade(spec.symbol, before, asOf, blocked, quote);
      return;
    }
    const previous = store.recentQuotes(spec.symbol, 3).find((q) => q.observed < quote.observed);
    const snapshot = { ...quote, ...book, observed: asOf };
    store.quote(snapshot);
    // REST recent trades reconcile stream holes without rewriting candle timestamps.
    try {
      const rows = await delta.trades(spec.symbol, signal);
      if (Array.isArray(rows)) store.recordTrades(rows.map((row) => trade(row, this.clock(), "rest")).filter(Boolean));
    } catch { signal?.throwIfAborted(); }

    const models = {};
    for (const horizon of HORIZONS) {
      await this.review(spec.symbol, horizon, comparisons, asOf, signal);
      models[horizon] = { active: store.active(spec.symbol, horizon)?.model, candidate: store.candidate(spec.symbol, horizon) };
    }
    const starts = Math.ceil((this.clock() + 2) / 60) * 60;
    const results = await this.compute("forecast", { spec, f, quote: snapshot, context: marketFeatures(snapshot, previous), settings, starts, models }, signal);
    const generated = this.clock();
    store.batch(() => {
      for (const result of results) {
        const horizon = result.horizon;
        const timely = generated < starts && generated - quote.exchangeTime <= settings.maxQuoteAge;
        const allow = result.reference && timely;
        const id = store.decision({ symbol: spec.symbol, anchor: before, created: generated, horizon, starts, expires: starts + horizon * 60,
          model: allow && result.champion ? models[horizon].active?.id : null,
          candidate: allow && result.challenger ? models[horizon].candidate?.id : null,
          data: allow ? result : { horizon, decision: "NO TRADE", rank: null, quote: snapshot,
            reason: timely ? result.reason : "Quote became stale before generation completed" } });
        if (id && !allow) store.resolve(id, generated, { status: "screened", reason: result.reason ?? "Quote became stale" });
      }
    });
    if (generated - (store.get("lastTrainingCheck") ?? 0) >= settings.scanSeconds) {
      const horizon = store.nextHorizon(spec.symbol, generated - settings.modelRefresh);
      if (horizon && !store.candidate(spec.symbol, horizon)) {
        store.set("lastTrainingCheck", generated);
        await this.train(spec, horizon, snapshot, before, signal);
      }
    }
  }

  resolve(symbol, before) {
    const { store } = this;
    const updates = [];
    for (const row of store.due(symbol, before)) {
      const bars = row.data.levels ? store.bars(symbol, row.starts, row.expires, row.horizon) : [];
      const result = resolveDecision(row, bars, store.rates(symbol, row.starts, row.expires));
      if (result) updates.push([row.id, result]);
    }
    store.batch(() => { for (const [id, result] of updates) store.resolve(id, before, result); });
  }

  async train(spec, horizon, quote, before, signal) {
    const { store, settings, delta } = this, symbol = spec.symbol, market = store.market(spec.symbol);
    const since = before - settings.historyDays * DAY;
    const bars = store.bars(symbol, since, before);
    const lastModel = store.research(symbol).find((entry) => entry.horizon === horizon);
    if (bars.length < 1440 || (lastModel?.dataThrough && before - lastModel.dataThrough < 3 * DAY)) {
      store.attempt(symbol, horizon, before, { reason: "Waiting for enough additional history", candles: bars.length });
      return;
    }
    if (spec.type === "perpetual_futures" && bars[0].time < (store.get("earliestFunding:" + symbol) ?? before)) {
      try {
        store.funding(symbol, await delta.funding(spec, bars[0].time, before, signal));
        store.set("earliestFunding:" + symbol, market?.historical_cursor ?? bars[0].time);
      } catch { signal?.throwIfAborted(); }
    }
    store.attempt(symbol, horizon, before, { reason: "Training research candidates", candles: bars.length });
    try {
      const artifact = await this.compute("train", { bars, symbol, horizon, tick: Number(spec.tick), levelsConfig: { stop: settings.stop, target: settings.target },
        cost: 2 * spec.contract.fee + Math.max(quote.spread, quote.depthSpread) + 2 * settings.slippageBps / 10000,
        interval: spec.type === "perpetual_futures" ? spec.contract.fundingStep : 0,
        settlementRates: store.rates(symbol, since, before), previousCutoff: lastModel?.dataThrough, minimumEV: settings.minimumEV }, signal);
      if (!artifact.models) { store.attempt(symbol, horizon, before, artifact); return; }
      const id = await store.register(artifact, this.clock(), offlineGates(artifact));
      store.attempt(symbol, horizon, before, { reason: "Candidate evaluated", id, samples: artifact.samples });
    } catch (error) {
      signal?.throwIfAborted();
      store.attempt(symbol, horizon, before, { reason: "Training failed: " + error.message });
    }
  }

  async review(symbol, horizon, comparisons, time, signal) {
    const { store, settings } = this;
    let active = store.active(symbol, horizon);
    if (active) {
      const rows = independent(forwardRows(store, active.model, "champion")
        .filter((row) => row.t >= active.promoted)).slice(-75);
      if (rows.length >= 50) {
        const fitted = scores(rows.map((row) => ({ p: row.p, actual: row.actual })));
        const baseline = scores(rows.map((row) => ({ p: row.reference, actual: row.actual })));
        const net = rows.map((row) => row.net).filter((v) => Number.isFinite(v));
        if (fitted.ece > .15 || fitted.logLoss > baseline.logLoss * 1.10 ||
          (net.length >= 25 && net.reduce((a, b) => a + b, 0) < -0.08)) {
          store.rollback(active, time, { reason: "Forward calibration or economic deterioration", fitted, baseline });
          active = store.active(symbol, horizon);
        }
      }
    }
    const challenger = store.candidate(symbol, horizon);
    if (!challenger) return;
    const evidence = forwardRows(store, challenger, "candidate");
    const independentCount = independent(evidence).length;
    if (independentCount < 100) return;
    const evaluations = Math.floor(independentCount / 25);
    const key = "review:" + challenger.id;
    if ((store.get(key) ?? 0) >= evaluations) return;
    store.set(key, evaluations);
    const gates = await this.compute("gate", { evidence, comparisons: comparisons * 7, id: challenger.id,
      hasActive: !!active }, signal);
    if (store.promote(challenger, active, time, gates, settings.autoPromote)) return;
    store.event(challenger, time, gates.okay ? "eligible" : independentCount >= 250 ? "rejected" : "shadow_review", gates);
  }

  overview() {
    return { ...this.status, now: this.clock(), policy: POLICY, enabled: this.settings.enabled, autoPromotion: this.settings.autoPromote,
      scanSeconds: this.settings.scanSeconds, historyDays: this.settings.historyDays };
  }
}
