/**
 * Real daily price history for NSE symbols, fetched server-side and cached.
 * The server never invents prices: if a provider fails it throws, and the dashboard
 * falls back to its own clearly-labelled simulation.
 */
const { HttpError } = require("./HttpError");
const { round2 } = require("./validation");
const { createCache } = require("./cache");

const ALLOWED_YEARS = [0.5, 1, 2, 5];
const YAHOO_RANGE = { 0.5: "6mo", 1: "1y", 2: "2y", 5: "5y" };
const CACHE_TTL_SECONDS = 6 * 60 * 60; // daily bars: refreshing more often gains nothing
const REQUEST_TIMEOUT_MS = 15000;

const isoDay = (unixSeconds) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

// ── Yahoo Finance (no key; unofficial public endpoint) ─────────────
function parseYahoo(json) {
  const err = json && json.chart && json.chart.error;
  if (err) {
    throw new HttpError(err.code === "Not Found" ? 404 : 502, err.code === "Not Found" ? "Symbol not found on NSE." : "Market data provider error.");
  }
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  const stamps = (result && result.timestamp) || [];
  const closes = (result && result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const points = [];
  for (let i = 0; i < stamps.length; i++) {
    const close = closes[i];
    if (typeof close === "number" && Number.isFinite(close) && close > 0) points.push({ date: isoDay(stamps[i]), close: round2(close) });
  }
  return points;
}

// ── Twelve Data (free API key) ─────────────────────────────────────
function parseTwelveData(json) {
  if (json && json.status === "error") {
    const code = Number(json.code);
    throw new HttpError(code === 400 || code === 404 ? 404 : 503, code === 400 || code === 404 ? "Symbol not found on NSE." : "Market data provider is busy or rate limited.");
  }
  const values = (json && json.values) || [];
  const points = [];
  for (const v of values) {
    const close = Number(v.close);
    if (v.datetime && Number.isFinite(close) && close > 0) points.push({ date: String(v.datetime).slice(0, 10), close: round2(close) });
  }
  return points.sort((a, b) => (a.date < b.date ? -1 : 1)); // the API returns newest first
}

async function getJson(fetchImpl, url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    const body = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

const providers = {
  async yahoo(symbol, years, { fetchImpl }) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol + ".NS")}?range=${YAHOO_RANGE[years]}&interval=1d`;
    const { ok, status, body } = await getJson(fetchImpl, url, { "User-Agent": "Mozilla/5.0 (compatible; FinovateDemo/1.0)", Accept: "application/json" });
    if (!ok && !(body && body.chart)) throw new HttpError(status === 404 ? 404 : 502, status === 404 ? "Symbol not found on NSE." : "Market data provider is unavailable.");
    return parseYahoo(body);
  },
  async twelvedata(symbol, years, { fetchImpl, config }) {
    const outputsize = Math.ceil(years * 260) + 20;
    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&exchange=NSE&interval=1day&outputsize=${outputsize}&apikey=${encodeURIComponent(config.twelveDataApiKey)}`;
    const { body } = await getJson(fetchImpl, url);
    return parseTwelveData(body);
  },
};

function createMarketData({ config, fetchImpl = (...args) => fetch(...args), cache = createCache() }) {
  async function getHistory(symbol, years) {
    const provider = providers[config.marketDataProvider];
    if (!provider) throw new HttpError(503, "Market data is not configured on the server.");
    if (!ALLOWED_YEARS.includes(years)) throw new HttpError(400, "Range must be 0.5, 1, 2 or 5 years.");

    // Shared cache (Redis when configured, memory otherwise). Identical simultaneous requests share one
    // upstream call, and failures are never cached.
    const ttl = config.historyCacheTtlSeconds || CACHE_TTL_SECONDS;
    const { value } = await cache.wrap(`hist:${config.marketDataProvider}:${symbol}:${years}`, ttl, async () => {
      let points;
      try {
        points = await provider(symbol, years, { fetchImpl, config });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        console.error("Market data request failed:", e.name);
        throw new HttpError(502, "Market data provider is unavailable.");
      }
      if (points.length < 2) throw new HttpError(404, "Not enough price history for this symbol.");
      return { symbol, source: config.marketDataProvider, currency: "INR", points };
    });
    return value;
  }

  return { getHistory };
}

module.exports = { createMarketData, parseYahoo, parseTwelveData, ALLOWED_YEARS };
