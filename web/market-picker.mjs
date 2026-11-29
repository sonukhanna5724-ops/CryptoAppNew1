import { change, getProducts, getTickers, number, priceFormat } from "./market-data.mjs";

const PRODUCT_TTL = 5 * 60_000;
const TICKER_TTL = 45_000;
const PAGE_SIZE = 60;
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

export function createMarketPicker({ onSelect, onProducts }) {
  const button = document.getElementById("marketButton");
  const panel = document.getElementById("marketPanel");
  const search = document.getElementById("marketSearch");
  const list = document.getElementById("marketList");
  const more = document.getElementById("marketMore");
  const status = document.getElementById("marketStatus");
  let products = new Map(), tickers = new Map(), active = "", limit = PAGE_SIZE;
  let productsAt = 0, tickersAt = 0, productsTask, tickersTask, catalogError = "", tickerError = "";

  function render() {
    if (panel.hidden) return;
    const focus = document.activeElement?.dataset.symbol;
    const query = search.value.trim().toLowerCase();
    const matches = [...products.values()].filter((market) =>
      [market.symbol, market.name, market.asset, market.type?.replaceAll("_", " ")]
        .some((field) => field?.toLowerCase().includes(query)),
    );
    matches.sort((a, b) => {
      if (query) {
        const rank = ({ symbol }) => symbol.toLowerCase() === query ? 0 : symbol.toLowerCase().startsWith(query) ? 1 : 2;
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
      }
      const turnover = ({ symbol }) => number(tickers.get(symbol)?.turnover_usd) || 0;
      return turnover(b) - turnover(a) || a.symbol.localeCompare(b.symbol);
    });

    const entries = document.createDocumentFragment();
    let focusRow;
    for (const market of matches.slice(0, limit)) {
      const ticker = tickers.get(market.symbol);
      const last = number(ticker?.close), pct = change(number(ticker?.open), last), vol = number(ticker?.volume);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "market-option";
      row.dataset.symbol = market.symbol;
      row.setAttribute("aria-pressed", String(market.symbol === active));
      const label = document.createElement("span");
      const symbolLabel = document.createElement("strong"), name = document.createElement("small");
      symbolLabel.textContent = market.symbol;
      name.textContent = market.name;
      label.append(symbolLabel, name);
      const precision = priceFormat(market.tick, last).precision;
      const price = Number.isFinite(last) ? last.toLocaleString("en-US", {
        minimumFractionDigits: precision, maximumFractionDigits: precision,
      }) : "—";
      const percent = Number.isFinite(pct) ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "—";
      row.append(label);
      for (const [value, cls] of [[price, ""], [percent, Number.isFinite(pct) ? (pct >= 0 ? "up" : "dn") : ""],
        [Number.isFinite(vol) ? compact.format(vol) : "—", ""]]) {
        const cell = document.createElement("span");
        cell.className = "mono " + cls;
        cell.textContent = value;
        row.append(cell);
      }
      if (focus === market.symbol) focusRow = row;
      entries.append(row);
    }
    list.replaceChildren(entries);
    focusRow?.focus({ preventScroll: true });
    more.hidden = limit >= matches.length;
    const catalogStatus = catalogError || (productsTask && !products.size ? "Loading markets…" :
      (matches.length ? `${matches.length.toLocaleString("en-US")} ${matches.length === 1 ? "market" : "markets"}` : "No matching markets."));
    const quoteStatus = tickerError || (tickersAt ? "24h snapshot · " + new Date(tickersAt).toLocaleTimeString("en-GB", {
      timeZone: "Asia/Kolkata", hour12: false, hour: "2-digit", minute: "2-digit",
    }) + " IST" : "Loading quotes…");
    status.textContent = catalogStatus + " · " + quoteStatus;
  }

  function refreshProducts() {
    if (productsTask || (productsAt && Date.now() - productsAt < PRODUCT_TTL)) return;
    productsTask = getProducts().then((result) => {
      products = result;
      productsAt = Date.now();
      catalogError = "";
      onProducts(products);
    }).catch(() => {
      catalogError = products.size ? "Could not refresh markets" : "Markets unavailable. Reopen to retry.";
    }).finally(() => { productsTask = null; render(); });
    render();
  }

  function refreshQuotes() {
    if (tickersTask || (tickersAt && Date.now() - tickersAt < TICKER_TTL)) return;
    tickersTask = getTickers().then((result) => {
      tickers = new Map(result.map((ticker) => [ticker.symbol, ticker]));
      const published = result.reduce((latest, ticker) => Math.max(latest, number(ticker.timestamp) || 0), 0);
      tickersAt = Date.now();
      tickerError = published && tickersAt - published / 1000 > 2 * TICKER_TTL ? "Exchange quotes delayed" : "";
    }).catch(() => {
      tickerError = tickers.size ? "Previous quotes · refresh failed" : "Quotes unavailable";
    }).finally(() => { tickersTask = null; render(); });
  }

  function close(returnFocus) {
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (returnFocus) button.focus();
  }

  function select(row) {
    if (!row) return;
    onSelect(row.dataset.symbol);
    close(true);
  }

  button.addEventListener("click", () => {
    if (!panel.hidden) return close(true);
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    search.value = "";
    limit = PAGE_SIZE;
    refreshProducts();
    refreshQuotes();
    render();
    list.scrollTop = 0;
    search.focus();
  });
  search.addEventListener("input", () => {
    limit = PAGE_SIZE;
    list.scrollTop = 0;
    render();
  });
  list.addEventListener("click", (event) => select(event.target.closest("[data-symbol]")));
  more.addEventListener("click", () => {
    const before = list.children.length;
    limit += PAGE_SIZE;
    render();
    list.children[before]?.focus();
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      return close(true);
    }
    const row = event.target.closest("[data-symbol]");
    if (event.key === "ArrowDown" || (row && event.key === "ArrowUp")) {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? (row ? row.nextElementSibling ?? more : list.firstElementChild) :
        row.previousElementSibling ?? search;
      next?.focus();
    } else if (event.target === search && event.key === "Enter") {
      event.preventDefault();
      select(list.firstElementChild);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!panel.hidden && !panel.contains(event.target) && !button.contains(event.target)) close(false);
  });
  setInterval(() => {
    if (document.hidden) return;
    refreshProducts();
    if (!panel.hidden) refreshQuotes();
  }, TICKER_TTL);

  return {
    refreshProducts,
    setActive(symbol) { active = symbol; render(); },
  };
}
