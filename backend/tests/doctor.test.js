const http = require("http");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
const { loadConfig } = require("../config");
const d = require("../lib/doctor");
const { createApp } = require("../app");
const { createFakeModels } = require("./helpers/fakeDb");
const testConfig = require("./helpers/testConfig");
const { createPriceHub } = require("../lib/priceHub");
const { attachGateway } = require("../lib/wsGateway");
const { createCache } = require("../lib/cache");
const catalog = require("../data/catalog.json");

const byStatus = (rs, s) => rs.filter((r) => r.status === s);
const env = { JWT_SECRET: "k9Xv2mQpL7wZr4TnB8cYdE1fGhJ3sA6u", MONGODB_URL: "mongodb://x" };

describe("doctor: configuration", () => {
  test("a good configuration passes", () => {
    const { results, config } = d.checkConfig(env, loadConfig);
    expect(config).not.toBeNull();
    expect(byStatus(results, "fail")).toHaveLength(0);
  });
  test("a missing/weak secret is a FAIL with a fix, and no config is returned", () => {
    for (const bad of [{ MONGODB_URL: "mongodb://x" }, { ...env, JWT_SECRET: "short" }, { ...env, JWT_SECRET: "replace_with_a_unique_random_secret" }]) {
      const { results, config } = d.checkConfig(bad, loadConfig);
      expect(config).toBeNull();
      expect(results[0].status).toBe("fail");
      expect(results[0].hint).toMatch(/\.env/);
    }
  });
  test("a long secret made of one repeated character is flagged as low variety", () => {
    const { results } = d.checkConfig({ ...env, JWT_SECRET: "a".repeat(48) }, loadConfig);
    expect(results.some((r) => r.status === "warn" && /little variety/.test(r.title))).toBe(true);
  });
  test("production with localhost origins warns; rate limiting off in production fails", () => {
    const { results } = d.checkConfig({ ...env, NODE_ENV: "production", CORS_ORIGINS: "http://localhost:3000,https://app.example.com", RATE_LIMIT_DISABLED: "true" }, loadConfig);
    expect(results.some((r) => r.status === "warn" && /localhost in production/.test(r.title))).toBe(true);
    expect(results.some((r) => r.status === "fail" && /Rate limiting is OFF/.test(r.title))).toBe(true);
  });
  test("a missing Gemini key is a warning, not a failure", () => {
    const { results } = d.checkConfig(env, loadConfig);
    expect(results.some((r) => r.status === "warn" && /GEMINI_API_KEY/.test(r.title))).toBe(true);
  });
});

describe("doctor: web tokens", () => {
  const config = testConfig();
  test("the real verification rules pass every check (accepts good, rejects all 9 kinds of forged token)", () => {
    const rs = d.checkJwt(config);
    expect(byStatus(rs, "fail")).toHaveLength(0);
    expect(byStatus(rs, "pass").length).toBeGreaterThanOrEqual(10);
  });
  test("it DETECTS a verifier that accepts everything", () => {
    const rs = d.checkJwt(config, (token) => jwt.decode(token));
    const fails = byStatus(rs, "fail").map((r) => r.title);
    expect(fails.length).toBe(9);
    expect(fails.every((t) => /ACCEPTED/.test(t))).toBe(true);
  });
  test("it DETECTS a verifier that ignores expiry", () => {
    const lax = (token, c) => {
      const p = jwt.verify(token, c.jwtSecret, { algorithms: ["HS256"], issuer: c.jwtIssuer, audience: c.jwtAudience, ignoreExpiration: true });
      if (p.tokenType !== "access") throw new Error("wrong type");   // everything else is as strict as the real one
      return p;
    };
    const fails = byStatus(d.checkJwt(config, lax), "fail").map((r) => r.title);
    expect(fails).toEqual([expect.stringMatching(/expired was ACCEPTED/)]);
  });
  test("it DETECTS a verifier that does not pin the algorithm or check audience", () => {
    const sloppy = (token, c) => jwt.verify(token, c.jwtSecret, { issuer: c.jwtIssuer });   // any HMAC algorithm, any audience
    const fails = byStatus(d.checkJwt(config, sloppy), "fail").map((r) => r.title).join(" | ");
    expect(fails).toMatch(/HS384/);
    expect(fails).toMatch(/different audience/);
  });
  test("it DETECTS a verifier that rejects valid tokens", () => {
    const rs = d.checkJwt(config, () => { throw new Error("always"); });
    expect(rs[0].status).toBe("fail");
    expect(rs[0].title).toMatch(/REJECTED/);
  });
  test("an over-long token lifetime is flagged", () => {
    expect(d.checkJwt({ ...config, jwtExpiresIn: "30d" }).some((r) => r.status === "warn" && /live a long time/.test(r.title))).toBe(true);
  });
});

describe("doctor: price hub and summary", () => {
  test("the price hub self-test passes", async () => {
    const rs = await d.checkPriceHub(testConfig(), createPriceHub);
    expect(byStatus(rs, "fail")).toHaveLength(0);
  });
  test("summarize counts each status", () => {
    expect(d.summarize([d.R("pass", "a"), d.R("pass", "b"), d.R("warn", "c"), d.R("fail", "d"), d.R("info", "e")])).toEqual({ pass: 2, warn: 1, fail: 1, info: 1 });
  });
});

describe("doctor: Redis and MongoDB when they are not there", () => {
  test("Redis not configured is just information", async () => {
    const rs = await d.checkRedis(testConfig(), createCache);
    expect(rs).toHaveLength(1);
    expect(rs[0].status).toBe("info");
  });
  test("REDIS_URL set but unreachable is a FAIL with a fix (and the password is not printed)", async () => {
    const rs = await d.checkRedis({ ...testConfig(), redisUrl: "redis://:topsecret@127.0.0.1:1" }, createCache);
    expect(rs[0].status).toBe("fail");
    expect(JSON.stringify(rs)).not.toMatch(/topsecret/);
    expect(rs[0].hint).toMatch(/docker run/);
  }, 15000);
});

describe("doctor: a running server", () => {
  let server, gateway, hub, base, config;
  const boot = async (serverOverrides = {}) => {
    config = testConfig({ TICK_INTERVAL_MS: "250" });
    const serverConfig = { ...config, ...serverOverrides };
    hub = createPriceHub({ catalog, config: serverConfig });
    await hub.start();
    const app = createApp({ config: serverConfig, models: createFakeModels(), priceHub: hub, cache: createCache() });
    server = http.createServer(app);
    gateway = attachGateway({ server, config: serverConfig, hub });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  };
  afterEach(async () => {
    if (gateway) await gateway.close();
    if (hub) await hub.stop();
    if (server) await new Promise((r) => server.close(r));
    gateway = hub = server = null;
  });

  test("a healthy server passes every check (tokens, CORS, quotes, WebSocket, forged-token and bad-origin refusals)", async () => {
    await boot();
    const rs = await d.checkServer(config, base, { WebSocketImpl: WebSocket, explicit: true });
    expect(byStatus(rs, "fail").map((r) => r.title)).toEqual([]);
    expect(byStatus(rs, "pass").length).toBeGreaterThanOrEqual(12);
  }, 20000);

  test("a server with a DIFFERENT JWT secret is a clear FAIL that names the cause", async () => {
    await boot({ jwtSecret: "z".repeat(10) + "Qw8Er5Ty2Ui9Op3As6Df1Gh4Jk7L" });
    const rs = await d.checkServer(config, base, { WebSocketImpl: WebSocket, explicit: true });
    const rejected = rs.find((r) => r.status === "fail" && /REJECTS a token signed with this \.env/.test(r.title));
    expect(rejected).toBeTruthy();
    expect(rejected.hint).toMatch(/different JWT_SECRET/);
    expect(rs.some((r) => r.status === "info" && /skipped/.test(r.title))).toBe(true);   // no pointless 8 s WebSocket timeouts
  }, 20000);

  test("a server on a different issuer is detected too", async () => {
    await boot({ jwtIssuer: "some-other-api" });
    const rs = await d.checkServer(config, base, { WebSocketImpl: WebSocket, explicit: true });
    expect(rs.some((r) => r.status === "fail" && /REJECTS a token/.test(r.title))).toBe(true);
  }, 20000);

  test("a server whose CORS list lacks the front-end origin is detected", async () => {
    await boot({ corsOrigins: ["https://somewhere-else.example"], isProd: true });
    const rs = await d.checkServer(config, base, { WebSocketImpl: WebSocket, explicit: true });
    expect(rs.some((r) => r.status === "fail" && /CORS does NOT allow/.test(r.title))).toBe(true);
  }, 20000);

  test("no server running: a FAIL if you asked for a specific URL, just information otherwise", async () => {
    const dead = "http://127.0.0.1:1";
    expect((await d.checkServer(testConfig(), dead, { WebSocketImpl: WebSocket, explicit: true }))[0].status).toBe("fail");
    expect((await d.checkServer(testConfig(), dead, { WebSocketImpl: WebSocket, explicit: false }))[0].status).toBe("info");
  });

  test("a server without Redis while REDIS_URL is set here is flagged", async () => {
    await boot();
    const rs = await d.checkServer({ ...config, redisUrl: "redis://127.0.0.1:6379" }, base, { WebSocketImpl: WebSocket, explicit: true });
    expect(rs.some((r) => r.status === "warn" && /NOT using Redis/.test(r.title))).toBe(true);
  }, 20000);
});
