/**
 * The single source of live prices for the whole API.
 *
 * Right now the feed is SIMULATED: a mean-reverting random walk around each stock's reference
 * price (so prices wander realistically but never drift further than SIM_MAX_DEVIATION_PCT, default 10%, from the reference). Everything
 * downstream (WebSocket stream, GET /quotes, order price checks) reads from here, so every screen
 * and every order sees the same number. To use real data later, replace `step()` with a provider
 * adapter; nothing else needs to change. (Check the data licence first: showing exchange data to
 * other people usually needs one.)
 *
 * With several API servers, the optional `bus` (Redis) elects ONE leader to tick and publish; the
 * others apply the published ticks, so all servers agree. Without a bus it just runs locally.
 */
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const gaussian = (rng) => (rng() + rng() + rng() + rng() - 2) * 1.73; // ~N(0,1)

function createPriceHub({ catalog, config, rng = Math.random, now = () => Date.now(), bus = null, logger = console }) {
  const base = catalog;
  const maxDev = (config.simMaxDeviationPct > 0 ? Math.min(config.simMaxDeviationPct, 10) : 10) / 100;
  const quotes = new Map();
  const listeners = new Set();
  let timer = null;
  let mode = bus ? "follower" : "local"; // local | leader | follower

  const make = (symbol, price) => {
    const prevClose = base[symbol];
    const change = round2(price - prevClose);
    return { symbol, price: round2(price), prevClose, change, changePercent: round2((change / prevClose) * 100), ts: now() };
  };
  for (const symbol of Object.keys(base)) quotes.set(symbol, make(symbol, base[symbol]));

  const emit = (changed) => {
    for (const fn of listeners) {
      try { fn(changed); } catch (e) { logger.error("price listener failed:", e.message); }
    }
  };

  /** One simulated step. About 40% of stocks move on any tick, like a real board. */
  function step() {
    const changed = [];
    for (const [symbol, q] of quotes) {
      if (rng() > 0.4) continue;
      const ref = base[symbol];
      let p = q.price + 0.01 * (ref - q.price) + q.price * 0.0012 * gaussian(rng); // pull toward ref + noise
      p = round2(Math.min(ref * (1 + maxDev), Math.max(ref * (1 - maxDev), p))); // never beyond +/- maxDev of the reference
      if (p === q.price) continue;
      const next = make(symbol, p);
      quotes.set(symbol, next);
      changed.push(next);
    }
    return changed;
  }

  async function tick() {
    if (bus && mode === "follower") return; // only the leader (or a standalone server) generates prices
    const changed = step();
    if (!changed.length) return;
    emit(changed);
    if (bus) bus.publish(changed).catch((e) => logger.error("price publish failed:", e.message));
  }

  function applyRemote(changed) {
    const applied = [];
    for (const q of changed || []) {
      if (q && quotes.has(q.symbol) && Number.isFinite(q.price)) { quotes.set(q.symbol, q); applied.push(q); }
    }
    if (applied.length) emit(applied);
  }

  async function start() {
    if (bus) {
      await bus.start({
        onTick: applyRemote,
        onRole: (role) => { mode = role; },
        onSnapshot: (snapshot) => { for (const q of snapshot) if (quotes.has(q.symbol)) quotes.set(q.symbol, q); },
      });
    }
    timer = setInterval(() => { tick().catch((e) => logger.error("tick failed:", e.message)); }, config.tickIntervalMs);
    if (timer.unref) timer.unref();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (bus) await bus.stop();
  }

  return {
    start,
    stop,
    tick, // exposed for tests
    getQuote: (symbol) => quotes.get(symbol) || null,
    getQuotes: (symbols) => symbols.map((s) => quotes.get(s)).filter(Boolean),
    has: (symbol) => quotes.has(symbol),
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    get mode() { return mode; },
    get size() { return quotes.size; },
  };
}

module.exports = { createPriceHub };
