/**
 * Diagnostic checks behind `npm run doctor`. Every check returns a list of results:
 *   { status: "pass" | "warn" | "fail" | "info", title, detail?, hint? }
 * Checks never throw: a broken dependency becomes a "fail" with an explanation and a fix.
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { verifyAccessToken } = require("../middleware/auth");
const catalog = require("../data/catalog.json");

const R = (status, title, detail = "", hint = "") => ({ status, title, detail, hint });
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const withTimeout = (promise, ms, label) =>
  Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))]);
const ms = (t0) => `${Date.now() - t0} ms`;

// ── Configuration ──────────────────────────────────────────────────
function checkConfig(env, loadConfig) {
  const out = [];
  let config = null;
  try {
    config = loadConfig(env);
    out.push(R("pass", "Configuration loads", "JWT_SECRET and MONGODB_URL are present and valid"));
  } catch (e) {
    out.push(R("fail", "Configuration is invalid", e.message.replace(/^Invalid configuration:\s*/, ""), "Fix backend/.env (see backend/.env.example). The API refuses to start until this is fixed."));
    return { results: out, config: null };
  }
  const secret = env.JWT_SECRET || "";
  const variety = new Set(secret).size;
  out.push(variety < 10
    ? R("warn", "JWT_SECRET has very little variety", `${secret.length} characters but only ${variety} different ones`, "Generate a random one: openssl rand -hex 32")
    : R("pass", "JWT_SECRET looks random enough", `${secret.length} characters, ${variety} distinct`));
  out.push(R("info", "Environment", `NODE_ENV=${env.NODE_ENV || "(not set)"}  PORT=${config.port}`));
  const local = config.corsOrigins.filter((o) => /localhost|127\.0\.0\.1/.test(o));
  out.push(config.isProd && local.length
    ? R("warn", "CORS_ORIGINS includes localhost in production", config.corsOrigins.join(", "), "List only your real front-end addresses in production.")
    : R("info", "Allowed front-end origins (CORS and WebSocket)", config.corsOrigins.join(", ")));
  out.push(config.geminiApiKey
    ? R("pass", "GEMINI_API_KEY is set", "AI summaries are enabled (run with --ai to test the key)")
    : R("warn", "GEMINI_API_KEY is not set", "", "AI summaries will answer 'not configured'. Add GEMINI_API_KEY to backend/.env and restart."));
  out.push(R("info", "Price feed", `simulated; tick every ${config.tickIntervalMs} ms; stays within ${config.simMaxDeviationPct}% of each reference price`));
  out.push(R("info", "Rate limiting", config.rateLimitEnabled ? "on" : "OFF (RATE_LIMIT_DISABLED=true)"));
  if (!config.rateLimitEnabled && config.isProd) out[out.length - 1] = R("fail", "Rate limiting is OFF in production", "RATE_LIMIT_DISABLED=true", "Remove RATE_LIMIT_DISABLED from the production environment.");
  return { results: out, config };
}

// ── Web tokens (JWT): the same rules the API uses, tried against forged tokens ──
function checkJwt(config, verify = verifyAccessToken) {
  const out = [];
  const { jwtSecret: secret, jwtIssuer: iss, jwtAudience: aud } = config;
  const claims = { id: "doctor-user", email: "doctor@example.com", tokenType: "access" };
  const sign = (c = claims, key = secret, opts = {}) => jwt.sign(c, key, { algorithm: "HS256", issuer: iss, audience: aud, expiresIn: "5m", ...opts });
  const accepts = (token) => { try { verify(token, config); return true; } catch (_) { return false; } };

  const good = sign();
  out.push(accepts(good)
    ? R("pass", "A correctly signed token is accepted")
    : R("fail", "A correctly signed token is REJECTED", "", "Token verification is broken: check JWT_SECRET, JWT_ISSUER and JWT_AUDIENCE."));

  const parts = good.split(".");
  const flip = good.slice(0, good.length - 12) + (good[good.length - 12] === "A" ? "B" : "A") + good.slice(good.length - 11);
  const forged = [
    ["with a tampered signature", flip],
    ["with a tampered payload (id changed to another user)", `${parts[0]}.${b64({ ...JSON.parse(Buffer.from(parts[1], "base64url")), id: "someone-else" })}.${parts[2]}`],
    ["signed with a different secret", sign(claims, "attacker-secret-attacker-secret-attacker")],
    ["that has expired", sign(claims, secret, { expiresIn: -10 })],
    ["issued for a different issuer", sign(claims, secret, { issuer: "someone-else" })],
    ["issued for a different audience", sign(claims, secret, { audience: "someone-else" })],
    ["of the wrong type (refresh, not access)", sign({ ...claims, tokenType: "refresh" })],
    ["with algorithm 'none' (no signature)", `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...claims, iss, aud, exp: Math.floor(Date.now() / 1000) + 300 })}.`],
    ["signed with HS384 instead of HS256", jwt.sign(claims, secret, { algorithm: "HS384", issuer: iss, audience: aud, expiresIn: "5m" })],
  ];
  for (const [what, token] of forged) {
    out.push(accepts(token)
      ? R("fail", `A token ${what} was ACCEPTED`, "", "SECURITY PROBLEM: the verification rules are weaker than intended. Do not deploy.")
      : R("pass", `Rejects a token ${what}`));
  }

  const m = /^(\d+)([smhd])$/.exec(config.jwtExpiresIn);
  const hours = m ? Number(m[1]) * { s: 1 / 3600, m: 1 / 60, h: 1, d: 24 }[m[2]] : null;
  out.push(hours !== null && hours > 24
    ? R("warn", "Access tokens live a long time", `JWT_EXPIRES_IN=${config.jwtExpiresIn}`, "Shorter is safer (default 1h).")
    : R("info", "Access token lifetime", `JWT_EXPIRES_IN=${config.jwtExpiresIn}; sign-in uses a single-use handoff code valid for ${config.handoffTtlSeconds}s`));
  return out;
}

// ── Price feed (in-process self-test) ──────────────────────────────
async function checkPriceHub(config, createPriceHub) {
  const hub = createPriceHub({ catalog, config, logger: { error() {} } });
  let ticks = 0;
  hub.subscribe(() => { ticks++; });
  for (let i = 0; i < 60; i++) await hub.tick();
  const dev = config.simMaxDeviationPct / 100;
  const symbols = Object.keys(catalog);
  const outside = symbols.filter((s) => { const p = hub.getQuote(s).price; return p < catalog[s] * (1 - dev) - 0.01 || p > catalog[s] * (1 + dev) + 0.01; });
  const moved = symbols.filter((s) => hub.getQuote(s).price !== catalog[s]).length;
  return [
    ticks > 0 && moved > 0 ? R("pass", "Price hub produces moving prices", `${symbols.length} stocks, ${moved} moved in 60 test ticks`) : R("fail", "Price hub is not producing price changes"),
    outside.length === 0 ? R("pass", `All prices stay within ${config.simMaxDeviationPct}% of their reference price`) : R("fail", "Some prices left the allowed band", outside.slice(0, 5).join(", ")),
  ];
}

// ── MongoDB ────────────────────────────────────────────────────────
async function checkMongo(config, mongoose, models) {
  const out = [];
  let conn;
  try {
    const t0 = Date.now();
    conn = mongoose.createConnection(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });
    await withTimeout(conn.asPromise(), 7000, "MongoDB connection");
    await conn.db.admin().ping();
    out.push(R("pass", "MongoDB is reachable", `database "${conn.name}", ping ${ms(t0)}`));
  } catch (e) {
    if (conn) conn.close().catch(() => {});
    return [R("fail", "Cannot connect to MongoDB", e.message.split("\n")[0], "Check MONGODB_URL, that MongoDB is running, and (Atlas) that your IP is allowed.")];
  }
  const expected = [
    ["users", models.Users.collection.name, { email: 1 }, { unique: true }],
    ["holdings", models.Holdings.collection.name, { userId: 1, name: 1 }, { unique: true }],
    ["watchlist", models.Watchlist.collection.name, { userId: 1, symbol: 1 }, { unique: true }],
    ["sign-in handoff codes", models.AuthHandoffs.collection.name, { codeHash: 1 }, { unique: true }],
    ["sign-in handoff expiry (auto-delete)", models.AuthHandoffs.collection.name, { expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ];
  const counts = [];
  const seen = new Set();
  for (const [label, name, key, props] of expected) {
    try {
      const idx = await conn.collection(name).indexes();
      const ok = idx.some((i) => JSON.stringify(i.key) === JSON.stringify(key) && Object.entries(props).every(([k, v]) => i[k] === v));
      out.push(ok ? R("pass", `Index present: ${label}`, `${name} ${JSON.stringify(key)}`) : R("warn", `Index missing: ${label}`, `${name} ${JSON.stringify(key)}`, "Start the backend once (Mongoose creates indexes on startup). If it cannot, run npm run check-data: duplicate rows block unique indexes."));
      if (!seen.has(name)) { seen.add(name); counts.push(`${name}=${await conn.collection(name).estimatedDocumentCount()}`); }
    } catch (e) {
      out.push(R("warn", `Collection not created yet: ${label}`, name, "It is created the first time the backend writes to it. Start the backend and use the app once."));
    }
  }
  if (counts.length) out.push(R("info", "Documents", counts.join("  ")));
  await conn.close();
  return out;
}

// ── Redis ──────────────────────────────────────────────────────────
async function checkRedis(config, createCache) {
  if (!config.redisUrl) {
    return [R("info", "Redis is not configured", "using the in-memory cache and per-process rate limits (fine for one server)", "Optional: set REDIS_URL to share the cache, rate limits and price feed between servers.")];
  }
  const out = [];
  const cache = createCache({ redisUrl: config.redisUrl, logger: { error() {}, info() {} } });
  try {
    const t0 = Date.now();
    if (!(await cache.ready(4000))) {
      return [R("fail", "REDIS_URL is set but Redis is not reachable", config.redisUrl.replace(/:\/\/[^@]*@/, "://***@"), "Start Redis (docker run -p 6379:6379 redis:7) or fix REDIS_URL. The API keeps running without it, but the cache and rate limits are then per-process.")];
    }
    const c = cache.client;
    await c.ping();
    out.push(R("pass", "Redis is reachable", `ping ${ms(t0)}`));
    const key = `${cache.namespace}doctor:${crypto.randomBytes(4).toString("hex")}`;
    await c.set(key, "ok", "EX", 30);
    const back = await c.get(key);
    await c.del(key);
    out.push(back === "ok" ? R("pass", "Redis can store and read values") : R("fail", "Redis write/read round trip failed"));
    const info = await c.info();
    const v = /redis_version:(\S+)/.exec(info);
    const mem = /used_memory_human:(\S+)/.exec(info);
    const policy = /maxmemory_policy:(\S+)/.exec(info);
    const maxmem = /maxmemory:(\d+)/.exec(info);
    out.push(R("info", "Redis server", `version ${v ? v[1] : "?"}, memory ${mem ? mem[1] : "?"}, eviction policy ${policy ? policy[1] : "?"}`));
    if (maxmem && Number(maxmem[1]) > 0 && policy && policy[1] === "noeviction") {
      out.push(R("warn", "Redis has a memory limit but evicts nothing", "policy noeviction", "Use allkeys-lru so a full cache does not start refusing writes."));
    }
    const groups = {};
    let cursor = "0";
    do {
      const [next, keys] = await c.scan(cursor, "MATCH", `${cache.namespace}*`, "COUNT", 500);
      cursor = next;
      for (const k of keys) { const g = k.slice(cache.namespace.length).split(":")[0]; groups[g] = (groups[g] || 0) + 1; }
    } while (cursor !== "0");
    out.push(R("info", "Keys Finovate keeps in Redis", Object.keys(groups).length ? Object.entries(groups).map(([g, n]) => `${g}=${n}`).join("  ") + "   (ai = AI summaries, hist = price history, rl = rate-limit counters, hub = live-price feed)" : "none yet (they appear as the app is used)"));
    const leader = await c.get(`${cache.namespace}hub:leader`);
    const ttl = await c.pttl(`${cache.namespace}hub:leader`);
    out.push(leader
      ? R("pass", "A server currently leads the live-price feed", `lease held by ${leader.slice(0, 8)}…, renews every second (expires in ${Math.max(ttl, 0)} ms if it stops)`)
      : R("info", "No server is leading the live-price feed right now", "", "Normal if no API server is running."));
  } catch (e) {
    out.push(R("fail", "Redis check failed", e.message));
  } finally {
    await cache.close();
  }
  return out;
}

// ── Market data provider (network) ─────────────────────────────────
async function checkMarketData(config, createMarketData, createCache) {
  if (config.marketDataProvider === "none") return [R("info", "Real market history is switched off (MARKET_DATA_PROVIDER=none)", "the AI page uses labelled simulated history")];
  const md = createMarketData({ config, cache: createCache(), fetchImpl: undefined });
  const t0 = Date.now();
  try {
    const h = await withTimeout(md.getHistory("TCS", 0.5), 20000, "market data request");
    const last = h.points[h.points.length - 1];
    const ageDays = Math.round((Date.now() - new Date(last.date + "T00:00:00Z").getTime()) / 86400000);
    return [
      R("pass", `Real price history works (${config.marketDataProvider})`, `TCS: ${h.points.length} daily closes, latest ${last.date} at ₹${last.close}, ${ms(t0)}`),
      ageDays > 7 ? R("warn", "The latest price in that history is old", `${ageDays} days`, "The provider may be returning stale data.") : R("pass", "History is recent", `${ageDays} day(s) old`),
    ];
  } catch (e) {
    return [R("warn", `Real price history is not available (${config.marketDataProvider})`, e.message, "Not critical: the AI page falls back to labelled simulated data. Check your internet access, or try MARKET_DATA_PROVIDER=twelvedata with a free key.")];
  }
}

// ── A running API server ───────────────────────────────────────────
async function checkServer(config, baseUrl, { WebSocketImpl, explicit }) {
  const out = [];
  const get = async (path, opts = {}) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    try {
      const res = await fetch(baseUrl + path, { ...opts, signal: ctl.signal });
      let body = null; try { body = await res.json(); } catch (_) {}
      return { status: res.status, body, headers: res.headers };
    } finally { clearTimeout(t); }
  };
  let health;
  try {
    health = await get("/health");
  } catch (e) {
    return [explicit
      ? R("fail", `No API server answers at ${baseUrl}`, e.name === "AbortError" ? "timed out" : e.message, "Start it (npm run dev) or fix the address.")
      : R("info", `No API server is running at ${baseUrl}`, "", "Start it with npm run dev and run the doctor again to include the live-server checks (tokens, CORS, WebSocket).")];
  }
  out.push(health.status === 200 && health.body && health.body.ok
    ? R("pass", "API server is up", `cache: ${health.body.cache}, live-price role: ${health.body.prices}`)
    : R("fail", "API server answered but is not healthy", JSON.stringify(health.body)));
  if (config.redisUrl && health.body && health.body.cache !== "redis") {
    out.push(R("warn", "REDIS_URL is set here but the running server is NOT using Redis", `server reports cache: ${health.body.cache}`,
      health.body.cache === "redis-unavailable"
        ? "The server cannot reach Redis right now. It keeps working without it; once Redis is back, restart the server so rate limits move to Redis too."
        : "The server has no REDIS_URL (a different .env or an old process). Restart it after editing .env."));
  }

  const claims = { id: "doctor-user", email: "doctor@example.com", tokenType: "access" };
  const sign = (extra = {}) => jwt.sign(claims, config.jwtSecret, { algorithm: "HS256", issuer: config.jwtIssuer, audience: config.jwtAudience, expiresIn: "2m", ...extra });
  const token = sign();
  const auth = (t) => ({ headers: { Authorization: `Bearer ${t}` } });

  const ok = await get("/verify", auth(token));
  out.push(ok.status === 200
    ? R("pass", "The running server accepts a token signed with this .env's secret", "same JWT_SECRET, issuer and audience")
    : R("fail", "The running server REJECTS a token signed with this .env", `HTTP ${ok.status}`, "The server is using a different JWT_SECRET / JWT_ISSUER / JWT_AUDIENCE than this .env (or is an old process). Restart it after editing .env. If you are checking a deployed server, run the doctor with that server's settings."));
  const bad = await get("/verify", auth(token.slice(0, -12) + (token[token.length - 12] === "A" ? "B" : "A") + token.slice(-11)));
  out.push(bad.status === 401 ? R("pass", "The running server rejects a forged token (401)") : R("fail", "The running server did NOT reject a forged token", `HTTP ${bad.status}`));
  const exp = await get("/verify", auth(sign({ expiresIn: -10 })));
  out.push(exp.status === 401 ? R("pass", "The running server rejects an expired token (401, so the dashboard signs the user out)") : R("fail", "The running server accepted or mishandled an expired token", `HTTP ${exp.status}`));
  const none = await get("/allHoldings");
  out.push(none.status === 401 ? R("pass", "Protected routes require a token (401 without one)") : R("fail", "A protected route answered without a token", `HTTP ${none.status}`));

  const origin = config.corsOrigins[0];
  const pre = await get("/login", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
  out.push(pre.headers.get("access-control-allow-origin") === origin
    ? R("pass", "CORS allows your front-end origin", origin)
    : R("fail", "CORS does NOT allow your front-end origin", `${origin} -> HTTP ${pre.status}`, "Add it to CORS_ORIGINS and restart."));
  const evil = await get("/health", { headers: { Origin: "https://evil.example" } });
  out.push(evil.status === 403 ? R("pass", "CORS refuses an unknown origin") : R("fail", "CORS accepted an unknown origin", `HTTP ${evil.status}`));

  if (ok.status !== 200) {
    // Everything below needs a token the server accepts; it would only repeat the same failure (and wait for timeouts).
    out.push(R("info", "Price and WebSocket checks skipped", "they need the server to accept this .env's tokens: fix the failure above first"));
    return out;
  }

  const q = await get("/quotes?symbols=ITC,TCS,SBIN", auth(token));
  out.push(q.status === 200 && q.body && q.body.quotes && q.body.quotes.length === 3
    ? R("pass", "GET /quotes returns prices", q.body.quotes.map((x) => `${x.symbol} ₹${x.price}`).join("  "))
    : R("fail", "GET /quotes failed", `HTTP ${q.status}`));

  // WebSocket
  if (!WebSocketImpl) return out;
  const wsUrl = baseUrl.replace(/^http/i, "ws") + "/ws";
  const session = await new Promise((resolve) => {
    const got = { ready: false, snapshot: 0, tick: false };
    const ws = new WebSocketImpl(wsUrl, { origin });
    const timer = setTimeout(() => { try { ws.close(); } catch (_) {} resolve(got); }, 8000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token })));
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === "ready") { got.ready = true; ws.send(JSON.stringify({ type: "subscribe", symbols: ["ITC", "TCS", "SBIN"] })); }
      if (m.type === "snapshot") got.snapshot = m.quotes.length;
      if (m.type === "tick") { got.tick = true; clearTimeout(timer); ws.close(); resolve(got); }
    });
    ws.on("error", (e) => { clearTimeout(timer); got.error = e.message; resolve(got); });
  });
  out.push(session.ready && session.snapshot === 3
    ? R("pass", "WebSocket: signs in with the token and receives a price snapshot")
    : R("fail", "WebSocket sign-in or subscription failed", JSON.stringify(session), "Check the server log; in production the dashboard address must be in CORS_ORIGINS."));
  out.push(session.tick ? R("pass", "WebSocket: live price ticks arrive") : R("fail", "WebSocket: no price tick within 8 seconds", "", "The price hub may not be ticking (a follower server whose leader is down?). Check /health and Redis."));
  const badClose = await new Promise((resolve) => {
    const ws = new WebSocketImpl(wsUrl, { origin });
    const timer = setTimeout(() => resolve("timeout"), 5000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: token.slice(0, -12) + "AAAAAAAAAAAA" })));
    ws.on("close", (code) => { clearTimeout(timer); resolve(code); });
    ws.on("error", () => { clearTimeout(timer); resolve("error"); });
  });
  out.push(badClose === 4001 ? R("pass", "WebSocket: a forged token is refused (close code 4001)") : R("fail", "WebSocket did not refuse a forged token", String(badClose)));
  const evilWs = await new Promise((resolve) => {
    const ws = new WebSocketImpl(wsUrl, { origin: "https://evil.example" });
    const timer = setTimeout(() => resolve("accepted"), 4000);
    ws.on("open", () => { clearTimeout(timer); ws.close(); resolve("accepted"); });
    ws.on("error", (e) => { clearTimeout(timer); resolve(/403/.test(e.message) ? "refused" : e.message); });
  });
  out.push(evilWs === "refused" ? R("pass", "WebSocket: connections from an unknown origin are refused") : R("fail", "WebSocket accepted an unknown origin", evilWs));
  return out;
}

// ── Gemini key (opt-in: makes one tiny request) ────────────────────
async function checkGemini(config) {
  if (!config.geminiApiKey) return [R("warn", "Gemini check skipped", "no GEMINI_API_KEY is set")];
  const t0 = Date.now();
  try {
    const res = await withTimeout(fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with the single word: ok" }] }], generationConfig: { maxOutputTokens: 16, thinkingConfig: { thinkingBudget: 0 } } }),
    }), 20000, "Gemini request");
    if (res.ok) return [R("pass", "Gemini key works", `answered in ${ms(t0)}`)];
    const hint = res.status === 429 ? "Rate limit or quota reached: wait, or check usage in Google AI Studio." : res.status === 400 || res.status === 403 ? "The key is invalid or not allowed to use this model." : "";
    return [R("fail", `Gemini returned HTTP ${res.status}`, "", hint)];
  } catch (e) {
    return [R("fail", "Could not reach Gemini", e.message, "Check your internet access.")];
  }
}

function summarize(results) {
  const n = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const r of results) n[r.status]++;
  return n;
}

module.exports = { checkConfig, checkJwt, checkPriceHub, checkMongo, checkRedis, checkMarketData, checkServer, checkGemini, summarize, R };
