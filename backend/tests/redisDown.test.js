/**
 * The API must start and work when REDIS_URL is set but Redis is unreachable (fail-open).
 * Found with the doctor: the price bus waited forever to subscribe, so the server never began listening.
 * These tests need no Redis server: they point at a dead port.
 */
const { createCache } = require("../lib/cache");
const { createPriceHub } = require("../lib/priceHub");
const { createRedisPriceBus } = require("../lib/redisPriceBus");

const catalog = { ITC: 400, TCS: 3000, SBIN: 650 };
const deadRedis = () => createCache({ redisUrl: "redis://127.0.0.1:1", logger: { error() {}, info() {} }, redisOptions: { connectTimeout: 300 } }); // default retry strategy, exactly like production: it keeps retrying
const within = (promise, ms) => Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms))]);

describe("Redis unreachable at startup", () => {
  test("the price bus starts (does not hang) and the hub falls back to local ticking", async () => {
    const cache = deadRedis();
    const bus = createRedisPriceBus({ client: cache.client, logger: { info() {}, error() {} } });
    const hub = createPriceHub({ catalog, config: { tickIntervalMs: 50 }, bus, logger: { error() {} } });
    await within(hub.start(), 5000);                       // used to never resolve
    await new Promise((r) => setTimeout(r, 150));
    expect(hub.mode).toBe("local");
    const before = JSON.stringify(Object.keys(catalog).map((s) => hub.getQuote(s).price));
    await new Promise((r) => setTimeout(r, 600));
    expect(JSON.stringify(Object.keys(catalog).map((s) => hub.getQuote(s).price))).not.toBe(before);   // prices still move
    await within(hub.stop(), 5000);                        // and shutting down does not hang either
    await cache.close();
  }, 20000);

  test("the cache reports not-ready quickly instead of blocking", async () => {
    const cache = deadRedis();
    const t0 = Date.now();
    expect(await cache.ready(1000)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
    await cache.close();
  });
});
