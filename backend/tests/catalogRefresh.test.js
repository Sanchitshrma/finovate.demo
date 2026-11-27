const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { refreshCatalog, parseEntries, toCatalog } = require("../lib/catalogRefresh");

const dataJsPath = path.resolve(__dirname, "../../dashboard/src/data/data.js");
const real = fs.readFileSync(dataJsPath, "utf8");
const evalWatchlist = (text) => { const ctx = { exports: {} }; vm.runInNewContext(text.replace(/export const (\w+) =/g, "exports.$1 ="), ctx); return ctx.exports.watchlist; };

describe("parsing your real data.js", () => {
  test("finds all 96 stocks with their prices, matching what the app evaluates", () => {
    const entries = parseEntries(real);
    const actual = evalWatchlist(real);
    expect(entries).toHaveLength(96);
    expect(entries).toEqual(actual.map((s) => ({ symbol: s.name, price: s.price })));
  });
  test("backend/data/catalog.json is exactly what the generator produces from data.js (no drift between the two copies)", () => {
    expect(toCatalog(real)).toEqual(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/catalog.json"), "utf8")));
  });
});

describe("refreshCatalog", () => {
  const fixed = (map) => async (symbol) => { if (!(symbol in map)) throw new Error("no data"); return { price: map[symbol], date: "2026-11-20" }; };

  test("updates prices in place and the result is still valid JavaScript with every other field intact", async () => {
    const before = evalWatchlist(real);
    const r = await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ TCS: 4100.456, ITC: 520 }) , symbols: ["TCS", "ITC"] });
    expect(r.updated.map((u) => u.symbol).sort()).toEqual(["ITC", "TCS"]);
    const after = evalWatchlist(r.text);
    expect(after.find((s) => s.name === "TCS").price).toBe(4100.46);       // rounded to paise
    expect(after.find((s) => s.name === "ITC").price).toBe(520);
    expect(after).toHaveLength(96);
    for (let i = 0; i < before.length; i++) {                              // nothing else changed
      if (before[i].name === "TCS" || before[i].name === "ITC") { expect(after[i].percent).toBe(before[i].percent); expect(after[i].isDown).toBe(before[i].isDown); continue; }
      expect(after[i]).toEqual(before[i]);
    }
    expect(r.catalog.TCS).toBe(4100.46);
  });
  test("a full refresh of all 96 symbols works and regenerates a consistent catalog", async () => {
    const r = await refreshCatalog({ dataJsText: real, fetchLastClose: async (s) => ({ price: 100 + s.length * 7.77, date: "2026-11-20" }), maxChangePct: Infinity });
    expect(r.total).toBe(96);
    expect(Object.keys(r.catalog)).toHaveLength(96);
    expect(evalWatchlist(r.text).every((s) => s.price === r.catalog[s.name])).toBe(true);
  });
  test("failures leave the price untouched and are reported", async () => {
    const r = await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ ITC: 500 }), symbols: ["ITC", "TCS"] });
    expect(r.failed.map((f) => f.symbol)).toEqual(["TCS"]);
    expect(r.catalog.TCS).toBe(toCatalog(real).TCS);
  });
  test("invalid prices (0, negative, NaN, text) are rejected, not written", async () => {
    for (const bad of [0, -5, NaN, "abc", null, undefined]) {
      const r = await refreshCatalog({ dataJsText: real, fetchLastClose: async () => ({ price: bad }), symbols: ["ITC"] });
      expect(r.failed).toHaveLength(1);
      expect(r.updated).toHaveLength(0);
      expect(r.catalog.ITC).toBe(toCatalog(real).ITC);
    }
  });
  test("a huge jump (likely a split or wrong ticker) is skipped unless explicitly accepted", async () => {
    const old = toCatalog(real).ITC;
    const r = await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ ITC: old * 10 }), symbols: ["ITC"] });
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toMatch(/exceeds 60%/);
    expect(r.catalog.ITC).toBe(old);
    const r2 = await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ ITC: old * 10 }), symbols: ["ITC"], maxChangePct: Infinity });
    expect(r2.catalog.ITC).toBe(Math.round(old * 10 * 100) / 100);
  });
  test("an unchanged price is reported as unchanged; running it twice changes nothing the second time", async () => {
    const first = await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ TCS: 4000 }), symbols: ["TCS"] });
    const second = await refreshCatalog({ dataJsText: first.text, fetchLastClose: fixed({ TCS: 4000 }), symbols: ["TCS"] });
    expect(second.unchanged.map((u) => u.symbol)).toEqual(["TCS"]);
    expect(second.text).toBe(first.text);
  });
  test("symbols with special characters (M&M, BAJAJ-AUTO) are updated correctly", async () => {
    const r = await refreshCatalog({ dataJsText: real, fetchLastClose: async (s) => ({ price: toCatalog(real)[s] * 1.05 }), symbols: ["M&M", "BAJAJ-AUTO"].filter((s) => s in toCatalog(real)) });
    expect(r.updated.length).toBeGreaterThan(0);
    for (const u of r.updated) expect(r.catalog[u.symbol]).toBe(u.new);
  });
  test("requests are paced by delayMs and progress is reported", async () => {
    const sleeps = []; const progress = [];
    await refreshCatalog({ dataJsText: real, fetchLastClose: fixed({ TCS: 4000, ITC: 500, SBIN: 700 }), symbols: ["TCS", "ITC", "SBIN"], delayMs: 250, sleep: async (ms) => sleeps.push(ms), onProgress: (i, n) => progress.push([i, n]) });
    expect(sleeps).toEqual([250, 250]);                                    // between requests, not after the last
    expect(progress).toEqual([[1, 3], [2, 3], [3, 3]]);
  });
});
