const { loadConfig } = require("../config");

const ok = { JWT_SECRET: "a".repeat(40), MONGODB_URL: "mongodb://x" };

test("refuses to start without JWT_SECRET", () => {
  expect(() => loadConfig({ MONGODB_URL: "mongodb://x" })).toThrow(/JWT_SECRET is required/);
});
test("refuses a short secret", () => {
  expect(() => loadConfig({ ...ok, JWT_SECRET: "short" })).toThrow(/too weak/);
});
test("refuses the .env.example placeholder (it used to be accepted as a real secret)", () => {
  expect(() => loadConfig({ ...ok, JWT_SECRET: "replace_with_a_unique_random_secret" })).toThrow(/placeholder/);
});
test("refuses other well-known weak secrets", () => {
  expect(() => loadConfig({ ...ok, JWT_SECRET: "super-secret-dev-token" })).toThrow(/too weak/);
});
test("requires MONGODB_URL", () => {
  expect(() => loadConfig({ JWT_SECRET: ok.JWT_SECRET })).toThrow(/MONGODB_URL/);
});
test("valid config is frozen and keeps the existing defaults", () => {
  const c = loadConfig(ok);
  expect(Object.isFrozen(c)).toBe(true);
  expect(c.corsOrigins).toEqual(["http://localhost:3000", "http://localhost:3001"]);
  expect(c.jwtExpiresIn).toBe("1h");
  expect(c.jwtIssuer).toBe("finovate-api");
  expect(c.bcryptRounds).toBe(12);
  expect(c.enableSampleData).toBe(false);
  expect(c.trustProxy).toBe(1);
  expect(c.priceCheckEnabled).toBe(true);
});
test("handoff TTL is clamped to 30-300 seconds", () => {
  expect(loadConfig({ ...ok, AUTH_HANDOFF_TTL_SECONDS: "5" }).handoffTtlSeconds).toBe(30);
  expect(loadConfig({ ...ok, AUTH_HANDOFF_TTL_SECONDS: "9999" }).handoffTtlSeconds).toBe(300);
});
test("trailing slashes are stripped from CORS origins; price check can be turned off", () => {
  const c = loadConfig({ ...ok, CORS_ORIGINS: "https://a.com/, https://b.com", PRICE_CHECK: "off" });
  expect(c.corsOrigins).toEqual(["https://a.com", "https://b.com"]);
  expect(c.priceCheckEnabled).toBe(false);
});

test("market data defaults to yahoo; twelvedata needs a key; unknown providers are refused", () => {
  expect(loadConfig(ok).marketDataProvider).toBe("yahoo");
  expect(() => loadConfig({ ...ok, MARKET_DATA_PROVIDER: "twelvedata" })).toThrow(/TWELVE_DATA_API_KEY/);
  expect(loadConfig({ ...ok, MARKET_DATA_PROVIDER: "twelvedata", TWELVE_DATA_API_KEY: "k" }).marketDataProvider).toBe("twelvedata");
  expect(() => loadConfig({ ...ok, MARKET_DATA_PROVIDER: "bogus" })).toThrow(/MARKET_DATA_PROVIDER/);
});
test("AI timeout defaults to 120 s, is configurable, and 0 means no limit", () => {
  expect(loadConfig(ok).aiTimeoutMs).toBe(120000);
  expect(loadConfig({ ...ok, AI_TIMEOUT_MS: "300000" }).aiTimeoutMs).toBe(300000);
  expect(loadConfig({ ...ok, AI_TIMEOUT_MS: "0" }).aiTimeoutMs).toBe(0);
});

test("SIM_MAX_DEVIATION_PCT defaults to 10 and is clamped to 0-10", () => {
  expect(loadConfig(ok).simMaxDeviationPct).toBe(10);
  expect(loadConfig({ ...ok, SIM_MAX_DEVIATION_PCT: "2" }).simMaxDeviationPct).toBe(2);
  expect(loadConfig({ ...ok, SIM_MAX_DEVIATION_PCT: "50" }).simMaxDeviationPct).toBe(10);
  expect(loadConfig({ ...ok, SIM_MAX_DEVIATION_PCT: "-1" }).simMaxDeviationPct).toBe(10);
});
