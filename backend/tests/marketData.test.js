const { parseYahoo, parseTwelveData, createMarketData } = require("../lib/marketData");
const { HttpError } = require("../lib/HttpError");
const { createCache } = require("../lib/cache");

// Shapes follow the providers' documented JSON responses.
const yahooOk = (closes, start = 1700000000) => ({
  chart: { error: null, result: [{ timestamp: closes.map((_, i) => start + i * 86400), indicators: { quote: [{ close: closes }] } }] },
});

describe("Yahoo parser", () => {
  test("maps timestamps to ISO dates and rounds closes", () => {
    const pts = parseYahoo(yahooOk([3200.456, 3210.1]));
    expect(pts).toEqual([{ date: "2023-11-14", close: 3200.46 }, { date: "2023-11-15", close: 3210.1 }]);
  });
  test("skips null / zero / non-numeric closes (market holidays)", () => {
    expect(parseYahoo(yahooOk([100, null, 0, "x", 101]))).toHaveLength(2);
  });
  test("unknown symbol -> 404", () => {
    const e = (() => { try { parseYahoo({ chart: { result: null, error: { code: "Not Found" } } }); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(404);
  });
  test("empty or garbage payloads produce no points instead of crashing", () => {
    expect(parseYahoo({})).toEqual([]);
    expect(parseYahoo(null)).toEqual([]);
  });
});

describe("Twelve Data parser", () => {
  test("sorts oldest-first and converts string prices", () => {
    const pts = parseTwelveData({ status: "ok", values: [{ datetime: "2025-05-02", close: "3200.10" }, { datetime: "2025-05-01", close: "3194.80" }] });
    expect(pts).toEqual([{ date: "2025-05-01", close: 3194.8 }, { date: "2025-05-02", close: 3200.1 }]);
  });
  test("maps provider errors (not found -> 404, rate limit -> 503)", () => {
    const status = (code) => { try { parseTwelveData({ status: "error", code }); } catch (e) { return e.status; } };
    expect(status(400)).toBe(404);
    expect(status(429)).toBe(503);
  });
});

describe("market data service", () => {
  const cfg = { marketDataProvider: "yahoo" };
  const okFetch = () => jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => yahooOk([100, 101, 102]) });

  test("requests the NSE symbol with the right range and returns real points", async () => {
    const f = okFetch();
    const md = createMarketData({ config: cfg, fetchImpl: f });
    const r = await md.getHistory("TCS", 5);
    expect(r).toMatchObject({ symbol: "TCS", source: "yahoo", currency: "INR" });
    expect(r.points).toHaveLength(3);
    expect(f.mock.calls[0][0]).toContain("TCS.NS");
    expect(f.mock.calls[0][0]).toContain("range=5y");
  });
  test("encodes symbols such as M&M", async () => {
    const f = okFetch();
    await createMarketData({ config: cfg, fetchImpl: f }).getHistory("M&M", 1);
    expect(f.mock.calls[0][0]).toContain("M%26M.NS");
  });
  test("caches results, so repeated requests do not hit the provider", async () => {
    const f = okFetch();
    const md = createMarketData({ config: cfg, fetchImpl: f });
    await md.getHistory("TCS", 1);
    await md.getHistory("TCS", 1);
    expect(f).toHaveBeenCalledTimes(1);
  });
  test("simultaneous identical requests share a single upstream call", async () => {
    const f = okFetch();
    const md = createMarketData({ config: cfg, fetchImpl: f });
    await Promise.all([md.getHistory("TCS", 2), md.getHistory("TCS", 2), md.getHistory("TCS", 2)]);
    expect(f).toHaveBeenCalledTimes(1);
  });
  test("cache expires after 6 hours", async () => {
    let t = 0;
    const f = okFetch();
    const md = createMarketData({ config: cfg, fetchImpl: f, cache: createCache({ now: () => t }) });
    await md.getHistory("TCS", 1);
    t = 6 * 60 * 60 * 1000 + 1;
    await md.getHistory("TCS", 1);
    expect(f).toHaveBeenCalledTimes(2);
  });
  test("failures are not cached and surface as 502", async () => {
    const f = jest.fn().mockRejectedValueOnce(new Error("network down")).mockResolvedValue({ ok: true, status: 200, json: async () => yahooOk([100, 101]) });
    const md = createMarketData({ config: cfg, fetchImpl: f });
    await expect(md.getHistory("TCS", 1)).rejects.toMatchObject({ status: 502 });
    await expect(md.getHistory("TCS", 1)).resolves.toBeTruthy();
  });
  test("too little data is a 404, bad range is a 400, unknown provider is a 503", async () => {
    const one = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => yahooOk([100]) });
    await expect(createMarketData({ config: cfg, fetchImpl: one }).getHistory("TCS", 1)).rejects.toMatchObject({ status: 404 });
    await expect(createMarketData({ config: cfg, fetchImpl: okFetch() }).getHistory("TCS", 3)).rejects.toMatchObject({ status: 400 });
    await expect(createMarketData({ config: { marketDataProvider: "none" }, fetchImpl: okFetch() }).getHistory("TCS", 1)).rejects.toMatchObject({ status: 503 });
  });
});
