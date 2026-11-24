/**
 * Runs against a REAL Redis. Skipped unless REDIS_TEST_URL is set, e.g.
 *   docker run -p 6379:6379 redis      then      REDIS_TEST_URL=redis://127.0.0.1:6379 npm test
 */
const request = require("supertest");
const Redis = require("ioredis");
const { createApp } = require("../app");
const { createCache } = require("../lib/cache");
const { createPriceHub } = require("../lib/priceHub");
const { createRedisPriceBus } = require("../lib/redisPriceBus");
const { createFakeModels } = require("./helpers/fakeDb");
const testConfig = require("./helpers/testConfig");

const URL = process.env.REDIS_TEST_URL;
const suite = URL ? describe : describe.skip;

const catalog = { ITC: 400, TCS: 3000, SBIN: 650, LT: 3200 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await wait(50); } return false; };

suite("Redis integration", () => {
  let admin; const opened = [];
  const openCache = async () => { const c = createCache({ redisUrl: URL }); opened.push(c); expect(await c.ready(3000)).toBe(true); return c; };
  beforeAll(async () => { admin = new Redis(URL); });
  beforeEach(async () => { await admin.flushdb(); });
  afterEach(async () => { while (opened.length) await opened.pop().close(); });
  afterAll(async () => { await admin.quit(); });

  describe("cache", () => {
    test("values are namespaced, expire, and are shared between two servers", async () => {
      const a = await openCache(), b = await openCache();
      await a.set("greeting", { hi: "there" }, 60);
      expect(await b.get("greeting")).toEqual({ hi: "there" });
      expect(await admin.keys("*")).toEqual(["finovate:v1:greeting"]);
      expect(await admin.ttl("finovate:v1:greeting")).toBeGreaterThan(0);
      await a.del("greeting");
      expect(await b.get("greeting")).toBeNull();
    });
    test("wrap hits across servers", async () => {
      const a = await openCache(), b = await openCache();
      const fn = jest.fn().mockResolvedValue({ n: 1 });
      expect((await a.wrap("k", 60, fn)).hit).toBe(false);
      expect((await b.wrap("k", 60, fn)).hit).toBe(true);
      expect(fn).toHaveBeenCalledTimes(1);
    });
    test("a cached value survives a 'restart' (new client, same Redis)", async () => {
      const a = await openCache();
      await a.set("persist", [1, 2, 3], 60);
      await a.close();
      const b = await openCache();
      expect(await b.get("persist")).toEqual([1, 2, 3]);
    });
  });

  describe("two API servers sharing Redis", () => {
    const boot = async (overrides = {}) => {
      const cache = await openCache();
      const models = createFakeModels();
      const config = { ...testConfig(), ...overrides };
      return { cache, models, app: createApp({ config, models, cache }) };
    };

    test("rate-limit counters are shared: failed logins on server A count against server B", async () => {
      const A = await boot({ rateLimitEnabled: true }), B = await boot({ rateLimitEnabled: true });
      for (let i = 0; i < 10; i++) await request(A.app).post("/login").send({ email: "x@y.co", password: "WrongPass999" });
      const blocked = await request(B.app).post("/login").send({ email: "x@y.co", password: "WrongPass999" });
      expect(blocked.status).toBe(429);
      expect((await admin.keys("finovate:v1:rl:login:*")).length).toBeGreaterThan(0);
    });
    test("rate-limit counters survive a restart of the server", async () => {
      const A = await boot({ rateLimitEnabled: true });
      for (let i = 0; i < 10; i++) await request(A.app).post("/login").send({ email: "x@y.co", password: "WrongPass999" });
      const A2 = await boot({ rateLimitEnabled: true });             // "restarted" server, same Redis
      expect((await request(A2.app).post("/login").send({ email: "x@y.co", password: "WrongPass999" })).status).toBe(429);
    });
    test("AI summaries cached by server A are HITs on server B (one Gemini call in total)", async () => {
      const A = await boot(), B = await boot();
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "shared" }] } }] }) });
      const mk = async (s, email) => {
        const su = await request(s.app).post("/signup").send({ email, password: "Passw0rdXyz" });
        const ex = await request(s.app).post("/auth/handoff/exchange").send({ code: su.body.handoffCode });
        return { Authorization: `Bearer ${ex.body.token}` };
      };
      const history = [{ date: "2024-01-01", close: 100 }, { date: "2025-01-01", close: 125 }];
      const ra = await request(A.app).post("/ai/insights").set(await mk(A, "a@x.co")).send({ symbol: "TCS", history });
      const rb = await request(B.app).post("/ai/insights").set(await mk(B, "b@x.co")).send({ symbol: "TCS", history });
      expect([ra.headers["x-cache"], rb.headers["x-cache"]]).toEqual(["MISS", "HIT"]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      delete global.fetch;
    });
    test("market history is cached in Redis", async () => {
      const { createMarketData } = require("../lib/marketData");
      const cache = await openCache();
      const f = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ chart: { error: null, result: [{ timestamp: [1700000000, 1700086400], indicators: { quote: [{ close: [100, 101] }] } }] } }) });
      const md = createMarketData({ config: { marketDataProvider: "yahoo" }, fetchImpl: f, cache });
      await md.getHistory("TCS", 1);
      const md2 = createMarketData({ config: { marketDataProvider: "yahoo" }, fetchImpl: f, cache: await openCache() });
      await md2.getHistory("TCS", 1);
      expect(f).toHaveBeenCalledTimes(1);
      expect((await admin.keys("finovate:v1:hist:*")).length).toBe(1);
    });
  });

  describe("shared price feed (leader election)", () => {
    const config = { tickIntervalMs: 100 };
    const node = async (id) => {
      const cache = await openCache();
      const bus = createRedisPriceBus({ client: cache.client, instanceId: id, logger: { info() {}, error() {} } });
      const hub = createPriceHub({ catalog, config, bus, logger: { error() {} } });
      await hub.start();
      return { id, hub, bus, cache };
    };
    const stopAll = async (...nodes) => { for (const n of nodes) await n.hub.stop().catch(() => {}); };

    test("exactly one server leads, the others follow, and all servers show identical prices", async () => {
      const a = await node("A"), b = await node("B"), c = await node("C");
      await wait(300);
      const modes = [a, b, c].map((n) => n.hub.mode).sort();
      expect(modes).toEqual(["follower", "follower", "leader"]);
      await wait(1200);                                              // ticks flow
      // Followers are only ever a network hop behind the leader, so at any instant a tick can be in flight.
      // What must hold is that they CONVERGE on the leader's prices (not that they are equal at a random moment).
      const agree = () => Object.keys(catalog).every((s) => b.hub.getQuote(s).price === a.hub.getQuote(s).price && c.hub.getQuote(s).price === a.hub.getQuote(s).price);
      expect(await until(agree, 3000)).toBe(true);
      expect(Object.keys(catalog).some((s) => a.hub.getQuote(s).price !== catalog[s])).toBe(true); // and they actually moved
      await stopAll(a, b, c);
    }, 15000);

    test("a server that starts late loads the current prices immediately", async () => {
      const a = await node("A");
      await wait(1000);
      const late = await node("LATE");
      const moved = Object.keys(catalog).filter((s) => a.hub.getQuote(s).price !== catalog[s]);
      expect(moved.length).toBeGreaterThan(0);
      for (const s of moved) expect(late.hub.getQuote(s).price).not.toBe(catalog[s]);  // not reset to the reference
      await stopAll(a, late);
    }, 15000);

    test("when the leader goes away another server takes over and prices keep moving", async () => {
      const a = await node("A"), b = await node("B");
      await wait(300);
      const leader = a.hub.mode === "leader" ? a : b;
      const other = leader === a ? b : a;
      await leader.hub.stop();                                       // leader resigns (graceful shutdown)
      expect(await until(() => other.hub.mode === "leader", 8000)).toBe(true);
      const before = JSON.stringify(Object.keys(catalog).map((s) => other.hub.getQuote(s).price));
      await wait(800);
      expect(JSON.stringify(Object.keys(catalog).map((s) => other.hub.getQuote(s).price))).not.toBe(before);
      await stopAll(other);
    }, 20000);

    test("a leader that loses its connection (a crash) is replaced when its lease expires", async () => {
      const a = await node("A"), b = await node("B");
      await wait(300);
      const leader = a.hub.mode === "leader" ? a : b;
      const other = leader === a ? b : a;
      leader.cache.client.disconnect();                              // no graceful resign: the lease just stops being renewed
      expect(await until(() => other.hub.mode === "leader", 10000)).toBe(true);
      expect(await until(() => leader.hub.mode === "local", 3000)).toBe(true);   // the cut-off server keeps working on its own
      await stopAll(a, b);
    }, 25000);

    test("if Redis goes away the server keeps ticking locally, and leads again when Redis returns", async () => {
      const a = await node("A");
      await wait(300);
      expect(a.hub.mode).toBe("leader");
      a.cache.client.disconnect();                                   // Redis "dies" from this server's point of view
      expect(await until(() => a.hub.mode === "local", 4000)).toBe(true);
      const before = JSON.stringify(Object.keys(catalog).map((s) => a.hub.getQuote(s).price));
      await wait(800);
      expect(JSON.stringify(Object.keys(catalog).map((s) => a.hub.getQuote(s).price))).not.toBe(before); // prices never froze
      a.cache.client.connect();                                      // Redis "returns"
      expect(await until(() => a.hub.mode === "leader", 12000)).toBe(true);
      await stopAll(a);
    }, 30000);
  });
});
