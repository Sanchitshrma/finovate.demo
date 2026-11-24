const http = require("http");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
const testConfig = require("./helpers/testConfig");
const { createPriceHub } = require("../lib/priceHub");
const { attachGateway } = require("../lib/wsGateway");

const catalog = { ITC: 400, TCS: 3000, SBIN: 650 };
let config, hub, server, gateway, port, rngState;

const token = (id = "u1", opts = {}) =>
  jwt.sign({ id, email: id + "@x.co", tokenType: "access" }, config.jwtSecret, { algorithm: "HS256", issuer: config.jwtIssuer, audience: config.jwtAudience, expiresIn: "1h", ...opts });

async function boot(overrides = {}, gwOptions = {}) {
  config = { ...testConfig(), ...overrides };
  rngState = 11;
  hub = createPriceHub({ catalog, config, rng: () => { rngState = (rngState * 16807) % 2147483647; return (rngState - 1) / 2147483646; } });
  server = http.createServer((req, res) => res.end("ok"));
  gateway = attachGateway({ server, config, hub, ...gwOptions });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
}
afterEach(async () => {
  if (gateway) await gateway.close();
  if (server) await new Promise((r) => server.close(r));
  gateway = server = null;
});

// A tiny client that records every message and the close code.
function connect(origin) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : undefined);
  const c = { ws, msgs: [], closed: null, opened: new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }) };
  ws.on("message", (d) => c.msgs.push(JSON.parse(d.toString())));
  c.closedP = new Promise((res) => ws.on("close", (code, reason) => { c.closed = { code, reason: reason.toString() }; res(c.closed); }));
  c.next = (pred, ms = 2000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { const m = c.msgs.find(pred); if (m) return resolve(m); if (Date.now() - t0 > ms) return reject(new Error("timeout waiting for message; got " + JSON.stringify(c.msgs))); setTimeout(tick, 10); };
    tick();
  });
  return c;
}
async function authed(id = "u1") {
  const c = connect();
  await c.opened;
  c.ws.send(JSON.stringify({ type: "auth", token: token(id) }));
  await c.next((m) => m.type === "ready");
  return c;
}

describe("WebSocket gateway", () => {
  test("auth -> ready -> subscribe -> snapshot -> only subscribed ticks", async () => {
    await boot();
    const c = await authed();
    expect(c.msgs[0]).toMatchObject({ type: "ready", maxSymbols: 50 });
    c.ws.send(JSON.stringify({ type: "subscribe", symbols: ["itc", "SBIN", "NOPE", "bad symbol"] }));
    const snap = await c.next((m) => m.type === "snapshot");
    expect(snap.quotes.map((q) => q.symbol).sort()).toEqual(["ITC", "SBIN"]);
    expect(snap.ignored.length).toBe(2);
    for (let i = 0; i < 40; i++) await hub.tick();
    await c.next((m) => m.type === "tick");           // wait for the network to deliver them
    await new Promise((r) => setTimeout(r, 100));
    const ticks = c.msgs.filter((m) => m.type === "tick");
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.flatMap((t) => t.quotes).every((q) => q.symbol === "ITC" || q.symbol === "SBIN")).toBe(true); // never TCS
    c.ws.close();
  });
  test("subscribe REPLACES the set, so unsubscribing is just subscribing to less", async () => {
    await boot();
    const c = await authed();
    c.ws.send(JSON.stringify({ type: "subscribe", symbols: ["ITC", "TCS"] }));
    await c.next((m) => m.type === "snapshot");
    c.msgs.length = 0;
    c.ws.send(JSON.stringify({ type: "subscribe", symbols: ["TCS"] }));
    await c.next((m) => m.type === "snapshot");
    c.msgs.length = 0;
    for (let i = 0; i < 40; i++) await hub.tick();
    await new Promise((r) => setTimeout(r, 50));
    expect(c.msgs.flatMap((m) => m.quotes || []).every((q) => q.symbol === "TCS")).toBe(true);
    c.ws.close();
  });
  test("a bad token is refused with 4001", async () => {
    await boot();
    const c = connect(); await c.opened;
    c.ws.send(JSON.stringify({ type: "auth", token: "not.a.token" }));
    expect((await c.closedP).code).toBe(4001);
  });
  test("a token signed with another secret, tampered, or of the wrong type is refused", async () => {
    await boot();
    const claims = { id: "u", tokenType: "access" };
    const base = { issuer: config.jwtIssuer, audience: config.jwtAudience };
    const wrongSecret = jwt.sign(claims, "x".repeat(40), base);
    const wrongType = jwt.sign({ id: "u", tokenType: "refresh" }, config.jwtSecret, base);
    // Flip a character in the MIDDLE of the signature (the last character has spare bits and can be changed harmlessly).
    const good = token("u");
    const i = good.length - 12;
    const tampered = good.slice(0, i) + (good[i] === "A" ? "B" : "A") + good.slice(i + 1);
    for (const bad of [wrongSecret, tampered, wrongType]) {
      const c = connect(); await c.opened;
      c.ws.send(JSON.stringify({ type: "auth", token: bad }));
      expect((await c.closedP).code).toBe(4001);
    }
  });
  test("anything other than auth as the first message is refused", async () => {
    await boot();
    const c = connect(); await c.opened;
    c.ws.send(JSON.stringify({ type: "subscribe", symbols: ["ITC"] }));
    expect((await c.closedP).code).toBe(4001);
  });
  test("a client that never authenticates is dropped after the timeout", async () => {
    await boot({}, { authTimeoutMs: 150 });
    const c = connect(); await c.opened;
    const closed = await c.closedP;
    expect(closed.code).toBe(4001);
    expect(closed.reason).toMatch(/timeout/i);
  });
  test("the token is never accepted via the URL", async () => {
    await boot();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token()}`);
    const c = { msgs: [] };
    ws.on("message", (d) => c.msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on("open", r));
    await new Promise((r) => setTimeout(r, 200));
    expect(c.msgs.find((m) => m.type === "ready")).toBeUndefined(); // still waiting for an auth message
    ws.close();
  });
  test("origins: unknown sites are refused on upgrade, localhost is allowed in development", async () => {
    await boot();
    await expect(connect("https://evil.example").opened).rejects.toThrow(/403/);
    const ok = connect("http://localhost:3002"); await ok.opened; ok.ws.close();
  });
  test("other paths are not upgraded", async () => {
    await boot();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/other`);
    await expect(new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); })).rejects.toBeTruthy();
  });
  test("a user can only hold a limited number of connections", async () => {
    await boot({ wsMaxConnectionsPerUser: 2 });
    const a = await authed("same"); const b = await authed("same");
    const c = connect(); await c.opened;
    c.ws.send(JSON.stringify({ type: "auth", token: token("same") }));
    expect((await c.closedP).code).toBe(4008);
    a.ws.close(); await a.closedP;
    const d = await authed("same");           // a slot was freed
    expect(d.msgs[0].type).toBe("ready");
    b.ws.close(); d.ws.close();
  });
  test("subscribing to more than the cap is refused with a message (connection stays open)", async () => {
    await boot({ maxWatchlist: 2 });
    const c = await authed();
    c.ws.send(JSON.stringify({ type: "subscribe", symbols: ["ITC", "TCS", "SBIN"] }));
    expect((await c.next((m) => m.type === "error")).message).toMatch(/at most 2/);
    c.ws.close();
  });
  test("invalid JSON and unknown types get errors, ping gets pong", async () => {
    await boot();
    const c = await authed();
    c.ws.send("{nope"); await c.next((m) => m.type === "error" && /JSON/.test(m.message));
    c.ws.send(JSON.stringify({ type: "dance" })); await c.next((m) => m.type === "error" && /Unknown/.test(m.message));
    c.ws.send(JSON.stringify({ type: "ping" })); await c.next((m) => m.type === "pong");
    c.ws.close();
  });
  test("message flooding is cut off (4009)", async () => {
    await boot();
    const c = await authed();
    for (let i = 0; i < 40; i++) c.ws.send(JSON.stringify({ type: "ping" }));
    expect((await c.closedP).code).toBe(4009);
  });
  test("oversized frames are refused", async () => {
    await boot();
    const c = await authed();
    c.ws.send("x".repeat(20000));
    expect((await c.closedP).code).toBe(1009);
  });
  test("the stream ends when the access token expires (4002)", async () => {
    await boot();
    const c = connect(); await c.opened;
    c.ws.send(JSON.stringify({ type: "auth", token: token("u1", { expiresIn: 1 }) }));
    await c.next((m) => m.type === "ready");
    const closed = await c.closedP;
    expect(closed.code).toBe(4002);
  }, 6000);
  test("clients that stop answering pings are terminated", async () => {
    await boot({}, { heartbeatMs: 80 });
    const c = await authed();
    c.ws.pong = () => {}; // simulate a dead network: never answer pings
    c.ws._receiver.removeAllListeners("ping");
    let timer;
    const closed = await Promise.race([c.closedP, new Promise((r) => { timer = setTimeout(() => r(null), 1500); })]);
    clearTimeout(timer);
    expect(closed).not.toBeNull();
  });
  test("shutdown closes clients politely (1001)", async () => {
    await boot();
    const c = await authed();
    await gateway.close();
    gateway = null;
    expect((await c.closedP).code).toBe(1001);
  });
});
