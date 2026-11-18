const { createFakeModels } = require("./helpers/fakeDb");
const testConfig = require("./helpers/testConfig");
const { placeOrder } = require("../lib/orderService");
const { HttpError } = require("../lib/HttpError");

const config = testConfig(); // starting balance 50,000, price band ±25%
let models, ctx, uid;

beforeEach(async () => {
  models = createFakeModels();
  ctx = { models, config };
  uid = (await models.Users.create({ email: "a@b.co", password: "x", cash: 50000 }))._id;
});

const buy = (qty, price, name = "ITC") => placeOrder(ctx, uid, { name, qty, price, mode: "BUY" });
const sell = (qty, price, name = "ITC") => placeOrder(ctx, uid, { name, qty, price, mode: "SELL" });
const cash = async () => (await models.Users.findOne({ _id: uid })).cash;
const holding = (name = "ITC") => models.Holdings.findOne({ userId: uid, name });
const rejects = async (p, status, re) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(HttpError);
  expect(e.status).toBe(status);
  if (re) expect(e.message).toMatch(re);
};

describe("buying", () => {
  test("creates a holding and spends cash", async () => {
    await buy(10, 400);
    expect((await holding()).qty).toBe(10);
    expect(await cash()).toBe(46000);
    expect(models.Orders.docs).toHaveLength(1);
  });
  test("a second buy uses weighted-average cost", async () => {
    await buy(10, 400);
    await buy(10, 420);
    const h = await holding();
    expect(h.qty).toBe(20);
    expect(h.avg).toBeCloseTo(410, 4);
  });
  test("insufficient funds is rejected and leaves no trace", async () => {
    await rejects(buy(1000, 400), 400, /Insufficient virtual funds/);
    expect(await holding()).toBeNull();
    expect(await cash()).toBe(50000);
    expect(models.Orders.docs).toHaveLength(0);
  });
  test("a tampered price is rejected before anything changes", async () => {
    await rejects(buy(10, 0.01), 400, /outside the allowed range/);
    expect(await cash()).toBe(50000);
  });
  test("an unknown symbol is rejected", async () => {
    await rejects(buy(1, 100, "FAKECO"), 400, /not available/);
  });
  test("cash is refunded if the holding update fails", async () => {
    models.Holdings.create = async () => { throw new Error("db down"); };
    await expect(buy(10, 400)).rejects.toThrow("db down");
    expect(await cash()).toBe(50000);
  });
});

describe("selling", () => {
  beforeEach(() => buy(10, 400));

  test("reduces quantity and credits cash", async () => {
    await sell(4, 410);
    expect((await holding()).qty).toBe(6);
    expect(await cash()).toBe(46000 + 1640);
  });
  test("selling everything removes the holding", async () => {
    await sell(10, 400);
    expect(await holding()).toBeNull();
  });
  test("cannot sell more than owned", async () => {
    await rejects(sell(11, 400), 400, /Insufficient quantity/);
    expect((await holding()).qty).toBe(10);
  });
  test("cannot sell a stock you do not own", async () => {
    await rejects(sell(1, 3200, "LT"), 400, /don't own/);
  });
});

describe("concurrency (the original code could double-spend here)", () => {
  test("two simultaneous full sells: exactly one succeeds, cash credited once", async () => {
    await buy(10, 400);
    const results = await Promise.allSettled([sell(10, 400), sell(10, 400)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await cash()).toBe(50000); // 46000 after buy + 4000 once
  });
  test("simultaneous buys of the same stock never lose an update", async () => {
    await Promise.all([buy(3, 400), buy(4, 410), buy(5, 420)]);
    const h = await holding();
    expect(h.qty).toBe(12);
    expect(h.avg).toBeCloseTo((3 * 400 + 4 * 410 + 5 * 420) / 12, 3);
    expect(await cash()).toBeCloseTo(50000 - (1200 + 1640 + 2100), 2);
  });
  test("simultaneous buys cannot overspend the balance", async () => {
    // each order costs 30,000; only one can fit in 50,000
    const results = await Promise.allSettled([buy(75, 400), buy(75, 400)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await cash()).toBe(20000);
  });
});

describe("legacy accounts without a cash field", () => {
  test("get starting balance minus what their holdings cost, exactly once", async () => {
    const legacy = (await models.Users.create({ email: "old@b.co", password: "x" }))._id; // no cash
    await models.Holdings.create({ userId: legacy, name: "ITC", qty: 10, avg: 400, price: 400 });
    await placeOrder(ctx, legacy, { name: "SBIN", qty: 1, price: 645, mode: "BUY" });
    const u = await models.Users.findOne({ _id: legacy });
    expect(u.cash).toBe(50000 - 4000 - 645);
  });
});
