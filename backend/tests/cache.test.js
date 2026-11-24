const { createCache } = require("../lib/cache");

describe("memory cache", () => {
  test("stores JSON values and returns null for missing keys", async () => {
    const c = createCache();
    expect(c.kind).toBe("memory");
    expect(await c.get("nope")).toBeNull();
    await c.set("a", { x: [1, 2] }, 60);
    expect(await c.get("a")).toEqual({ x: [1, 2] });
  });
  test("entries expire after their TTL", async () => {
    let t = 0;
    const c = createCache({ now: () => t });
    await c.set("a", 1, 10);
    t = 9999;
    expect(await c.get("a")).toBe(1);
    t = 10001;
    expect(await c.get("a")).toBeNull();
  });
  test("a TTL of 0 disables caching", async () => {
    const c = createCache();
    await c.set("a", 1, 0);
    expect(await c.get("a")).toBeNull();
  });
  test("wrap computes once, then serves hits", async () => {
    const c = createCache();
    const fn = jest.fn().mockResolvedValue({ v: 1 });
    expect(await c.wrap("k", 60, fn)).toEqual({ value: { v: 1 }, hit: false });
    expect(await c.wrap("k", 60, fn)).toEqual({ value: { v: 1 }, hit: true });
    expect(fn).toHaveBeenCalledTimes(1);
  });
  test("simultaneous identical work runs once (single flight)", async () => {
    const c = createCache();
    const fn = jest.fn(() => new Promise((r) => setTimeout(() => r("done"), 20)));
    const results = await Promise.all([c.wrap("k", 60, fn), c.wrap("k", 60, fn), c.wrap("k", 60, fn)]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.value === "done")).toBe(true);
  });
  test("errors are never cached and do not poison later calls", async () => {
    const c = createCache();
    const fn = jest.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue("ok");
    await expect(c.wrap("k", 60, fn)).rejects.toThrow("boom");
    expect((await c.wrap("k", 60, fn)).value).toBe("ok");
  });
  test("memory use is bounded", async () => {
    const c = createCache();
    for (let i = 0; i < 1200; i++) await c.set("k" + i, i, 60);
    expect(await c.get("k0")).toBeNull();      // oldest evicted
    expect(await c.get("k1199")).toBe(1199);
  });
});

describe("fail-open when Redis is unreachable", () => {
  test("a dead Redis never throws: get -> null, set -> no-op, wrap -> runs the real work", async () => {
    const logger = { error: jest.fn() };
    // lazyConnect: the client never connects, so every command fails the way it would during an outage
    const c = createCache({ redisUrl: "redis://127.0.0.1:1", logger, redisOptions: { lazyConnect: true } });
    expect(c.kind).toBe("redis");
    expect(c.isReady()).toBe(false);
    expect(await c.ready(50)).toBe(false);   // bounded wait, never throws
    expect(await c.get("a")).toBeNull();
    await expect(c.set("a", 1, 60)).resolves.toBeUndefined();
    const fn = jest.fn().mockResolvedValue("computed");
    expect((await c.wrap("a", 60, fn)).value).toBe("computed");
    expect(fn).toHaveBeenCalledTimes(1);
    await c.close();
  });
});
