import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { config } from "./config.mjs";
import { Engine } from "../web/stochastic/core/engine.mjs";
import { marketView, detailView } from "../web/stochastic/core/views.mjs";
import { run } from "./worker.mjs";
import { Store } from "./store.mjs";

const web = fileURLToPath(new URL("../web", import.meta.url));
const symbolPattern = /^[A-Z0-9_.:-]{1,64}$/;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json", ".md": "text/plain; charset=utf-8" };

function json(res, code, payload, method = "GET") {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  res.end(method === "HEAD" ? undefined : JSON.stringify(payload));
}

export function serve(store, engine, root = web) {
  return createServer(async (req, res) => {
    const method = req.method;
    if (!["GET", "HEAD"].includes(method)) return json(res, 405, { error: "Read-only service" }, method);
    try {
      const url = new URL(req.url, "http://localhost");
      const { pathname } = url;
      if (pathname.startsWith("/api/stochastic/")) {
        const status = engine.overview();
        if (pathname === "/api/stochastic/status") return json(res, 200, status, method);
        if (pathname === "/api/stochastic/markets") return json(res, 200, { status, markets: marketView(store, status) }, method);
        if (pathname === "/api/stochastic/detail") {
          const symbol = url.searchParams.get("symbol") ?? "";
          if (!symbolPattern.test(symbol)) return json(res, 400, { error: "Invalid market symbol" }, method);
          const market = store.market(symbol);
          if (!market) return json(res, 404, { error: "Market unavailable" }, method);
          return json(res, 200, detailView(store, status, market, store.decisions(symbol), store.research(symbol)), method);
        }
        if (pathname === "/api/stochastic/journal") {
          const symbol = url.searchParams.get("symbol") ?? "";
          if (!symbolPattern.test(symbol)) return json(res, 400, { error: "Invalid market symbol" }, method);
          const limit = Math.max(1, Math.min(120, Number.parseInt(url.searchParams.get("limit"), 10) || 48));
          return json(res, 200, { symbol, predictions: store.decisions(symbol, limit) }, method);
        }
        return json(res, 404, { error: "Unknown research endpoint" }, method);
      }
      if (pathname === "/stochastic") {
        res.writeHead(308, { Location: "/stochastic/" }).end();
        return;
      }
      const local = resolve(root, "." + decodeURIComponent(pathname.endsWith("/") ? pathname + "index.html" : pathname));
      if (!local.startsWith(root + sep) || local.includes("\0")) return json(res, 404, { error: "Not found" }, method);
      const info = await stat(local).catch(() => null);
      if (!info?.isFile()) return json(res, 404, { error: "Not found" }, method);
      res.writeHead(200, { "Content-Type": types[extname(local)] ?? "application/octet-stream",
        "Content-Length": info.size, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
      if (method === "HEAD") return res.end();
      createReadStream(local).on("error", () => res.destroy()).pipe(res);
    } catch (error) {
      if (error instanceof URIError) return json(res, 400, { error: "Malformed URL" }, method);
      console.error(JSON.stringify({ time: new Date().toISOString(), level: "error", event: "http", message: error.message }));
      if (!res.headersSent) json(res, 500, { error: "Research service unavailable" }, method);
      else res.destroy();
    }
  });
}

export async function main() {
  const settings = config();
  const store = new Store(settings.database);
  const engine = new Engine(settings, store, { compute: run });
  const server = serve(store, engine);
  let ended = false;
  const shutdown = async () => {
    if (ended) return;
    ended = true;
    server.close();
    try { await engine.stop(); }
    finally { store.close(); }
  };
  server.once("error", (error) => { console.error(error.message); process.exitCode = 1; void shutdown(); });
  server.listen(settings.port, settings.bind, () => {
    console.log(JSON.stringify({ level: "info", event: "listening", address: server.address(), researchOnly: !settings.autoPromote }));
    engine.start();
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
