const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");

const { createAuthMiddleware } = require("./middleware/auth");
const { HttpError } = require("./lib/HttpError");
const v = require("./lib/validation");
const { isTradable } = require("./lib/catalog");
const catalogData = require("./data/catalog.json");
const { createCache, NAMESPACE } = require("./lib/cache");
const { createPriceHub } = require("./lib/priceHub");
const { placeOrder } = require("./lib/orderService");
const { getFunds } = require("./lib/funds");
const { createHandoffCode, consumeHandoffCode, issueAccessToken } = require("./lib/authCodes");
const { createMarketData, ALLOWED_YEARS } = require("./lib/marketData");

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const isDuplicateKey = (e) => e && (e.code === 11000 || e.code === "11000");
class AiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const HANDOFF_INVALID = "The sign-in handoff is invalid or has expired. Please sign in again.";

function createApp({
  config,
  models,
  cache = createCache({ redisUrl: config.redisUrl }),
  priceHub = createPriceHub({ catalog: catalogData, config }),
  marketData = createMarketData({ config, cache }),
}) {
  const app = express();
  const authenticateToken = createAuthMiddleware(config);
  const toPublicUser = (u) => ({ id: String(u._id), email: u.email });

  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || config.corsOrigins.includes(origin)) return callback(null, true);
        // In development, React moves an app to the next free port (3002...) when its port is busy,
        // and people open the site via 127.0.0.1. The API uses Bearer tokens (no cookies), so allowing
        // any localhost port is safe. In production only the explicit CORS_ORIGINS list is allowed.
        if (!config.isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return callback(null, true);
        return callback(new Error("Origin is not allowed"));
      },
      methods: ["GET", "POST", "DELETE"],
      allowedHeaders: ["Authorization", "Content-Type"],
      maxAge: 86_400,
    })
  );
  app.use(express.json({ limit: "100kb" }));

  // ── Rate limits (unchanged values; can be disabled for tests) ────
  // The Redis store loads its script when created, so only use it when Redis is connected right now;
  // otherwise fall back to per-process counters (and say so) instead of leaving rate limiting half-working.
  const useRedisLimits = cache.kind === "redis" && cache.isReady();
  if (cache.kind === "redis" && !useRedisLimits) console.warn("Redis is not connected: rate limits are per-process until the API is restarted.");
  // With Redis the counters are shared between servers and survive restarts; without it they are per process.
  // passOnStoreError: if Redis hiccups, requests are allowed through instead of failing.
  const limiter = (name, windowMs, limit, message, extra = {}) =>
    config.rateLimitEnabled
      ? rateLimit({
          windowMs, limit, standardHeaders: "draft-8", legacyHeaders: false, message: { message },
          ...(useRedisLimits
            ? { store: new RedisStore({ sendCommand: (...args) => cache.client.call(...args), prefix: `${NAMESPACE}rl:${name}:` }), passOnStoreError: true }
            : {}),
          ...extra,
        })
      : (req, res, next) => next();
  // Live-price fallback polling and health checks have their own limits and must not eat the general one.
  app.use(limiter("general", 15 * 60 * 1000, 300, "Too many requests. Please try again later.", { skip: (req) => req.path === "/quotes" || req.path === "/health" }));
  // Only FAILED logins count toward the limit (so signing in and out while testing never locks you out),
  // while repeated wrong passwords are still stopped. Sign-ups have their own counter.
  const loginLimiter = limiter("login", 15 * 60 * 1000, 10, "Too many sign-in attempts. Please try again in a few minutes.", { skipSuccessfulRequests: true });
  const signupLimiter = limiter("signup", 15 * 60 * 1000, 10, "Too many sign-up attempts. Please try again in a few minutes.");
  const handoffLimiter = limiter("handoff", 10 * 60 * 1000, 20, "Too many dashboard handoff attempts. Please sign in again.");
  const aiLimiter = limiter("ai", 15 * 60 * 1000, 20, "AI request limit reached. Please try again later.");
  const quotesLimiter = limiter("quotes", 15 * 60 * 1000, 1200, "Too many price requests. Please try again later.");
  const marketLimiter = limiter("market", 15 * 60 * 1000, 120, "Too many price-history requests. Please try again later.");

  // Compared against when the email is unknown, so response time does not reveal which emails exist.
  const dummyHash = bcrypt.hashSync("not-a-real-password", config.bcryptRounds);

  app.get("/health", (req, res) => res.json({ ok: true, cache: cache.status(), prices: priceHub.mode }));

  // ── Watchlist ────────────────────────────────────────────────────
  app.get("/watchlist", authenticateToken, asyncHandler(async (req, res) => {
    const items = await models.Watchlist.find({ userId: req.user.id }).sort({ addedAt: -1 });
    res.json(items.map((i) => i.symbol));
  }));

  app.post("/watchlist", authenticateToken, asyncHandler(async (req, res) => {
    const sym = v.validateSymbol(req.body?.symbol);
    if (!sym.ok) return res.status(400).json({ message: sym.message });
    if (!isTradable(sym.value)) return res.status(400).json({ message: "This stock is not available in the demo." });

    if (await models.Watchlist.findOne({ userId: req.user.id, symbol: sym.value })) {
      return res.status(400).json({ message: "Stock already in watchlist" });
    }
    // Real cap (best effort: two simultaneous adds at the limit could exceed it by one or two).
    if ((await models.Watchlist.countDocuments({ userId: req.user.id })) >= config.maxWatchlist) {
      return res.status(400).json({ message: `Your watchlist is full (${config.maxWatchlist} stocks). Remove one to add another.` });
    }
    try {
      await models.Watchlist.create({ userId: req.user.id, symbol: sym.value });
    } catch (e) {
      if (isDuplicateKey(e)) return res.status(409).json({ message: "Stock is already in your watchlist." });
      throw e;
    }
    res.status(201).json({ message: "Stock added to watchlist", symbol: sym.value });
  }));

  app.delete("/watchlist/:symbol", authenticateToken, asyncHandler(async (req, res) => {
    const sym = v.validateSymbol(req.params.symbol);
    if (!sym.ok) return res.status(400).json({ message: sym.message });
    const removed = await models.Watchlist.findOneAndDelete({ userId: req.user.id, symbol: sym.value });
    if (!removed) return res.status(404).json({ message: "Stock not found in watchlist" });
    res.json({ message: "Stock removed from watchlist" });
  }));

  // ── Real price history (cached; the server never invents prices) ──
  app.get("/market/history", authenticateToken, marketLimiter, asyncHandler(async (req, res) => {
    const sym = v.validateSymbol(req.query.symbol);
    if (!sym.ok) return res.status(400).json({ message: sym.message });
    const years = Number(req.query.years || 1);
    if (!ALLOWED_YEARS.includes(years)) return res.status(400).json({ message: "Range must be 0.5, 1, 2 or 5 years." });
    if (config.marketDataProvider === "none") return res.status(503).json({ message: "Market data is not configured on the server." });
    res.json(await marketData.getHistory(sym.value, years));
  }));

  // ── AI insights (the Gemini key stays on the server) ─────────────
  const aiError = (res, status, message) =>
    res.status(status).json({ message, text: message, html: `<p>${message.replace(/</g, "&lt;")}</p>` });

  app.post("/ai/insights", authenticateToken, aiLimiter, asyncHandler(async (req, res) => {
    const input = v.validateInsightsRequest(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });
    if (!config.geminiApiKey) return aiError(res, 503, "AI summaries are not configured on the server.");

    const { symbol, points, extraContext, dataSource } = input.value;
    const first = points[0];
    const last = points[points.length - 1];
    // Use the real span of the data rather than assuming 5 years.
    const years = Math.max((last.date - first.date) / (365.25 * 24 * 3600 * 1000), 1 / 12);
    const cagr = Math.pow(last.close / first.close, 1 / years) - 1;

    let peak = first.close;
    let maxDrawdown = 0;
    const returns = [];
    points.forEach((p, i) => {
      peak = Math.max(peak, p.close);
      maxDrawdown = Math.min(maxDrawdown, (p.close - peak) / peak);
      if (i > 0) returns.push(Math.log(p.close / points[i - 1].close));
    });
    const mean = returns.reduce((a, b) => a + b, 0) / (returns.length || 1);
    const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length || 1);
    const volatility = Math.sqrt(variance) * Math.sqrt(252);
    const day = (d) => d.toISOString().slice(0, 10);

    // The model only needs the shape of the series, not every daily row. Sending ~130 evenly
    // spaced points instead of up to 750 makes the prompt several times smaller (and faster).
    const step = Math.max(1, Math.ceil(points.length / 130));
    const sampled = points.filter((_, i) => i % step === 0 || i === points.length - 1);
    const recent = points.slice(-252);
    const high52 = Math.max(...recent.map((p) => p.close));
    const low52 = Math.min(...recent.map((p) => p.close));

    const dataNote =
      dataSource === "market"
        ? "The price history is daily closing prices from a market-data provider and may be delayed. Do not describe it as real-time."
        : "The price history is simulated demo data, so say that it is illustrative.";

    const prompt = [
      "Create a professional research brief (~500–700 words) for the stock below, in markdown with clear section headings.",
      "Sections: 1) Overview 2) Performance over the period (CAGR, annualised volatility, max drawdown) 3) Trend & key levels 4) Risks & what to watch 5) Catalysts 6) Outlook scenarios (bull / base / bear) 7) Concise closing summary.",
      `RULES: Assume Indian markets (NSE/BSE) and use Indian Rupee (₹) only, never $ or USD. If data is unknown, say so; do not fabricate. ${dataNote} This is educational content, not investment advice.`,
      `Symbol: ${symbol}`,
      `Period: ${day(first.date)} to ${day(last.date)} (${years.toFixed(1)} years)`,
      `CAGR: ${(cagr * 100).toFixed(2)}%  Annualised volatility: ${(volatility * 100).toFixed(2)}%  Max drawdown: ${(maxDrawdown * 100).toFixed(2)}%`,
      `Last close: ${last.close}  52-week high: ${high52}  52-week low: ${low52}`,
      `Price history, evenly sampled (date, close):\n${sampled.map((p) => `${day(p.date)}, ${p.close}`).join("\n")}`,
      extraContext ? `Extra context: ${extraContext}` : "",
    ].join("\n\n");

    // The same symbol, data source and price series always gives the same summary, so cache it (12 h by default).
    // Identical simultaneous requests share one Gemini call, and a re-click or a refresh costs nothing.
    const cacheKey = "ai:" + crypto.createHash("sha256")
      .update(JSON.stringify([symbol, dataSource, extraContext, points.length, day(first.date), day(last.date), first.close, last.close, high52, low52]))
      .digest("hex");

    const callGemini = async () => {
      // AI_TIMEOUT_MS=0 removes this server-side limit entirely.
      const controller = new AbortController();
      const timer = config.aiTimeoutMs > 0 ? setTimeout(() => controller.abort(), config.aiTimeoutMs) : null;
      let raw;
      try {
        const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", {
          method: "POST",
          // The key goes in a header, not the URL, so it never lands in request logs.
          headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            // thinkingBudget 0 switches off Gemini 2.5's hidden "thinking" phase, which is where most of the wait went.
            generationConfig: { temperature: 0.4, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } },
          }),
          signal: controller.signal,
        });
        raw = await r.json().catch(() => ({}));
        if (!r.ok) {
          console.error("Gemini error status:", r.status); // details stay in server logs, never in the response
          throw new AiError(502, "The AI service returned an error. Please try again later.");
        }
      } catch (e) {
        if (e instanceof AiError) throw e;
        console.error("Gemini call failed:", e.name);
        throw new AiError(
          e.name === "AbortError" ? 504 : 502,
          e.name === "AbortError" ? "The AI summary took longer than the server allows. Please try again." : "The AI service is unavailable. Please try again later."
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
      const text = raw?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!text) throw new AiError(502, "The AI service returned an empty response. Please try again.");
      const { marked } = require("marked");
      return { text, html: marked.parse(text) }; // the dashboard sanitises this with DOMPurify
    };

    try {
      const { value, hit } = await cache.wrap(cacheKey, config.aiCacheTtlSeconds, callGemini); // errors are never cached
      res.set("X-Cache", hit ? "HIT" : "MISS");
      return res.json(value);
    } catch (e) {
      if (e instanceof AiError) return aiError(res, e.status, e.message);
      throw e;
    }
  }));

  // ── Portfolio (always scoped to the signed-in user) ──────────────
  app.get("/allHoldings", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Holdings.find({ userId: req.user.id }))));
  app.get("/allPositions", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Positions.find({ userId: req.user.id }))));
  app.get("/orders", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Orders.find({ userId: req.user.id }).sort({ date: -1 }))));
  app.get("/funds", authenticateToken, asyncHandler(async (req, res) => res.json(await getFunds(models, config, req.user.id))));

  app.get("/limits", authenticateToken, (req, res) => res.json({ maxWatchlist: config.maxWatchlist }));

  // Current prices from the same hub that feeds the WebSocket (used by order windows and as the polling fallback).
  app.get("/quotes", authenticateToken, quotesLimiter, (req, res) => {
    const list = (typeof req.query.symbols === "string" ? req.query.symbols : "").split(",").map((x) => x.trim()).filter(Boolean);
    if (!list.length || list.length > 100) return res.status(400).json({ message: "Provide between 1 and 100 symbols." });
    const symbols = [...new Set(list.map((x) => v.validateSymbol(x)).filter((r) => r.ok).map((r) => r.value))];
    res.json({ source: "simulated", quotes: priceHub.getQuotes(symbols) });
  });

  app.post("/newOrder", authenticateToken, asyncHandler(async (req, res) => {
    const input = v.validateOrder(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });
    await placeOrder({ models, config, priceHub }, req.user.id, input.value);
    res.status(201).json({ message: "Order placed successfully" });
  }));

  // ── Accounts and the sign-in handoff ─────────────────────────────
  app.post("/auth/handoff/exchange", handoffLimiter, asyncHandler(async (req, res) => {
    const record = await consumeHandoffCode(models.AuthHandoffs, req.body?.code);
    if (!record) return res.status(400).json({ message: HANDOFF_INVALID });
    const user = await models.Users.findOne({ _id: record.userId });
    if (!user) return res.status(400).json({ message: HANDOFF_INVALID });
    res.json({ token: issueAccessToken(config, user), user: toPublicUser(user) });
  }));

  app.post("/signup", signupLimiter, asyncHandler(async (req, res) => {
    const input = v.validateSignup(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });

    let user;
    try {
      user = await models.Users.create({
        email: input.value.email,
        password: await bcrypt.hash(input.value.password, config.bcryptRounds),
        cash: config.startingBalance,
      });
    } catch (e) {
      if (isDuplicateKey(e)) return res.status(409).json({ message: "An account already exists for this email." });
      throw e;
    }
    const handoffCode = await createHandoffCode(models.AuthHandoffs, user._id, config.handoffTtlSeconds);
    res.status(201).json({ message: "Account created.", handoffCode, user: toPublicUser(user) });
  }));

  app.post("/login", loginLimiter, asyncHandler(async (req, res) => {
    const input = v.validateLogin(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });

    // Accounts created before emails were lower-cased may be stored with their original casing.
    const { email, rawEmail } = input.value;
    const user =
      (await models.Users.findOne({ email }).select("+password")) ||
      (rawEmail !== email ? await models.Users.findOne({ email: rawEmail }).select("+password") : null);
    const match = await bcrypt.compare(input.value.password, user ? user.password : dummyHash);
    if (!user || !match) return res.status(401).json({ message: "Invalid email or password." });

    // Quietly upgrade older, cheaper hashes to the current cost on a successful login.
    if (bcrypt.getRounds(user.password) < config.bcryptRounds) {
      await models.Users.updateOne({ _id: user._id }, { $set: { password: await bcrypt.hash(input.value.password, config.bcryptRounds) } });
    }
    const handoffCode = await createHandoffCode(models.AuthHandoffs, user._id, config.handoffTtlSeconds);
    res.status(200).json({ message: "Signed in.", handoffCode, user: toPublicUser(user) });
  }));

  app.get("/verify", authenticateToken, (req, res) => {
    res.json({ valid: true, user: { id: req.user.id, email: req.user.email } });
  });

  // Demo data: disabled unless ENABLE_SAMPLE_DATA=true on the backend.
  app.post("/addSamplePositions", authenticateToken, asyncHandler(async (req, res) => {
    if (!config.enableSampleData) return res.status(404).json({ message: "Sample data is disabled." });
    const userId = req.user.id;
    await models.Positions.deleteMany({ userId });
    const samples = [
      { userId, product: "MIS", name: "NTPC", qty: 10, avg: 342.5, price: 338.2, net: "-1.26%", day: "-1.26%", isLoss: true },
      { userId, product: "CNC", name: "ASIANPAINT", qty: 2, avg: 2410.0, price: 2455.6, net: "+1.89%", day: "+1.89%", isLoss: false },
    ];
    await models.Positions.insertMany(samples);
    res.status(201).json({ message: "Sample positions added successfully", count: samples.length });
  }));

  // GET /holdings/:userId was removed: the dashboard never used it and it was a cross-user data risk.

  app.use((req, res) => res.status(404).json({ message: "Not found" }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
    if (err?.message === "Origin is not allowed") return res.status(403).json({ message: "This origin is not allowed to access the API." });
    if (err?.type === "entity.too.large") return res.status(413).json({ message: "Request body is too large." });
    if (err instanceof SyntaxError && "body" in err) return res.status(400).json({ message: "Request body must be valid JSON." });
    console.error("Unhandled API error:", err);
    res.status(500).json({ message: "Internal server error." });
  });

  return app;
}

module.exports = { createApp };
