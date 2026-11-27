const { createPriceHub } = require("../lib/priceHub");

const catalog = { ITC: 400, TCS: 3000, SBIN: 650 };
const config = { tickIntervalMs: 1000 };
// deterministic pseudo-random sequence
const seeded = (seed = 1) => () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

describe("price hub", () => {
  test("starts every stock at its reference price", () => {
    const hub = createPriceHub({ catalog, config, rng: seeded() });
    expect(hub.size).toBe(3);
    expect(hub.getQuote("ITC")).toMatchObject({ symbol: "ITC", price: 400, prevClose: 400, change: 0, changePercent: 0 });
    expect(hub.getQuote("NOPE")).toBeNull();
    expect(hub.has("TCS")).toBe(true);
  });
  test("prices move, with consistent change figures, and only some stocks tick each time", async () => {
    const hub = createPriceHub({ catalog, config, rng: seeded(7) });
    const seen = [];
    hub.subscribe((changed) => seen.push(changed));
    for (let i = 0; i < 30; i++) await hub.tick();
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.some((c) => c.length < 3)).toBe(true);
    for (const q of seen.flat()) {
      expect(q.change).toBeCloseTo(q.price - q.prevClose, 2);
      expect(q.changePercent).toBeCloseTo((q.change / q.prevClose) * 100, 1);
    }
  });
  test("prices stay within +/-10% of the reference no matter how long it runs (so orders always pass the price band)", async () => {
    const hub = createPriceHub({ catalog, config, rng: seeded(3) });
    for (let i = 0; i < 20000; i++) await hub.tick();
    for (const s of Object.keys(catalog)) {
      const p = hub.getQuote(s).price;
      expect(p).toBeGreaterThanOrEqual(catalog[s] * 0.9 - 0.01);
      expect(p).toBeLessThanOrEqual(catalog[s] * 1.1 + 0.01);
    }
  });
  test("the maximum drift is configurable (SIM_MAX_DEVIATION_PCT), so prices can be kept close to the reference", async () => {
    const hub = createPriceHub({ catalog, config: { ...config, simMaxDeviationPct: 2 }, rng: seeded(21) });
    let moved = false;
    for (let i = 0; i < 20000; i++) {
      await hub.tick();
      for (const s of Object.keys(catalog)) {
        const p = hub.getQuote(s).price;
        expect(p).toBeGreaterThanOrEqual(catalog[s] * 0.98 - 0.01);
        expect(p).toBeLessThanOrEqual(catalog[s] * 1.02 + 0.01);
        if (p !== catalog[s]) moved = true;
      }
    }
    expect(moved).toBe(true);
  });
  test("subscribers can unsubscribe, and a failing subscriber cannot stop the feed", async () => {
    const logger = { error: jest.fn() };
    const hub = createPriceHub({ catalog, config, rng: seeded(5), logger });
    const ok = jest.fn();
    hub.subscribe(() => { throw new Error("bad listener"); });
    const off = hub.subscribe(ok);
    for (let i = 0; i < 10; i++) await hub.tick();
    expect(ok).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
    off();
    ok.mockClear();
    for (let i = 0; i < 10; i++) await hub.tick();
    expect(ok).not.toHaveBeenCalled();
  });
  test("getQuotes skips unknown symbols", () => {
    const hub = createPriceHub({ catalog, config });
    expect(hub.getQuotes(["ITC", "NOPE", "SBIN"]).map((q) => q.symbol)).toEqual(["ITC", "SBIN"]);
  });
  test("with a bus, a follower does not generate prices but applies the leader's", async () => {
    let handlers;
    const bus = { start: async (h) => { handlers = h; }, publish: jest.fn().mockResolvedValue(), stop: async () => {} };
    const hub = createPriceHub({ catalog, config, rng: seeded(9), bus });
    await hub.start();
    expect(hub.mode).toBe("follower");
    for (let i = 0; i < 10; i++) await hub.tick();
    expect(hub.getQuote("ITC").price).toBe(400);          // follower stayed put
    expect(bus.publish).not.toHaveBeenCalled();
    const got = [];
    hub.subscribe((c) => got.push(c));
    handlers.onTick([{ symbol: "ITC", price: 412.5, prevClose: 400, change: 12.5, changePercent: 3.13, ts: 1 }, { symbol: "ZZZ", price: 1 }]);
    expect(hub.getQuote("ITC").price).toBe(412.5);
    expect(got).toHaveLength(1);
    expect(got[0].map((q) => q.symbol)).toEqual(["ITC"]);  // unknown symbols ignored
    handlers.onRole("leader");
    expect(hub.mode).toBe("leader");
    for (let i = 0; i < 20; i++) await hub.tick();
    expect(bus.publish).toHaveBeenCalled();
    await hub.stop();
  });
});
