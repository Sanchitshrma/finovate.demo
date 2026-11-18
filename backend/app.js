const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const bcrypt = require("bcrypt");
const { rateLimit } = require("express-rate-limit");

const { createAuthMiddleware } = require("./middleware/auth");
const { HttpError } = require("./lib/HttpError");
const v = require("./lib/validation");
const { isTradable } = require("./lib/catalog");
const { placeOrder } = require("./lib/orderService");
const { getFunds } = require("./lib/funds");
const { createHandoffCode, consumeHandoffCode, issueAccessToken } = require("./lib/authCodes");

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const isDuplicateKey = (e) => e && (e.code === 11000 || e.code === "11000");
const HANDOFF_INVALID = "The sign-in handoff is invalid or has expired. Please sign in again.";

function createApp({ config, models }) {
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
        return callback(new Error("Origin is not allowed"));
      },
      methods: ["GET", "POST", "DELETE"],
      allowedHeaders: ["Authorization", "Content-Type"],
      maxAge: 86_400,
    })
  );
  app.use(express.json({ limit: "100kb" }));

  // ── Rate limits for sensitive or expensive routes ────────────────
  const limiter = (windowMs, limit, message) =>
    config.rateLimitEnabled
      ? rateLimit({ windowMs, limit, standardHeaders: "draft-8", legacyHeaders: false, message: { message } })
      : (req, res, next) => next();
  const authLimiter = limiter(15 * 60 * 1000, 10, "Too many sign-in attempts. Please try again later.");
  const handoffLimiter = limiter(10 * 60 * 1000, 20, "Too many dashboard handoff attempts. Please sign in again.");
  const aiLimiter = limiter(15 * 60 * 1000, 20, "AI request limit reached. Please try again later.");

  // Compared against when the email is unknown, so response time does not reveal which emails exist.
  const dummyHash = bcrypt.hashSync("not-a-real-password", config.bcryptRounds);

  app.get("/health", (req, res) => res.json({ ok: true }));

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

  // ── AI insights (the Gemini key stays on the server) ─────────────
  const aiError = (res, status, message) =>
    res.status(status).json({ message, text: message, html: `<p>${message.replace(/</g, "&lt;")}</p>` });

  app.post("/ai/insights", authenticateToken, aiLimiter, asyncHandler(async (req, res) => {
    const input = v.validateInsightsRequest(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });
    if (!config.geminiApiKey) return aiError(res, 503, "AI summaries are not configured on the server.");

    const { symbol, points, extraContext } = input.value;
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

    const prompt = [
      "Create a professional research brief (~500–700 words) for the stock below, in markdown with clear section headings.",
      "Sections: 1) Overview 2) Performance over the period (CAGR, annualised volatility, max drawdown) 3) Trend & key levels 4) Risks & what to watch 5) Catalysts 6) Outlook scenarios (bull / base / bear) 7) Concise closing summary.",
      "RULES: Assume Indian markets (NSE/BSE) and use Indian Rupee (₹) only, never $ or USD. If data is unknown, say so; do not fabricate. The price history is simulated demo data, so say that it is illustrative. This is educational content, not investment advice.",
      `Symbol: ${symbol}`,
      `Period: ${day(first.date)} to ${day(last.date)} (${years.toFixed(1)} years)`,
      `CAGR: ${(cagr * 100).toFixed(2)}%  Annualised volatility: ${(volatility * 100).toFixed(2)}%  Max drawdown: ${(maxDrawdown * 100).toFixed(2)}%`,
      `History (date, close):\n${points.slice(-750).map((p) => `${day(p.date)}, ${p.close}`).join("\n")}`,
      extraContext ? `Extra context: ${extraContext}` : "",
    ].join("\n\n");

    let raw;
    try {
      const model = encodeURIComponent(config.geminiModel || "gemini-3.8-flash");
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const requestOptions = {
        method: "POST",
        // The key goes in a header, not the URL, so it never lands in request logs.
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }] }),
      };
      let r;
      for (let attempt = 0; attempt < 2; attempt++) {
        r = await fetch(url, requestOptions);
        raw = await r.json().catch(() => ({}));
        if (r.status !== 503 || attempt === 1) break;

        const retryAfter = Number(r.headers.get("retry-after"));
        const retryDelayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 3000)
          : 750 + Math.floor(Math.random() * 500);
        console.warn("Gemini returned 503; retrying once after backoff.", { retryDelayMs });
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      if (!r.ok) {
        // Keep provider diagnostics useful without logging raw error text or credentials.
        const providerStatus = typeof raw?.error?.status === "string" ? raw.error.status : "unknown";
        console.error("Gemini request rejected:", {
          httpStatus: r.status,
          providerCode: Number(raw?.error?.code) || r.status,
          providerStatus,
        });
        const providerMessage = typeof raw?.error?.message === "string" ? raw.error.message : "";
        if (/API[_ ]KEY[_ ]INVALID|API key not valid/i.test(providerMessage)) {
          return aiError(res, 503, "Gemini rejected the backend API key. Replace GEMINI_API_KEY with a valid Google AI Studio key and restart the API.");
        }
        if (r.status === 429) {
          return aiError(res, 503, "Gemini quota or rate limit reached. Check Google AI Studio usage or try again later.");
        }
        if (r.status === 503) {
          return aiError(res, 503, "Gemini is temporarily overloaded after a retry. Please try again shortly.");
        }
        if ([400, 401, 403, 404].includes(r.status)) {
          const reason = /^[A-Z_]+$/.test(providerStatus) ? ` (${providerStatus})` : "";
          return aiError(res, 502, `Gemini rejected the request (HTTP ${r.status}${reason}). Check that GEMINI_API_KEY is valid and GEMINI_MODEL is available to that key.`);
        }
        if (r.status >= 500) {
          return aiError(res, 502, `Gemini is temporarily unavailable (HTTP ${r.status}). Try again later.`);
        }
        return aiError(res, 502, `Gemini request failed (HTTP ${r.status}). Check the backend logs for the provider status.`);
      }
    } catch (e) {
      const causeCode = typeof e?.cause?.code === "string" && /^[A-Z0-9_]+$/.test(e.cause.code)
        ? e.cause.code
        : e.name;
      console.error("Gemini connection failed:", { name: e.name, code: causeCode });
      return aiError(res, 502, `The backend could not connect to Gemini (${causeCode}). Check the backend network and deployment logs.`);
    }

    const text = raw?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const { marked } = require("marked");
    res.json({ text, html: marked.parse(text) }); // the dashboard sanitises this with DOMPurify
  }));

  // ── Portfolio (always scoped to the signed-in user) ──────────────
  app.get("/allHoldings", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Holdings.find({ userId: req.user.id }))));
  app.get("/allPositions", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Positions.find({ userId: req.user.id }))));
  app.get("/orders", authenticateToken, asyncHandler(async (req, res) => res.json(await models.Orders.find({ userId: req.user.id }).sort({ date: -1 }))));
  app.get("/funds", authenticateToken, asyncHandler(async (req, res) => res.json(await getFunds(models, config, req.user.id))));

  app.post("/newOrder", authenticateToken, asyncHandler(async (req, res) => {
    const input = v.validateOrder(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });
    await placeOrder({ models, config }, req.user.id, input.value);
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

  app.post("/signup", authLimiter, asyncHandler(async (req, res) => {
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

  app.post("/login", authLimiter, asyncHandler(async (req, res) => {
    const input = v.validateLogin(req.body);
    if (!input.ok) return res.status(400).json({ message: input.message });

    const user = await models.Users.findOne({ email: input.value.email }).select("+password");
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
