#!/usr/bin/env node
/**
 * End-to-end smoke test against a RUNNING backend (your real MongoDB).
 *
 *   Terminal 1:  cd backend && npm run dev
 *   Terminal 2:  cd backend && npm run smoke            (or: node scripts/smoke.js http://localhost:8000)
 *
 * It creates one throw-away user (smoke+<timestamp>@example.com) and exercises signup/login,
 * access control, the login handoff, orders, cash, and concurrency.
 * The sign-in routes allow 10 attempts per 15 minutes per IP and this script uses 7, so run it once per
 * 15 minutes, or start the backend locally with RATE_LIMIT_DISABLED=true (never in production).
 * Add --rate-limit to also check brute-force protection (this temporarily blocks YOUR IP for ~15 min).
 */
const BASE = (process.argv.find((a) => a.startsWith("http")) || process.env.API_URL || "http://localhost:8000").replace(/\/$/, "");
const RATE = process.argv.includes("--rate-limit");
const email = `smoke+${Date.now()}@example.com`;
const password = "SmokeTest123"; // meets the policy: 10+ chars, upper, lower, digit

let passed = 0, failed = 0, hitLimit = false;
const check = (name, cond, extra = "") => {
  cond ? passed++ : failed++;
  console.log(`${cond ? "  ✓" : "  ✗"} ${name}${cond ? "" : extra ? "  -> " + extra : ""}`);
};

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) {}
  if (res.status === 429 && !path.startsWith('/health')) hitLimit = true;
  return { status: res.status, body: json, headers: res.headers };
}

const near = (a, b, eps = 0.011) => Math.abs(a - b) < eps;
const ITC = 407.15; // reference price used by the server's price check

(async () => {
  console.log(`\nSmoke test against ${BASE}\n`);

  console.log("Basics");
  const h = await call("GET", "/health");
  check("server is up", h.status === 200, `status ${h.status} - is the backend running?`);
  if (h.status !== 200) process.exit(1);
  check("protected route without token -> 401", (await call("GET", "/allHoldings")).status === 401);

  console.log("\nSign-up, login and the handoff");
  check("weak password rejected (400)", (await call("POST", "/signup", { body: { email, password: "abc" } })).status === 400);
  const su = await call("POST", "/signup", { body: { email, password } });
  check("sign-up works (201 + one-time handoff code, no reusable JWT)", su.status === 201 && !!su.body?.handoffCode && !su.body?.token, JSON.stringify(su.body));
  check("duplicate sign-up (different casing) rejected with 409", (await call("POST", "/signup", { body: { email: email.toUpperCase(), password } })).status === 409);
  const ex = await call("POST", "/auth/handoff/exchange", { body: { code: su.body?.handoffCode } });
  check("handoff code exchanges for a token", ex.status === 200 && !!ex.body?.token, JSON.stringify(ex.body));
  check("handoff code cannot be reused", (await call("POST", "/auth/handoff/exchange", { body: { code: su.body?.handoffCode } })).status === 400);
  const token = ex.body?.token;
  const userId = ex.body?.user?.id;
  const bad = await call("POST", "/login", { body: { email, password: "WrongPass999" } });
  const unk = await call("POST", "/login", { body: { email: "nobody@example.com", password: "WrongPass999" } });
  check("wrong password -> 401 with the same message as unknown email", bad.status === 401 && unk.status === 401 && bad.body.message === unk.body.message);
  const lg = await call("POST", "/login", { body: { email, password } });
  check("login works (200 + handoff code)", lg.status === 200 && !!lg.body?.handoffCode);
  check("NoSQL-injection login refused", (await call("POST", "/login", { body: { email: { $gt: "" }, password: "x" } })).status === 400);
  check("forged token rejected (401)", (await call("GET", "/verify", { token: "eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.forged" })).status === 401);
  check("real token accepted", (await call("GET", "/verify", { token })).status === 200);
  check("old /holdings/:id route is gone (404)", (await call("GET", `/holdings/${userId}`, { token })).status === 404);

  console.log("\nFunds and orders");
  const f0 = await call("GET", "/funds", { token });
  const start = f0.body?.cash;
  check("new account starts with the opening balance", f0.status === 200 && f0.body.cash === f0.body.openingBalance, JSON.stringify(f0.body));
  const order = (qty, price, mode, name = "ITC") => call("POST", "/newOrder", { token, body: { name, qty, price, mode } });
  check("negative quantity rejected", (await order(-5, ITC, "BUY")).status === 400);
  check("fractional quantity rejected", (await order(1.5, ITC, "BUY")).status === 400);
  check("tampered price (₹0.01) rejected", (await order(1, 0.01, "BUY")).status === 400);
  check("invalid mode rejected", (await order(1, ITC, "STEAL")).status === 400);
  check("unknown symbol rejected", (await order(1, 100, "BUY", "FAKECO")).status === 400);
  check("selling a stock you don't own rejected", (await order(1, ITC, "SELL")).status === 400);
  check("buying 10 ITC works", (await order(10, ITC, "BUY")).status === 201);
  const f1 = await call("GET", "/funds", { token });
  check("cash dropped by the order value", near(f1.body?.cash, start - 10 * ITC), `${start} -> ${f1.body?.cash}`);
  const hold = await call("GET", "/allHoldings", { token });
  check("holding shows quantity 10", hold.body?.[0]?.name === "ITC" && hold.body[0].qty === 10);
  check("buying more than you can afford rejected", (await order(10000, ITC, "BUY")).status === 400);
  check("cash unchanged after the rejected order", near((await call("GET", "/funds", { token })).body?.cash, f1.body.cash));

  console.log("\nConcurrency (two requests at the same instant)");
  const sells = await Promise.all([order(10, ITC, "SELL"), order(10, ITC, "SELL")]);
  const okSells = sells.filter((r) => r.status === 201).length;
  check("two simultaneous full sells: exactly one succeeds", okSells === 1, `statuses ${sells.map((r) => r.status)}`);
  check("holding is gone and cash is back to the start", (await call("GET", "/allHoldings", { token })).body?.length === 0 && near((await call("GET", "/funds", { token })).body?.cash, start));
  const buys = await Promise.all([order(2, ITC, "BUY"), order(2, ITC, "BUY"), order(2, ITC, "BUY")]);
  check("three simultaneous buys all succeed", buys.every((r) => r.status === 201), `statuses ${buys.map((r) => r.status)}`);
  const h2 = (await call("GET", "/allHoldings", { token })).body;
  check("no lost update: quantity is 6", h2?.length === 1 && h2[0].qty === 6, JSON.stringify(h2));
  check("cash matches exactly 6 shares bought", near((await call("GET", "/funds", { token })).body?.cash, start - 6 * ITC));
  await order(6, ITC, "SELL"); // tidy up

  console.log("\nWatchlist, AI proxy and CORS");
  check("add to watchlist", (await call("POST", "/watchlist", { token, body: { symbol: "SBIN" } })).status === 201);
  check("duplicate watchlist entry rejected", (await call("POST", "/watchlist", { token, body: { symbol: "SBIN" } })).status === 400);
  check("watchlist lists it", (await call("GET", "/watchlist", { token })).body?.includes("SBIN"));
  check("AI insights require login", (await call("POST", "/ai/insights", { body: {} })).status === 401);
  const ai = await call("POST", "/ai/insights", { token, body: { symbol: "ITC", apiKey: "client-key-must-be-ignored", history: [{ date: "2024-01-01", close: 100 }, { date: "2025-01-01", close: 120 }] } });
  check("AI insights respond cleanly (200, or 503/502 if no/invalid server key)", [200, 502, 503].includes(ai.status), `status ${ai.status}`);
  check("AI response never contains a key", !/AIza|client-key-must-be-ignored/.test(JSON.stringify(ai.body)));
  const cors = await call("GET", "/health", { headers: { Origin: "https://evil.example" } });
  check("CORS: unknown origin is refused (403)", cors.status === 403 && !cors.headers.get("access-control-allow-origin"));

  console.log("\nLive prices, limits and WebSocket");
  const lim = await call("GET", "/limits", { token });
  check("/limits reports the watchlist cap", lim.status === 200 && lim.body?.maxWatchlist > 0, JSON.stringify(lim.body));
  const qt = await call("GET", "/quotes?symbols=ITC,TCS", { token });
  check("/quotes returns current prices", qt.status === 200 && qt.body?.quotes?.length === 2 && qt.body.quotes[0].price > 0, JSON.stringify(qt.body));
  check("/quotes requires sign-in", (await call("GET", "/quotes?symbols=ITC")).status === 401);
  const WS = require("ws");
  const wsUrl = BASE.replace(/^http/i, "ws") + "/ws";
  const stream = await new Promise((resolve) => {
    const got = { ready: false, snapshot: false, tick: false };
    const ws = new WS(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (_) {} resolve(got); }, 8000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token })));
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === "ready") { got.ready = true; ws.send(JSON.stringify({ type: "subscribe", symbols: ["ITC", "TCS", "SBIN", "LT", "HUL"] })); }
      if (m.type === "snapshot") got.snapshot = m.quotes.length === 5;
      if (m.type === "tick") { got.tick = true; clearTimeout(timer); ws.close(); resolve(got); }
    });
    ws.on("error", () => { clearTimeout(timer); resolve(got); });
  });
  check("WebSocket: signs in and receives a price snapshot", stream.ready && stream.snapshot, JSON.stringify(stream));
  check("WebSocket: live price ticks arrive", stream.tick, "no tick within 8 s");
  const badClose = await new Promise((resolve) => {
    const ws = new WS(wsUrl);
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: "not.a.valid.token" })));
    ws.on("close", (code) => resolve(code));
    ws.on("error", () => resolve("error"));
  });
  check("WebSocket: a bad token is refused (close code 4001)", badClose === 4001, "got " + badClose);

  if (RATE) {
    console.log("\nRate limiting (this blocks your IP for ~15 minutes)");
    let last;
    for (let i = 0; i < 25; i++) last = await call("POST", "/login", { body: { email, password: "WrongPass999" } });
    check("repeated bad logins get 429", last.status === 429, `last status ${last.status}`);
  }

  if (hitLimit) console.log("\nNote: a request got 429 (rate limit). Wait 15 minutes, or run the backend locally with RATE_LIMIT_DISABLED=true, then re-run.");
  console.log(`\n${failed ? "FAILED" : "ALL GOOD"}: ${passed} passed, ${failed} failed`);
  console.log(`(Test user left in the database: ${email})\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("Smoke test crashed:", e.message); process.exit(1); });
