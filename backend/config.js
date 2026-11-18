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

  if (errors.length) throw new Error("Invalid configuration:\n - " + errors.join("\n - "));

  const corsOrigins = (env.CORS_ORIGINS || "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);

  return Object.freeze({
    port: Number(env.PORT || 8000),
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
    geminiModel: (env.GEMINI_MODEL || "gemini-3.8-flash").trim(),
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
