const request = require("supertest");
const { createApp } = require("../app");
const { createFakeModels } = require("./helpers/fakeDb");
const { createCache } = require("../lib/cache");
const testConfig = require("./helpers/testConfig");

let models, config, app;
const pw = "Passw0rdXyz";
const make = (overrides = {}, extra = {}) => {
  models = createFakeModels();
  config = { ...testConfig(), ...overrides };
  app = createApp({ config, models, ...extra });
};
beforeEach(() => make());

async function signup(email = "a@b.co") {
  const s = await request(app).post("/signup").send({ email, password: pw });
  const ex = await request(app).post("/auth/handoff/exchange").send({ code: s.body.handoffCode });
  return { auth: { Authorization: `Bearer ${ex.body.token}` } };
}

describe("health", () => {
  test("reports the cache backend and price-feed role", async () => {
    const r = await request(app).get("/health");
    expect(r.body).toEqual({ ok: true, cache: "memory", prices: "local" });
  });
});

describe("health tells the truth about Redis", () => {
  test("with REDIS_URL set but Redis down it says so (not 'redis')", async () => {
    const cache = createCache({ redisUrl: "redis://127.0.0.1:1", logger: { error() {} }, redisOptions: { lazyConnect: true } });
    make({}, { cache });
    expect((await request(app).get("/health")).body.cache).toBe("redis-unavailable");
    await cache.close();
  });
});

describe("watchlist cap (a real limit now, not a label)", () => {
  test("the limit is enforced, reported, and freed by removing a stock", async () => {
    make({ maxWatchlist: 2 });
    const u = await signup();
    expect((await request(app).get("/limits").set(u.auth)).body).toEqual({ maxWatchlist: 2 });
    expect((await request(app).post("/watchlist").set(u.auth).send({ symbol: "ITC" })).status).toBe(201);
    expect((await request(app).post("/watchlist").set(u.auth).send({ symbol: "TCS" })).status).toBe(201);
    const full = await request(app).post("/watchlist").set(u.auth).send({ symbol: "SBIN" });
    expect(full.status).toBe(400);
    expect(full.body.message).toMatch(/watchlist is full \(2 stocks\)/);
    await request(app).delete("/watchlist/ITC").set(u.auth);
    expect((await request(app).post("/watchlist").set(u.auth).send({ symbol: "SBIN" })).status).toBe(201);
  });
  test("the cap is per user", async () => {
    make({ maxWatchlist: 1 });
    const a = await signup("a@x.co"), b = await signup("b@x.co");
    await request(app).post("/watchlist").set(a.auth).send({ symbol: "ITC" });
    expect((await request(app).post("/watchlist").set(b.auth).send({ symbol: "ITC" })).status).toBe(201);
  });
  test("the default is 50 and MAX_WATCHLIST is clamped to a sane range", () => {
    const { loadConfig } = require("../config");
    const ok = { JWT_SECRET: "a".repeat(40), MONGODB_URL: "mongodb://x" };
    expect(loadConfig(ok).maxWatchlist).toBe(50);
    expect(loadConfig({ ...ok, MAX_WATCHLIST: "75" }).maxWatchlist).toBe(75);
    expect(loadConfig({ ...ok, MAX_WATCHLIST: "100000" }).maxWatchlist).toBe(200);
    expect(loadConfig({ ...ok, MAX_WATCHLIST: "-5" }).maxWatchlist).toBe(50);
  });
});

describe("GET /quotes", () => {
  test("requires sign-in", async () => {
    expect((await request(app).get("/quotes?symbols=ITC")).status).toBe(401);
  });
  test("returns hub quotes, ignoring unknown/invalid symbols and duplicates", async () => {
    const u = await signup();
    const r = await request(app).get("/quotes?symbols=itc,TCS,ITC,FAKECO,bad%20sym").set(u.auth);
    expect(r.status).toBe(200);
    expect(r.body.source).toBe("simulated");
    expect(r.body.quotes.map((q) => q.symbol).sort()).toEqual(["ITC", "TCS"]);
    expect(r.body.quotes[0]).toEqual(expect.objectContaining({ price: expect.any(Number), change: expect.any(Number), changePercent: expect.any(Number), prevClose: expect.any(Number) }));
  });
  test("validates the request size", async () => {
    const u = await signup();
    expect((await request(app).get("/quotes").set(u.auth)).status).toBe(400);
    expect((await request(app).get("/quotes?symbols=").set(u.auth)).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => "S" + i).join(",");
    expect((await request(app).get("/quotes?symbols=" + many).set(u.auth)).status).toBe(400);
  });
  test("polling /quotes does not use up the general rate limit", async () => {
    make({ rateLimitEnabled: true });
    const u = await signup();
    for (let i = 0; i < 320; i++) await request(app).get("/quotes?symbols=ITC").set(u.auth);
    expect((await request(app).get("/verify").set(u.auth)).status).toBe(200);   // general limit (300) untouched by /quotes
  }, 30000);
});

describe("order price check uses the live price", () => {
  const hubAt = (price) => ({ getQuote: () => ({ price }), getQuotes: () => [], has: () => true, subscribe: () => () => {}, mode: "local" });
  const order = (u, price) => request(app).post("/newOrder").set(u.auth).send({ name: "ITC", qty: 1, price, mode: "BUY" });

  test("with the default hub the reference is the catalog price", async () => {
    const u = await signup();
    expect((await order(u, 407)).status).toBe(201);
  });
  test("when the live price is far from the catalog, the band follows the LIVE price", async () => {
    make({}, { priceHub: hubAt(1000) });
    const u = await signup();
    const low = await order(u, 407);                  // fine against the catalog, wrong against the live price
    expect(low.status).toBe(400);
    expect(low.body.message).toMatch(/outside the allowed range/);
    expect((await order(u, 1000)).status).toBe(201);
  });
});

describe("AI summary cache", () => {
  const history = [{ date: "2024-01-01", close: 100 }, { date: "2025-01-01", close: 125 }, { date: "2025-06-01", close: 110 }];
  const good = () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "## Brief\nok" }] } }] }) });
  const ask = (u, body = {}) => request(app).post("/ai/insights").set(u.auth).send({ symbol: "TCS", history, ...body });
  afterEach(() => { delete global.fetch; });

  test("an identical request is served from cache (no second Gemini call)", async () => {
    global.fetch = jest.fn().mockResolvedValue(good());
    const u = await signup();
    const first = await ask(u);
    const second = await ask(u);
    expect(first.status).toBe(200);
    expect(first.headers["x-cache"]).toBe("MISS");
    expect(second.headers["x-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test("it is shared between users (the summary is about the stock, not the person)", async () => {
    global.fetch = jest.fn().mockResolvedValue(good());
    const a = await signup("a@x.co"), b = await signup("b@x.co");
    await ask(a);
    expect((await ask(b)).headers["x-cache"]).toBe("HIT");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test("different symbol, data, or data source gives a fresh summary", async () => {
    global.fetch = jest.fn().mockResolvedValue(good());
    const u = await signup();
    await ask(u);
    await ask(u, { symbol: "INFY" });
    await ask(u, { dataSource: "market" });
    await ask(u, { history: [...history.slice(0, 2), { date: "2025-06-01", close: 90 }] });
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });
  test("failures and empty answers are never cached", async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ candidates: [] }) })
      .mockResolvedValue(good());
    const u = await signup();
    expect((await ask(u)).status).toBe(502);
    expect((await ask(u)).status).toBe(502);
    const ok = await ask(u);
    expect(ok.status).toBe(200);
    expect(ok.headers["x-cache"]).toBe("MISS");
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
  test("three simultaneous identical requests make ONE Gemini call", async () => {
    global.fetch = jest.fn(() => new Promise((r) => setTimeout(() => r(good()), 40)));
    const u = await signup();
    const rs = await Promise.all([ask(u), ask(u), ask(u)]);
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test("AI_CACHE_TTL_SECONDS=0 turns caching off", async () => {
    make({ aiCacheTtlSeconds: 0 });
    global.fetch = jest.fn().mockResolvedValue(good());
    const u = await signup();
    await ask(u); await ask(u);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
