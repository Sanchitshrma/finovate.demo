/**
 * Central, validated configuration. The server refuses to start when something
 * security-critical is missing or obviously unsafe (for example a placeholder JWT secret).
 */
const KNOWN_WEAK_SECRETS = new Set([
  "replace_with_a_unique_random_secret", // the .env.example placeholder
  "super-secret-dev-token",
  "your_jwt_secret",
  "secret",
  "changeme",
]);

function loadConfig(env = process.env) {
  const errors = [];

  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    errors.push("JWT_SECRET is required. Generate one with: openssl rand -hex 32");
  } else if (jwtSecret.length < 32 || KNOWN_WEAK_SECRETS.has(jwtSecret)) {
    errors.push("JWT_SECRET is too weak or is a placeholder. Use at least 32 random characters (openssl rand -hex 32).");
  }
  if (!env.MONGODB_URL) errors.push("MONGODB_URL is required. Add it to backend/.env before starting the API.");

  const marketDataProvider = (env.MARKET_DATA_PROVIDER || "yahoo").toLowerCase();
  if (!["yahoo", "twelvedata", "none"].includes(marketDataProvider)) {
    errors.push("MARKET_DATA_PROVIDER must be yahoo, twelvedata or none.");
  }
  if (marketDataProvider === "twelvedata" && !env.TWELVE_DATA_API_KEY) {
    errors.push("TWELVE_DATA_API_KEY is required when MARKET_DATA_PROVIDER=twelvedata.");
  }

  if (errors.length) throw new Error("Invalid configuration:\n - " + errors.join("\n - "));

  const corsOrigins = (env.CORS_ORIGINS || "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);

  return Object.freeze({
    isProd: env.NODE_ENV === "production",
    port: (() => {
  const value = env.PORT;
  const parsed = value ? Number(value) : 10000;

  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= 65536) {
    throw new Error(`Invalid PORT environment variable: ${value}`);
  }

  return parsed;
})(),
    mongoUrl: env.MONGODB_URL,
    jwtSecret,
    jwtIssuer: env.JWT_ISSUER || "finovate-api",
    jwtAudience: env.JWT_AUDIENCE || "finovate-dashboard",
    jwtExpiresIn: env.JWT_EXPIRES_IN || "1h",
    handoffTtlSeconds: Math.min(Math.max(Number(env.AUTH_HANDOFF_TTL_SECONDS || 60), 30), 300),
    bcryptRounds: Number(env.BCRYPT_ROUNDS) || 12,
    corsOrigins,
    enableSampleData: env.ENABLE_SAMPLE_DATA === "true",
    geminiApiKey: (env.GEMINI_API_KEY || env.GOOGLE_GEMINI_API_KEY || "").trim(),
    // Real price history for the AI Insights chart. "none" keeps the dashboard on its simulated data.
    marketDataProvider,
    twelveDataApiKey: env.TWELVE_DATA_API_KEY || "",
    // Max time to wait for Gemini, in milliseconds. 0 means no limit from this server
    // (your host's own request limit, e.g. Render's 100 s, still applies).
    aiTimeoutMs: env.AI_TIMEOUT_MS === undefined || env.AI_TIMEOUT_MS === "" ? 120000 : Math.max(0, Number(env.AI_TIMEOUT_MS) || 0),
    // Optional Redis. Without it everything still works (in-memory cache, per-process rate limits).
    redisUrl: (env.REDIS_URL || "").trim(),
    // Real cap on a user's watchlist (the dashboard shows it as "n / max tracked").
    maxWatchlist: Number(env.MAX_WATCHLIST) > 0 ? Math.min(Math.floor(Number(env.MAX_WATCHLIST)), 200) : 50,
    // How often the simulated price feed ticks, in milliseconds.
    // How far (in %) the simulated price may drift from its reference price. Lower = closer to the reference.
    simMaxDeviationPct: Number(env.SIM_MAX_DEVIATION_PCT) > 0 ? Math.min(Number(env.SIM_MAX_DEVIATION_PCT), 10) : 10,
    tickIntervalMs: Math.max(250, Number(env.TICK_INTERVAL_MS) || 1000),
    wsMaxConnectionsPerUser: Math.max(1, Number(env.WS_MAX_CONNECTIONS_PER_USER) || 5),
    aiCacheTtlSeconds: Number(env.AI_CACHE_TTL_SECONDS) >= 0 && env.AI_CACHE_TTL_SECONDS !== undefined && env.AI_CACHE_TTL_SECONDS !== "" ? Number(env.AI_CACHE_TTL_SECONDS) : 12 * 3600,
    historyCacheTtlSeconds: Number(env.HISTORY_CACHE_TTL_SECONDS) || 6 * 3600,
    startingBalance: Number(env.STARTING_BALANCE) || 50000,
    // The client supplies the order price, so it must stay near a server-side reference price.
    // Set PRICE_CHECK=off if you plug in a live market-data feed whose prices differ from the demo catalog.
    priceCheckEnabled: env.PRICE_CHECK !== "off",
    priceTolerancePct: Number(env.PRICE_TOLERANCE_PCT) || 25,
    trustProxy: env.TRUST_PROXY === undefined ? 1 : Number(env.TRUST_PROXY) || env.TRUST_PROXY,
    rateLimitEnabled: env.RATE_LIMIT_DISABLED !== "true",
  });
}

module.exports = { loadConfig };
