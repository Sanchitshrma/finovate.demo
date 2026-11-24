import { getStockPrice, getBatchStockPrices, getBasePrice, clearPriceCache } from "./stockService";
import priceStream from "./priceStream";
import api from "../utils/axios";

jest.mock("../utils/axios", () => ({ __esModule: true, default: { get: jest.fn() } }));

const quote = (symbol, price, extra = {}) => ({ symbol, price, change: +(price - 400).toFixed(2), changePercent: +(((price - 400) / 400) * 100).toFixed(2), prevClose: 400, ts: Date.now(), ...extra });

beforeEach(() => {
  api.get.mockReset();
  clearPriceCache();
  priceStream.quotes.clear();
  priceStream.status = "idle";
});

describe("price sources, in order: stream -> /quotes -> client simulation", () => {
  test("a fresh streamed quote wins, with no HTTP request", async () => {
    priceStream.status = "live";
    priceStream.quotes.set("ITC", { ...quote("ITC", 412.34), receivedAt: Date.now() });
    const p = await getStockPrice("itc");
    expect(p.price).toBe(412.34);
    expect(p.changePercent).toMatch(/%$/);                      // same shape the screens already parse
    expect(typeof p.changePercent).toBe("string");
    expect(p.change).toBeCloseTo(12.34, 2);
    expect(api.get).not.toHaveBeenCalled();
  });
  test("a stale streamed quote is not trusted: it falls through to /quotes", async () => {
    priceStream.status = "live";
    priceStream.quotes.set("ITC", { ...quote("ITC", 1), receivedAt: Date.now() - 60000 });
    api.get.mockResolvedValue({ data: { quotes: [quote("ITC", 405)] } });
    expect((await getStockPrice("ITC")).price).toBe(405);
    expect(api.get).toHaveBeenCalledWith("/quotes", { params: { symbols: "ITC" } });
  });
  test("when the stream is down, a batch makes ONE /quotes request for all symbols (not one each)", async () => {
    api.get.mockResolvedValue({ data: { quotes: [quote("ITC", 401), quote("TCS", 3010), quote("SBIN", 650)] } });
    const out = await getBatchStockPrices(["ITC", "TCS", "SBIN"]);
    expect(out.map((p) => p.price)).toEqual([401, 3010, 650]);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith("/quotes", { params: { symbols: "ITC,TCS,SBIN" } });
  });
  test("a mixed batch asks the server only for what the stream does not already have", async () => {
    priceStream.status = "live";
    priceStream.quotes.set("ITC", { ...quote("ITC", 402), receivedAt: Date.now() });
    api.get.mockResolvedValue({ data: { quotes: [quote("TCS", 3010)] } });
    const out = await getBatchStockPrices(["ITC", "TCS"]);
    expect(out.map((p) => p.price)).toEqual([402, 3010]);
    expect(api.get).toHaveBeenCalledWith("/quotes", { params: { symbols: "TCS" } });
  });
  test("symbols the server does not know fall back to the client simulation, per symbol", async () => {
    api.get.mockResolvedValue({ data: { quotes: [quote("ITC", 401)] } });
    const out = await getBatchStockPrices(["ITC", "ZZZUNKNOWN"], { ZZZUNKNOWN: 123 });
    expect(out[0].price).toBe(401);
    expect(out[1].symbol).toBe("ZZZUNKNOWN");
    expect(out[1].price).toBeGreaterThan(0);
  });
  test("if the API is unreachable everything still works (client simulation), and it stops retrying for a while", async () => {
    api.get.mockRejectedValue(new Error("Network Error"));
    const a = await getStockPrice("TCS");
    expect(a.price).toBeGreaterThan(0);
    expect(a.isSimulated).toBe(true);
    await getStockPrice("INFY");
    await getBatchStockPrices(["ITC", "SBIN"]);
    expect(api.get).toHaveBeenCalledTimes(1);                   // circuit breaker: no hammering a failing API
  });
  test("an unexpected response shape is treated as a failure, not a crash", async () => {
    api.get.mockResolvedValue(undefined);
    expect((await getStockPrice("TCS")).price).toBeGreaterThan(0);
    clearPriceCache();
    api.get.mockResolvedValue({ data: {} });
    expect((await getStockPrice("TCS")).price).toBeGreaterThan(0);
  });
  test("results keep the order and length of the request, including duplicates", async () => {
    api.get.mockResolvedValue({ data: { quotes: [quote("ITC", 401)] } });
    const out = await getBatchStockPrices(["itc", "ITC", " itc "]);
    expect(out).toHaveLength(3);
    expect(out.every((p) => p.symbol === "ITC" && p.price === 401)).toBe(true);
  });
  test("every screen agrees: the same server quote is returned for single and batch lookups", async () => {
    api.get.mockResolvedValue({ data: { quotes: [quote("TCS", 3010.5)] } });
    const single = await getStockPrice("TCS");
    const [batch] = await getBatchStockPrices(["TCS"]);
    expect(single.price).toBe(batch.price);
  });
  test("getBasePrice is unchanged", () => {
    expect(getBasePrice("TCS")).toBeGreaterThan(0);
  });
});
