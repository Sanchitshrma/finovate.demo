const v = require("../lib/validation");
const { checkPrice } = require("../lib/catalog");

const cfg = { priceCheckEnabled: true, priceTolerancePct: 25 };

describe("signup", () => {
  test("normalises email and accepts a policy-compliant password", () => {
    expect(v.validateSignup({ email: "  Me@Example.COM ", password: "Abcdefgh12" })).toEqual({
      ok: true, value: { email: "me@example.com", password: "Abcdefgh12" },
    });
  });
  test.each([
    ["bad email", { email: "nope", password: "Abcdefgh12" }],
    ["too short", { email: "a@b.co", password: "Abc1" }],
    ["no uppercase", { email: "a@b.co", password: "abcdefgh12" }],
    ["no lowercase", { email: "a@b.co", password: "ABCDEFGH12" }],
    ["no digit", { email: "a@b.co", password: "Abcdefghij" }],
    ["too long", { email: "a@b.co", password: "Aa1" + "x".repeat(130) }],
    ["email as object", { email: { $gt: "" }, password: "Abcdefgh12" }],
    ["empty body", {}],
  ])("rejects %s", (_l, body) => expect(v.validateSignup(body).ok).toBe(false));
});

describe("login", () => {
  test("accepts older, weaker passwords", () => expect(v.validateLogin({ email: "a@b.co", password: "x" }).ok).toBe(true));
  test("rejects injection objects", () => {
    expect(v.validateLogin({ email: { $gt: "" }, password: "x" }).ok).toBe(false);
    expect(v.validateLogin({ email: "a@b.co", password: { $ne: null } }).ok).toBe(false);
  });
});

describe("order", () => {
  const good = { name: "itc", qty: 5, price: 407.153, mode: "buy" };
  test("normalises a valid order", () => {
    expect(v.validateOrder(good).value).toEqual({ name: "ITC", qty: 5, price: 407.15, mode: "BUY" });
  });
  test("accepts numeric strings from the UI", () => expect(v.validateOrder({ ...good, qty: "5", price: "407.15" }).ok).toBe(true));
  test.each([
    ["negative qty", { qty: -5 }], ["zero qty", { qty: 0 }], ["fractional qty", { qty: 1.5 }],
    ["huge qty", { qty: 1e9 }], ["qty as object", { qty: { $gt: 0 } }], ["qty as array", { qty: [5] }],
    ["qty as boolean", { qty: true }], ["zero price", { price: 0 }], ["negative price", { price: -1 }],
    ["text price", { price: "abc" }], ["Infinity price", { price: Infinity }], ["bad mode", { mode: "HOLD" }],
    ["missing mode", { mode: undefined }], ["symbol injection", { name: { $ne: "" } }], ["symbol with spaces", { name: "A B" }],
  ])("rejects %s", (_l, patch) => expect(v.validateOrder({ ...good, ...patch }).ok).toBe(false));
  test("allows the symbol shapes the app already uses", () => {
    expect(v.validateOrder({ ...good, name: "M&M" }).ok).toBe(true);
    expect(v.validateOrder({ ...good, name: "BAJAJ-AUTO" }).ok).toBe(true);
  });
});

describe("insights request", () => {
  const pts = [{ date: "2024-01-01", close: 100 }, { date: "2025-01-01", close: 120 }];
  test("accepts and sorts a valid history", () => {
    const r = v.validateInsightsRequest({ symbol: "itc", history: [pts[1], pts[0]] });
    expect(r.ok).toBe(true);
    expect(r.value.points[0].close).toBe(100);
  });
  test("rejects too little, too much, or invalid data", () => {
    expect(v.validateInsightsRequest({ symbol: "ITC", history: [pts[0]] }).ok).toBe(false);
    expect(v.validateInsightsRequest({ symbol: "ITC", history: Array(1501).fill(pts[0]) }).ok).toBe(false);
    expect(v.validateInsightsRequest({ symbol: "ITC", history: [pts[0], { date: "x", close: 1 }] }).ok).toBe(false);
  });
  test("caps extra context length", () => {
    expect(v.validateInsightsRequest({ symbol: "ITC", history: pts, extraContext: "x".repeat(5000) }).value.extraContext).toHaveLength(300);
  });
});

describe("price sanity check", () => {
  test("rejects a tampered price", () => expect(checkPrice("ADANIENT", 0.01, cfg).ok).toBe(false));
  test("accepts a price near the reference", () => expect(checkPrice("ADANIENT", 2850, cfg).ok).toBe(true));
  test("rejects symbols outside the catalog", () => expect(checkPrice("FAKECO", 100, cfg).ok).toBe(false));
  test("can be turned off for a live feed (symbol must still be known)", () => {
    const off = { ...cfg, priceCheckEnabled: false };
    expect(checkPrice("ADANIENT", 0.01, off).ok).toBe(true);
    expect(checkPrice("FAKECO", 100, off).ok).toBe(false);
  });
});
