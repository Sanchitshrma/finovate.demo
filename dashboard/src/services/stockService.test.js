import { getHistoricalDaily, getMarketHistory, getStockPrice, getBasePrice, clearPriceCache } from "./stockService";
import api from "../utils/axios";

jest.mock("../utils/axios", () => ({ __esModule: true, default: { get: jest.fn() } }));

const dayMs = 24 * 3600 * 1000;

describe("simulated history (fallback)", () => {
  test("runs up to today (the old version stopped years earlier)", async () => {
    const h = await getHistoricalDaily("TCS", 5);
    const last = h[h.length - 1].date;
    expect(Math.abs(Date.now() - last.getTime())).toBeLessThan(4 * dayMs); // last weekday
    expect(h[0].date.getTime()).toBeGreaterThan(Date.now() - 5.05 * 365 * dayMs);
  });
  test("contains weekdays only and roughly 252 bars per year", async () => {
    const h = await getHistoricalDaily("TCS", 1);
    expect(h.every((p) => p.date.getDay() !== 0 && p.date.getDay() !== 6)).toBe(true);
    expect(h.length).toBeGreaterThan(245);
    expect(h.length).toBeLessThan(265);
  });
  test("ends at the same reference price the watchlist uses", async () => {
    for (const years of [0.5, 1, 2, 5]) {
      const h = await getHistoricalDaily("TCS", years);
      expect(h[h.length - 1].close).toBeCloseTo(getBasePrice("TCS"), 1);
    }
  });
  test("is deterministic and the shorter ranges are slices of the longer one", async () => {
    const a = await getHistoricalDaily("INFY", 5);
    const b = await getHistoricalDaily("INFY", 5);
    expect(a.map((p) => p.close)).toEqual(b.map((p) => p.close));
    const y1 = await getHistoricalDaily("INFY", 1);
    expect(a.slice(-y1.length).map((p) => p.close)).toEqual(y1.map((p) => p.close));
  });
  test("is a random walk, not a repeating wave", async () => {
    const h = await getHistoricalDaily("TCS", 5);
    const r = h.slice(1).map((p, i) => Math.log(p.close / h[i].close));
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    const dev = (x) => x - mean;
    const lag = (k) => r.slice(k).reduce((a, x, i) => a + dev(x) * dev(r[i]), 0) / r.reduce((a, x) => a + dev(x) ** 2, 0);
    // a sine-driven series has strong autocorrelation at some lag; a random walk stays near zero
    for (const k of [1, 5, 13, 26, 52, 100]) expect(Math.abs(lag(k))).toBeLessThan(0.12);
    expect(h.every((p) => p.close > 0)).toBe(true);
  });
  test("different symbols get different paths", async () => {
    const a = await getHistoricalDaily("TCS", 1);
    const b = await getHistoricalDaily("INFY", 1);
    const norm = (h) => h.map((p) => p.close / h[0].close);
    expect(norm(a)).not.toEqual(norm(b));
  });
});

describe("real market history", () => {
  beforeEach(() => api.get.mockReset());

  test("maps backend points to dates and marks them as real", async () => {
    api.get.mockResolvedValue({ data: { source: "yahoo", points: [{ date: "2025-05-01", close: 3194.8 }, { date: "2025-05-02", close: 3200 }] } });
    const r = await getMarketHistory("tcs", 5);
    expect(api.get).toHaveBeenCalledWith("/market/history", { params: { symbol: "TCS", years: 5 } });
    expect(r.isSimulated).toBe(false);
    expect(r.source).toBe("yahoo");
    expect(r.points[0].date.toISOString().slice(0, 10)).toBe("2025-05-01");
  });
  test("falls back to labelled simulation, with the reason, when the backend cannot help", async () => {
    api.get.mockRejectedValue({ response: { data: { message: "Market data provider is unavailable." } } });
    const r = await getMarketHistory("TCS", 1);
    expect(r.isSimulated).toBe(true);
    expect(r.source).toBe("simulated");
    expect(r.fallbackReason).toBe("Market data provider is unavailable.");
    expect(r.points.length).toBeGreaterThan(200);
  });
  test("a response with too few points also falls back", async () => {
    api.get.mockResolvedValue({ data: { source: "yahoo", points: [{ date: "2025-05-01", close: 1 }] } });
    expect((await getMarketHistory("TCS", 1)).isSimulated).toBe(true);
  });
});

describe("price consistency across screens", () => {
  test("the same symbol gets the same price within a minute", async () => {
    clearPriceCache();
    const a = await getStockPrice("TCS", getBasePrice("TCS"));
    clearPriceCache();
    const b = await getStockPrice("TCS", getBasePrice("TCS"));
    expect(a.price).toBe(b.price);
  });
});
