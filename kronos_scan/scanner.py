"""Background scan, public market reconciliation and research signals."""
from dataclasses import dataclass
from hashlib import sha256
import logging
import os
import threading
import time

from .market import boundary, contiguous, Delta, DeltaError, FRAMES
from .model import Predictor, VERSION
from .research import bucket, classify, costs, funding_times, label, net, summarize


LOG = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    lookback: int = 192
    samples: int = 16
    frames: tuple = ("5m", "1m", "3m", "15m", "30m", "1h", "4h", "6h")
    horizons: tuple = (3,)
    scan_batch: int = 2
    pause: int = 8
    threads: int = 2
    device: str = "cpu"
    probability: float = .60
    edge: float = .0005
    slippage: float = .0003
    backtest_spread: float = .0008

    @classmethod
    def load(cls):
        result = cls(
            lookback=int(os.getenv("KRONOS_LOOKBACK", cls.lookback)),
            samples=int(os.getenv("KRONOS_SAMPLES", cls.samples)),
            frames=tuple(dict.fromkeys(os.getenv("KRONOS_FRAMES", ",".join(cls.frames)).split(","))),
            horizons=tuple(dict.fromkeys(map(int, os.getenv("KRONOS_HORIZONS", "3").split(",")))),
            scan_batch=int(os.getenv("KRONOS_SCAN_BATCH", cls.scan_batch)),
            pause=int(os.getenv("KRONOS_SCAN_PAUSE", cls.pause)),
            threads=int(os.getenv("KRONOS_THREADS", cls.threads)),
            device=os.getenv("KRONOS_DEVICE", cls.device),
            probability=float(os.getenv("KRONOS_MIN_PROBABILITY", cls.probability)),
            edge=float(os.getenv("KRONOS_MIN_EDGE_BPS", cls.edge * 10000)) / 10000,
            slippage=float(os.getenv("KRONOS_SLIPPAGE_BPS", cls.slippage * 10000)) / 10000,
            backtest_spread=float(os.getenv("KRONOS_BACKTEST_SPREAD_BPS", cls.backtest_spread * 10000)) / 10000,
        )
        if (not set(result.frames) <= FRAMES.keys() or not 1 <= len(result.horizons) <= 4 or
                not all(1 <= h <= 24 for h in result.horizons) or
                not 32 <= result.lookback <= 512 or not 8 <= result.samples <= 64 or
                not 1 <= result.scan_batch <= 12 or not 2 <= result.pause <= 300 or not 1 <= result.threads <= 12 or
                not .5 <= result.probability < 1 or not 0 <= result.edge <= .05 or not 0 <= result.slippage <= .02
                or not 0 <= result.backtest_spread <= .05):
            raise ValueError("Invalid Kronos scanner configuration. See docs/KRONOS_SCANNER.md.")
        return result

    def profile(self, frame, horizon):
        key = (VERSION, frame, horizon, self.lookback, self.samples, self.slippage,
               self.probability, self.edge, self.backtest_spread)
        return sha256(repr(key).encode()).hexdigest()[:24]


def history(delta, store, symbol, frame, start, end):
    step = FRAMES[frame]
    rows = store.candles(symbol, frame, start, end)
    present = {c.time for c in rows}
    missing = None
    for stamp in range(start, end + step, step):
        if stamp < end and stamp not in present:
            if missing is None:
                missing = stamp
        elif missing is not None:
            store.cache(symbol, frame, delta.candles(symbol, frame, missing, stamp))
            missing = None
    return store.candles(symbol, frame, start, end)


def live_cost(market, quote, entry, ends, slip, minimum_spread):
    spread = quote.get("spread")
    if not market.linear or market.fee is None or not market.funding_step or spread is None:
        return None
    number = len(funding_times(entry, ends, market.funding_step))
    if number and quote.get("funding") is None:
        return None
    return costs(market.fee, max(spread, minimum_spread), slip, (quote.get("funding") or 0) * number)


def outcome(delta, store, market, row, now):
    step = FRAMES[row["frame"]]
    start, end = row["anchor"], row["ends"]
    series = history(delta, store, row["symbol"], row["frame"], start, end)
    if not contiguous(series, step, start, end):
        if now - end > 3 * 86400:
            store.resolve(row["id"], {"status": "unavailable", "reason": "Missing closed Delta candles"})
        return
    close = series[-1].close
    result = {"status": "resolved", "time": end, "actualPrice": close,
              "actualReturn": close / row["reference"] - 1, "direction": label(row["reference"], close),
              "paperNetReturn": None}
    side = {"BUY": 1, "SELL": -1}.get(row["signal"])
    if side and row["generated"] < row["entry"]:
        settlements = funding_times(row["entry"], end, market.funding_step) if market.funding_step else ()
        rates = delta.funding(market.symbol, market.funding_step, row["entry"], end) if settlements else {}
        if all(t in rates for t in settlements):
            actual_cost = {**row["cost"], "funding": sum(rates[t] for t in settlements)}
            result["paperNetReturn"] = net(side, close / series[1].open - 1, actual_cost)
            result["tradeOpen"] = series[1].open
        elif now - end <= 3 * 86400:
            return  # Keep reconciling until final funding data is published.
    store.resolve(row["id"], result)


class Scanner:
    def __init__(self, settings, store, delta=None, factory=None, symbols=None):
        self.settings, self.store = settings, store
        self.delta = delta or Delta()
        self.factory = factory or (lambda: Predictor(settings.device, settings.threads))
        self.only = set(symbols or ())
        self.catalog = {}
        self.quotes = {}
        self.catalog_at = self.quotes_at = 0
        self.processed = {}
        self.states = {}
        self.model = None
        self.state = "loading"
        self.error = None
        self.stop = threading.Event()
        self.lock = threading.Lock()

    def run(self):
        try:
            self.model = self.factory()
        except Exception:
            LOG.exception("Kronos weights could not be loaded")
            with self.lock:
                self.state = "model-unavailable"
                self.error = "Kronos-small or its tokenizer could not load. See service logs."
        profiles = [(f, h) for h in self.settings.horizons for f in self.settings.frames]
        index = 0
        while not self.stop.is_set():
            try:
                self.cycle(*profiles[index])
                index = (index + 1) % len(profiles)
            except Exception as error:
                LOG.exception("Kronos scanner cycle failed")
                with self.lock:
                    if self.model is not None:
                        self.state = "data-error"
                        self.error = str(error) if isinstance(error, DeltaError) else "Scanner cycle failed. See service logs."
            self.stop.wait(self.settings.pause)

    def cycle(self, frame, horizon):
        now = time.time()
        if now - self.catalog_at > 1800:
            catalog = self.delta.products()
            with self.lock:
                self.catalog = {s: p for s, p in catalog.items() if not self.only or s in self.only}
                self.catalog_at = now
        if not self.catalog:
            raise DeltaError("The configured symbols are absent from the live perpetual catalog.")
        if now - self.quotes_at >= 12:
            quotes = self.delta.tickers(now)
            with self.lock:
                self.quotes, self.quotes_at = quotes, now
        if self.model is None:
            return
        step = FRAMES[frame]
        anchor = boundary(now, step)
        key = self.settings.profile(frame, horizon)
        candidates = [s for s in self.catalog if self.processed.get((s, key), (0, 0))[0] < anchor
                      or now - self.processed[(s, key)][1] >= min(step, 45)
                      and self.states.get((s, key)) != "ready"]
        # Oldest attempt first. Largest current turnover wins the initial tie.
        candidates.sort(key=lambda s: (self.processed.get((s, key), (0, 0))[1],
                                       -(self.quotes.get(s, {}).get("turnover") or 0), s))
        with self.lock:
            self.state, self.error = "ready", None
        for symbol in candidates[:self.settings.scan_batch]:
            if self.stop.is_set():
                break
            self.processed[(symbol, key)] = (anchor, time.time())
            try:
                reason = self.forecast(self.catalog[symbol], self.quotes.get(symbol, {}), frame, horizon, anchor)
            except DeltaError as error:
                reason = str(error)
            except Exception:
                LOG.exception("Forecast failed for %s %s", symbol, frame)
                reason = "Inference error. See service logs."
            with self.lock:
                self.states[(symbol, key)] = reason

    def forecast(self, market, quote, frame, horizon, anchor):
        settings, symbol, step = self.settings, market.symbol, FRAMES[frame]
        key = settings.profile(frame, horizon)
        now = time.time()
        for row in self.store.due(symbol, key, anchor):
            outcome(self.delta, self.store, market, row, now)
        if self.store.exact(symbol, key, anchor):
            return "ready"
        if not quote.get("fresh") or now - quote["time"] > 90 or not quote.get("price") or quote["price"] <= 0:
            return "Stale or unavailable Delta quote"
        start = anchor - settings.lookback * step
        rows = history(self.delta, self.store, symbol, frame, start, anchor)
        if not contiguous(rows, step, start, anchor):
            return f"Need {settings.lookback} consecutive closed candles ({len(rows)} available)"
        paths = self.model.paths(symbol, rows, step, horizon + 1, settings.samples)
        summary = summarize(paths, rows[-1].close, anchor, step)
        generated = int(time.time())
        entry, ends = anchor + step, anchor + (horizon + 1) * step
        cost = live_cost(market, quote, entry, ends, settings.slippage, settings.backtest_spread)
        policy = self.store.evaluation(symbol, key, anchor)
        usable_policy = (policy and policy["passed"] and anchor - policy["through"] <= 30 * 86400
                         and policy.get("fee") == market.fee and policy.get("fundingInterval") == market.funding_step)
        probability = policy["calibrator"][bucket(summary["upSample"])] if usable_policy else None
        fresh = generated < entry and generated - quote["time"] <= 90
        side = classify(summary, probability, cost, settings.probability, settings.edge) if fresh else 0
        if not fresh:
            reason = "Forecast completed after its live entry window"
        elif not probability:
            reason = "Research only · no passing walk-forward calibration"
        elif cost is None:
            reason = "Missing supported contract costs"
        else:
            reason = "Validated paper signal" if side else "Below configured probability or net-return threshold"
        available_edge = max(net(1, summary["tradeReturn"], cost), net(-1, summary["tradeReturn"], cost)) if cost else None
        # Volatility floor protects divisions and a monotone liquidity factor penalizes thin contracts.
        turnover = max(quote.get("turnover") or 0, 0)
        score = max(available_edge, 0) / max(summary["volatility"], .0001) * turnover / (turnover + 1_000_000) if available_edge is not None else None
        self.store.record({**summary, "id": f"{symbol}:{key}:{anchor}", "profile": key,
                           "symbol": symbol, "frame": frame, "horizon": horizon, "samples": settings.samples,
                           "lookback": settings.lookback,
                           "anchor": anchor, "entry": entry, "ends": ends, "generated": generated,
                           "version": VERSION, "calibrated": probability, "cost": cost, "riskScore": score,
                           "signal": {1: "BUY", -1: "SELL", 0: "NO TRADE"}[side], "reason": reason})
        return "ready"

    def view(self, frame, horizon):
        now, step = time.time(), FRAMES[frame]
        key = self.settings.profile(frame, horizon)
        anchor = boundary(now, step)
        with self.lock:
            status = self.state
            error = self.error
            markets = list(self.catalog)
            quotes = dict(self.quotes)
            states = {s: self.states.get((s, key), "Waiting for scanner rotation") for s in markets}
        current = self.store.latest(key, anchor)
        rows = []
        for symbol in markets:
            quote = quotes.get(symbol) or {}
            row = current.get(symbol)
            live = quote.get("fresh") and now - quote["time"] <= 90
            ready = row and now < row["entry"]
            signal = row["signal"] if live and ready and status == "ready" else "NO TRADE"
            rows.append({"symbol": symbol, "frame": frame, "price": quote.get("price") if live else None,
                         "quoteTime": quote.get("time"), "turnover": quote.get("turnover") if live else None,
                         "forecastPrice": row["forecastPrice"] if ready else None,
                         "expectedReturn": row["expectedReturn"] if ready else None,
                         "upSample": row["upSample"] if ready else None, "downSample": row["downSample"] if ready else None,
                         "calibrated": row["calibrated"] if ready else None, "riskScore": row["riskScore"] if live and ready else None,
                         "signal": signal, "status": (states[symbol] if not row else
                             row["reason"] if live and ready and status == "ready" else "Forecast or quote stale")})
        rows.sort(key=lambda row: (row["riskScore"] is None, -(row["riskScore"] or 0), -(row["turnover"] or 0), row["symbol"]))
        return {"state": status, "error": error, "model": VERSION, "frame": frame, "horizon": horizon,
                "frames": self.settings.frames, "horizons": self.settings.horizons, "now": int(now), "markets": rows}
