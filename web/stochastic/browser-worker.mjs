import { Engine, utc } from "./core/engine.mjs";
import { detailView, marketView } from "./core/views.mjs";
import { BrowserStore, openDatabase } from "./browser-store.mjs";

const settings = Object.freeze({
  enabled: true, webSocket: true, autoPromote: false, scanSeconds: 90, maxQuoteAge: 90,
  batch: 2, historyDays: 30, historyPage: 900, simulations: 256, steps: 4,
  turnoverPercentile: 25, maxSpreadBps: 20, maxCostBps: 55, slippageBps: 3,
  stop: 1, target: 1.5, minimumEV: .0005, modelRefresh: 12 * 3600,
});

let store, engine, release, lockRequest;
let status = "Starting browser storage";
let failure = null;
let control = Promise.resolve();
let wanted = false;
const initialized = (async () => {
  store = new BrowserStore(await openDatabase());
  await store.load();
  engine = new Engine(settings, store);
  status = "Paused";
})();

function storageMessage(error) {
  return error?.name === "QuotaExceededError" ? "Browser storage is full. Export your research journal before clearing site data." :
    "Browser research storage unavailable: " + (error?.message ?? "unknown error");
}

async function start() {
  if (!wanted || lockRequest || failure) return;
  if (!navigator.locks) throw new Error("Use a current browser with Web Locks support to start the scanner.");
  status = "Opening research journal";
  return new Promise((resolve, reject) => {
    lockRequest = navigator.locks.request("cryptoapp-stochastic-scanner-v1", { ifAvailable: true }, async (lock) => {
      if (!lock || !wanted) {
        status = lock ? "Paused" : "Scanner open in another tab";
        resolve();
        return;
      }
      const hold = new Promise((done) => { release = done; });
      try {
        store.lockHeld = true;
        await store.load(); // Another tab may have written research before releasing its lock.
        await store.pruneRaw(utc() - settings.historyDays * 86400);
        engine.catalogsAt = 0;
        engine.start();
        status = null;
        resolve();
        await hold;
      } catch (error) {
        reject(error);
      } finally {
        store.lockHeld = false;
        release = undefined;
      }
    }).catch(reject).finally(() => { lockRequest = undefined; });
  });
}

async function pause(reason = "Paused") {
  if (release) {
    try {
      await engine.stop();
      await store.checkpoint();
    } finally {
      release();
      await lockRequest;
    }
  }
  status = reason;
}

function overview() {
  const latest = engine.overview();
  return { ...latest, runtime: "browser", enabled: !status && !failure,
    state: failure ? "Research storage error" : status ?? latest.state,
    feed: status || failure ? "Stopped" : latest.feed, storageError: failure };
}

async function call({ method, symbol }) {
  await initialized;
  if (method === "resume" || method === "pause") {
    wanted = method === "resume";
    control = control.catch(() => {}).then(() => wanted ? start() : pause());
    await control;
    return overview();
  }
  if (store.failed && !failure) {
    failure = storageMessage(store.failed);
    control = control.catch(() => {}).then(() => pause());
    await control.catch(() => {});
  }
  const live = overview();
  if (method === "markets") {
    if (!store.lockHeld && !failure) await store.load();
    return { status: live, markets: marketView(store, live) };
  }
  if (!/^[A-Z0-9_.:-]{1,64}$/.test(symbol ?? "")) throw new Error("Invalid market symbol.");
  const market = store.market(symbol);
  if (!market) throw new Error("Market unavailable.");
  if (method === "journal") return { symbol, predictions: await store.decisions(symbol, 500) };
  if (method !== "detail") throw new Error("Unknown research request.");
  const [rows, models] = await Promise.all([store.decisions(symbol), store.readResearch(symbol)]);
  return detailView(store, live, market, rows, models);
}

self.addEventListener("message", async ({ data }) => {
  try {
    self.postMessage({ id: data.id, value: await call(data) });
  } catch (error) {
    self.postMessage({ id: data.id, error: error?.name?.includes("Quota") ? storageMessage(error) : error.message });
  }
});
