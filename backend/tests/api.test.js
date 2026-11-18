const request = require("supertest");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const { createApp } = require("../app");
const { createFakeModels } = require("./helpers/fakeDb");
const testConfig = require("./helpers/testConfig");

let models, config, app;
const pw = "Passw0rdXyz"; // satisfies the policy (10+ chars, upper, lower, digit)

const make = (overrides = {}, env = {}) => {
  models = createFakeModels();
  config = testConfig(env);
  app = createApp({ config: { ...config, ...overrides }, models });
};
beforeEach(() => make());

// Sign up, then exchange the handoff code exactly like the dashboard does.
async function signup(email = "a@b.co") {
  const s = await request(app).post("/signup").send({ email, password: pw });
  expect(s.status).toBe(201);
  const ex = await request(app).post("/auth/handoff/exchange").send({ code: s.body.handoffCode });
  expect(ex.status).toBe(200);
  return { token: ex.body.token, id: ex.body.user.id, auth: { Authorization: `Bearer ${ex.body.token}` }, code: s.body.handoffCode };
}
const signed = (payload, opts = {}) =>
  jwt.sign({ tokenType: "access", ...payload }, config.jwtSecret, { algorithm: "HS256", issuer: config.jwtIssuer, audience: config.jwtAudience, ...opts });

describe("API contract the front-ends rely on", () => {
  test("signup returns 201 { message, handoffCode, user } and no reusable JWT", async () => {
    const r = await request(app).post("/signup").send({ email: "A@B.co", password: pw });
    expect(r.status).toBe(201);
    expect(r.body.message).toBe("Account created.");
    expect(r.body.handoffCode).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(r.body.user).toEqual({ id: expect.any(String), email: "a@b.co" });
    expect(r.body.token).toBeUndefined();
  });
  test("login returns 200 { message, handoffCode, user }", async () => {
    await signup("me@x.co");
    const r = await request(app).post("/login").send({ email: "ME@x.co", password: pw });
    expect(r.status).toBe(200);
    expect(r.body.message).toBe("Signed in.");
    expect(r.body.handoffCode).toBeTruthy();
  });
  test("exchange returns { token, user } and /verify accepts the token", async () => {
    const u = await signup();
    const v = await request(app).get("/verify").set(u.auth);
    expect(v.status).toBe(200);
    expect(v.body).toEqual({ valid: true, user: { id: u.id, email: "a@b.co" } });
  });
  test("duplicate signup is 409 with the existing message", async () => {
    await signup("me@x.co");
    const r = await request(app).post("/signup").send({ email: "ME@x.co", password: pw });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe("An account already exists for this email.");
  });
  test("watchlist duplicate keeps the existing 400 message", async () => {
    const u = await signup();
    await request(app).post("/watchlist").set(u.auth).send({ symbol: "ITC" });
    const r = await request(app).post("/watchlist").set(u.auth).send({ symbol: "itc" });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Stock already in watchlist");
  });
});

describe("authentication", () => {
  test("protected routes require a token", async () => {
    for (const [m, p] of [["get", "/allHoldings"], ["get", "/allPositions"], ["get", "/orders"], ["post", "/newOrder"], ["get", "/funds"], ["post", "/ai/insights"], ["get", "/watchlist"]]) {
      expect((await request(app)[m](p)).status).toBe(401);
    }
  });
  test("EXPIRED tokens are 401 (they used to be 403, so the dashboard never signed the user out)", async () => {
    const expired = signed({ id: "1", email: "x@y.z" }, { expiresIn: -10 });
    const r = await request(app).get("/verify").set("Authorization", `Bearer ${expired}`);
    expect(r.status).toBe(401);
  });
  test("wrong secret, wrong issuer, wrong audience, wrong type, alg:none: all rejected", async () => {
    const bad = [
      jwt.sign({ id: "1", tokenType: "access" }, "attacker-secret-attacker-secret-1234", { issuer: config.jwtIssuer, audience: config.jwtAudience }),
      signed({ id: "1" }, { issuer: "someone-else" }),
      signed({ id: "1" }, { audience: "someone-else" }),
      signed({ id: "1", tokenType: "refresh" }),
      Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url") + "." + Buffer.from('{"id":"1","tokenType":"access"}').toString("base64url") + ".",
    ];
    for (const t of bad) expect((await request(app).get("/verify").set("Authorization", `Bearer ${t}`)).status).toBe(401);
  });
  test("password policy is enforced on signup", async () => {
    for (const password of ["short1A", "alllowercase123", "ALLUPPERCASE123", "NoDigitsHereAtAll"]) {
      expect((await request(app).post("/signup").send({ email: "a@b.co", password })).status).toBe(400);
    }
  });
  test("wrong password and unknown email give the same 401 message", async () => {
    await signup("me@x.co");
    const wrong = await request(app).post("/login").send({ email: "me@x.co", password: "WrongPass999" });
    const unknown = await request(app).post("/login").send({ email: "who@x.co", password: "WrongPass999" });
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.body.message).toBe(unknown.body.message);
  });
  test("NoSQL-injection logins are refused", async () => {
    expect((await request(app).post("/login").send({ email: { $gt: "" }, password: "x" })).status).toBe(400);
    expect((await request(app).post("/login").send({ email: "a@b.co", password: { $ne: null } })).status).toBe(400);
  });
  test("older, cheaper password hashes are upgraded on login", async () => {
    make({ bcryptRounds: 6 });
    await models.Users.create({ email: "old@x.co", password: bcrypt.hashSync(pw, 4), cash: 50000 });
    expect((await request(app).post("/login").send({ email: "old@x.co", password: pw })).status).toBe(200);
    expect(bcrypt.getRounds(models.Users.docs[0].password)).toBe(6);
  });
});

describe("sign-in handoff", () => {
  test("a code works once, is stored only as a hash, and replay fails", async () => {
    const s = await request(app).post("/signup").send({ email: "a@b.co", password: pw });
    expect(models.AuthHandoffs.docs[0].codeHash).not.toBe(s.body.handoffCode);
    expect((await request(app).post("/auth/handoff/exchange").send({ code: s.body.handoffCode })).status).toBe(200);
    expect((await request(app).post("/auth/handoff/exchange").send({ code: s.body.handoffCode })).status).toBe(400);
  });
  test("expired and malformed codes are refused", async () => {
    const s = await request(app).post("/signup").send({ email: "a@b.co", password: pw });
    models.AuthHandoffs.docs[0].expiresAt = new Date(Date.now() - 1000);
    expect((await request(app).post("/auth/handoff/exchange").send({ code: s.body.handoffCode })).status).toBe(400);
    for (const code of ["", "abc", 123, { $ne: "" }, undefined]) {
      expect((await request(app).post("/auth/handoff/exchange").send({ code })).status).toBe(400);
    }
  });
});

describe("access control", () => {
  test("the old /holdings/:userId route is gone", async () => {
    const a = await signup("a@x.co");
    const b = await signup("b@x.co");
    await request(app).post("/newOrder").set(b.auth).send({ name: "ITC", qty: 1, price: 407, mode: "BUY" });
    const r = await request(app).get(`/holdings/${b.id}`).set(a.auth);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toMatch(/ITC/);
  });
  test("users only see their own holdings, orders and funds", async () => {
    const a = await signup("a@x.co");
    const b = await signup("b@x.co");
    await request(app).post("/newOrder").set(b.auth).send({ name: "ITC", qty: 1, price: 407, mode: "BUY" });
    expect((await request(app).get("/allHoldings").set(a.auth)).body).toEqual([]);
    expect((await request(app).get("/orders").set(a.auth)).body).toEqual([]);
    expect((await request(app).get("/funds").set(a.auth)).body.cash).toBe(50000);
    expect((await request(app).get("/allHoldings").set(b.auth)).body).toHaveLength(1);
  });
});

describe("orders over HTTP", () => {
  test("invalid orders are 400 and write nothing", async () => {
    const u = await signup();
    for (const bad of [
      { name: "ITC", qty: -5, price: 407, mode: "BUY" },
      { name: "ITC", qty: 1, price: 0.01, mode: "BUY" },
      { name: "ITC", qty: 1, price: 407, mode: "STEAL" },
      { name: { $ne: "" }, qty: 1, price: 407, mode: "BUY" },
      { name: "FAKECO", qty: 1, price: 100, mode: "BUY" },
    ]) expect((await request(app).post("/newOrder").set(u.auth).send(bad)).status).toBe(400);
    expect(models.Orders.docs).toHaveLength(0);
    expect(models.Holdings.docs).toHaveLength(0);
  });
  test("buy then /funds reflects the spend; the success message is unchanged", async () => {
    const u = await signup();
    const r = await request(app).post("/newOrder").set(u.auth).send({ name: "ITC", qty: 10, price: 400, mode: "BUY" });
    expect(r.status).toBe(201);
    expect(r.body.message).toBe("Order placed successfully");
    expect((await request(app).get("/funds").set(u.auth)).body).toEqual({ openingBalance: 50000, cash: 46000 });
  });
});

describe("AI summaries and the Gemini key", () => {
  const history = [{ date: "2024-01-01", close: 100 }, { date: "2025-01-01", close: 125 }, { date: "2025-06-01", close: 110 }];
  afterEach(() => { delete global.fetch; });

  test("without a server key it answers 503 and ignores any client-supplied key", async () => {
    make({ geminiApiKey: "" });
    const u = await signup();
    const r = await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history, apiKey: "attacker-key" });
    expect(r.status).toBe(503);
    expect(r.body.message).toBeTruthy();
  });
  test("sends the server key in a header, never in the URL, and returns { text, html }", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "## Brief\n**ok**" }] } }] }) });
    const u = await signup();
    const r = await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history });
    expect(r.status).toBe(200);
    expect(r.body.html).toContain("<strong>ok</strong>");
    expect(r.body.text).toContain("ok");
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).not.toContain("test-gemini-key");
    expect(opts.headers["x-goog-api-key"]).toBe("test-gemini-key");
    expect(opts.body).toMatch(/CAGR/);
  });
  test("CAGR uses the real date span, not a fixed 5 years", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ candidates: [] }) });
    const u = await signup();
    await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history: [{ date: "2025-01-01", close: 100 }, { date: "2025-07-01", close: 121 }] });
    const prompt = JSON.parse(global.fetch.mock.calls[0][1].body).contents[0].parts[0].text;
    expect(prompt).toMatch(/\(0\.5 years\)/);
    expect(prompt).toMatch(/CAGR: 46\.\d+%/); // 1.21 ^ (1/0.5) - 1 = 46.41%, not 1.21^(1/5)-1 = 3.9%
  });
  test("upstream errors never reach the client", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: "API key not valid: test-gemini-key" } }) });
    const u = await signup();
    const r = await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history });
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toMatch(/test-gemini-key|not valid/);
  });
  test("bad input is rejected before calling Gemini", async () => {
    global.fetch = jest.fn();
    const u = await signup();
    expect((await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history: [] })).status).toBe(400);
    expect((await request(app).post("/ai/insights").set(u.auth).send({ symbol: "ITC", history: [{ date: "x", close: 1 }, { date: "y", close: 2 }] })).status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("hardening", () => {
  test("CORS: unknown origins are refused with the existing 403 message", async () => {
    const good = await request(app).get("/health").set("Origin", "http://localhost:3000");
    const evil = await request(app).get("/health").set("Origin", "https://evil.example");
    expect(good.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(evil.status).toBe(403);
    expect(evil.body.message).toMatch(/origin is not allowed/i);
  });
  test("security headers are set and x-powered-by is hidden", async () => {
    const r = await request(app).get("/health");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["x-powered-by"]).toBeUndefined();
  });
  test("oversized bodies and malformed JSON are refused cleanly", async () => {
    expect((await request(app).post("/login").send({ email: "a@b.co", password: "x".repeat(200000) })).status).toBe(413);
    expect((await request(app).post("/login").set("Content-Type", "application/json").send("{oops")).status).toBe(400);
  });
  test("sample positions are disabled unless ENABLE_SAMPLE_DATA=true", async () => {
    make({ enableSampleData: false });
    const u = await signup();
    expect((await request(app).post("/addSamplePositions").set(u.auth)).status).toBe(404);
    make({ enableSampleData: true });
    const u2 = await signup();
    expect((await request(app).post("/addSamplePositions").set(u2.auth)).status).toBe(201);
  });
  test("repeated sign-in attempts are rate limited", async () => {
    make({ rateLimitEnabled: true });
    let last;
    for (let i = 0; i < 12; i++) last = await request(app).post("/login").send({ email: "a@b.co", password: "WrongPass999" });
    expect(last.status).toBe(429);
  });
  test("watchlist: validates symbols, scopes per user", async () => {
    const a = await signup("a@x.co");
    const b = await signup("b@x.co");
    expect((await request(app).post("/watchlist").set(a.auth).send({ symbol: "itc" })).status).toBe(201);
    expect((await request(app).post("/watchlist").set(a.auth).send({ symbol: "NOTREAL" })).status).toBe(400);
    expect((await request(app).post("/watchlist").set(a.auth).send({ symbol: { $ne: 1 } })).status).toBe(400);
    expect((await request(app).get("/watchlist").set(b.auth)).body).toEqual([]);
    expect((await request(app).delete("/watchlist/ITC").set(a.auth)).status).toBe(200);
  });
});
