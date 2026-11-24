// Demo-only market data. Do not add third-party API keys to this browser bundle.
// A production market-data provider belongs behind an authenticated backend proxy
// with licensing, source attribution, freshness metadata, and server-side secrets.

import { watchlist as catalog } from "../data/data";
import api from "../utils/axios";
import priceStream from "./priceStream";

const priceCache = new Map();
const CACHE_DURATION_MS = 60 * 1000;

const finitePositive = (value, fallback = 100) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

const hashSymbol = (symbol) =>
  String(symbol || "DEMO")
    .split("")
    .reduce((total, character) => (total * 31 + character.charCodeAt(0)) >>> 0, 7);

const round = (value) => Math.round(value * 100) / 100;

// Every screen must show the same price for the same symbol at the same moment, so the
// simulated move comes from a seeded generator (symbol + time bucket) instead of Math.random().
const BASE_PRICES = Object.fromEntries(catalog.map((item) => [item.name, item.price]));

export const getBasePrice = (symbol, fallback) =>
  BASE_PRICES[String(symbol || "").trim().toUpperCase()] ?? finitePositive(fallback, 0);

// mulberry32: small seeded PRNG returning values in [0, 1)
const seededRandom = (seedText) => {
  let a = hashSymbol(seedText);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const createDemoPrice = (symbol, basePrice) => {
  const normalizedSymbol = String(symbol || "DEMO").trim().toUpperCase();
  const price = finitePositive(BASE_PRICES[normalizedSymbol] ?? basePrice, 80 + (hashSymbol(normalizedSymbol) % 2200));
  const bucket = Math.floor(Date.now() / CACHE_DURATION_MS);
  const changePercent = round(seededRandom(normalizedSymbol + ":" + bucket)() * 4 - 2);
  const change = round((price * changePercent) / 100);

  return {
    symbol: normalizedSymbol,
    price: round(price + change),
    change,
    changePercent: changePercent.toFixed(2) + "%",
    isSimulated: true,
    timestamp: new Date(),
  };
};

// ── Where prices come from ───────────────────────────────────────────
// 1. The live WebSocket stream (when connected and the quote is fresh)
// 2. GET /quotes on the API (the same price hub the stream and the order check use)
// 3. A deterministic client-side simulation (only when the API is unreachable)
// Every screen goes through here, so they all show the same price for the same symbol.
const STREAM_FRESH_MS = 5000;
const REST_BACKOFF_MS = 30000;
let quotesBackoffUntil = 0; // after a failed /quotes call, don't hammer the API for a while

const fromServerQuote = (q) => ({
  symbol: q.symbol,
  price: q.price,
  change: q.change,
  changePercent: Number(q.changePercent).toFixed(2) + "%",
  isSimulated: true, // the server feed is itself simulated; the UI labels it as such
  timestamp: new Date(q.ts || Date.now()),
});

const fetchServerQuotes = async (symbols) => {
  if (!symbols.length || Date.now() < quotesBackoffUntil) return {};
  try {
    const response = await api.get("/quotes", { params: { symbols: symbols.join(",") } });
    const out = {};
    for (const q of (response && response.data && response.data.quotes) || []) out[q.symbol] = q;
    return out;
  } catch (error) {
    quotesBackoffUntil = Date.now() + REST_BACKOFF_MS;
    return {};
  }
};

const clientSidePrice = (normalizedSymbol, fallbackPrice) => {
  const cached = priceCache.get(normalizedSymbol);
  if (cached && Date.now() - cached.cachedAt < CACHE_DURATION_MS) {
    return cached.data;
  }
  const data = createDemoPrice(normalizedSymbol, fallbackPrice);
  priceCache.set(normalizedSymbol, { data, cachedAt: Date.now() });
  return data;
};

export const getBatchStockPrices = async (symbols = [], fallbackPrices = {}) => {
  const normalized = symbols.map((symbol) => String(symbol || "").trim().toUpperCase());
  const found = {};
  const missing = [];
  for (const symbol of normalized) {
    if (!symbol || found[symbol]) continue;
    const live = priceStream.isFresh(symbol, STREAM_FRESH_MS) ? priceStream.getQuote(symbol) : null;
    if (live) found[symbol] = fromServerQuote(live); else missing.push(symbol);
  }
  if (missing.length) {
    const server = await fetchServerQuotes([...new Set(missing)]);
    for (const symbol of missing) if (server[symbol]) found[symbol] = fromServerQuote(server[symbol]);
  }
  return normalized.map((symbol) => found[symbol] || clientSidePrice(symbol, fallbackPrices[symbol]));
};

export const getStockPrice = async (symbol, fallbackPrice) => {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  if (!normalizedSymbol) {
    throw new Error("A stock symbol is required.");
  }
  const [price] = await getBatchStockPrices([normalizedSymbol], { [normalizedSymbol]: fallbackPrice });
  return price;
};

export const clearPriceCache = () => {
  priceCache.clear();
  quotesBackoffUntil = 0;
};

// ── Simulated history (fallback only) ───────────────────────────────
// A seeded random walk that always runs up to TODAY and ends at the symbol's reference price.
// (The previous version used a sine wave, which produced a perfectly regular zig-zag, and it
// stopped months or years before today because it counted calendar days as trading days.)
const SIM_YEARS = 5;
const simCache = new Map(); // `${symbol}:${yyyy-mm-dd}` -> full 5-year series

const simulateFullHistory = (symbol) => {
  const key = `${symbol}:${new Date().toISOString().slice(0, 10)}`;
  if (simCache.has(key)) return simCache.get(key);

  const rand = seededRandom(`${symbol}:history`);
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * 1.73; // ~N(0,1)
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setFullYear(start.getFullYear() - SIM_YEARS);

  let price = 100;
  const raw = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    if (d.getDay() === 0 || d.getDay() === 6) continue; // no weekend bars
    price = Math.max(1, price * (1 + 0.0003 + 0.013 * gauss()));
    raw.push({ date: new Date(d), close: price });
  }

  const reference = BASE_PRICES[symbol] ?? 80 + (hashSymbol(symbol) % 2200);
  const factor = reference / raw[raw.length - 1].close;
  const series = raw.map((p) => ({ date: p.date, close: round(p.close * factor), isSimulated: true }));
  simCache.set(key, series);
  return series;
};

export const getHistoricalDaily = async (symbol, years = 1) => {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  if (!normalizedSymbol) {
    throw new Error("A stock symbol is required.");
  }
  const safeYears = [0.5, 1, 2, 5].includes(Number(years)) ? Number(years) : 1;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - Math.ceil(safeYears * 365));
  return simulateFullHistory(normalizedSymbol).filter((p) => p.date >= cutoff);
};

/**
 * Real daily closes from the backend (/market/history). If the backend cannot provide them
 * (no provider configured, symbol unknown, provider down) the simulated series is returned and
 * flagged, so the UI never passes simulated prices off as real ones.
 */
export const getMarketHistory = async (symbol, years = 1) => {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  try {
    const { data } = await api.get("/market/history", { params: { symbol: normalizedSymbol, years } });
    const points = (data.points || []).map((p) => ({ date: new Date(`${p.date}T00:00:00Z`), close: p.close }));
    if (points.length < 2) throw new Error("Not enough price history.");
    return { points, source: data.source, isSimulated: false, fallbackReason: "" };
  } catch (error) {
    const reason = error?.response?.data?.message || error?.message || "Market data is unavailable.";
    return { points: await getHistoricalDaily(normalizedSymbol, years), source: "simulated", isSimulated: true, fallbackReason: reason };
  }
};

export const calculateProfitLoss = (averagePrice, currentPrice) => {
  const average = finitePositive(averagePrice, 0);
  const current = finitePositive(currentPrice, 0);
  if (!average || !current) {
    return { amount: 0, percent: 0, isProfit: false };
  }
  const amount = round(current - average);
  const percent = round((amount / average) * 100);
  return { value: amount, percent: percent.toFixed(2), isProfit: amount >= 0 };
};

export const formatPrice = (price) => "₹" + finitePositive(price, 0).toFixed(2);

export const formatChangePercent = (percent, isProfit = Number(percent) >= 0) => {
  const value = Number(percent) || 0;
  return (isProfit ? "+" : "") + value.toFixed(2) + "%";
};
