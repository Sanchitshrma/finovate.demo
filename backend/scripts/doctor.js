#!/usr/bin/env node
/**
 * One command that checks the whole setup and says what is wrong and how to fix it.
 *
 *   cd backend
 *   npm run doctor                      # config, web tokens (JWT), MongoDB, Redis, price feed, market data,
 *                                       # and a live check of the server on http://localhost:<PORT> if one is running
 *   npm run doctor -- --url https://your-api.example.com    # check a specific server (use that server's JWT settings)
 *   npm run doctor -- --ai              # also make one tiny Gemini request to test the key
 *   npm run doctor -- --offline         # skip the checks that need internet
 *
 * Exit code 1 if anything FAILED, so it can also be used in scripts or CI.
 */
require("dotenv").config();
const mongoose = require("mongoose");
const WebSocket = require("ws");
const { loadConfig } = require("../config");
const models = require("../models");
const { createCache } = require("../lib/cache");
const { createPriceHub } = require("../lib/priceHub");
const { createMarketData } = require("../lib/marketData");
const d = require("../lib/doctor");

const arg = (n) => { const i = process.argv.indexOf(n); return i === -1 ? null : process.argv[i + 1]; };
const flag = (n) => process.argv.includes(n);
const ICON = { pass: "  ✓", warn: "  !", fail: "  ✗", info: "  i" };

const all = [];
const section = (title, results) => {
  console.log(`\n${title}`);
  for (const r of results) {
    all.push(r);
    console.log(`${ICON[r.status]} ${r.title}${r.detail ? `\n      ${r.detail}` : ""}${r.hint && r.status !== "pass" ? `\n      -> ${r.hint}` : ""}`);
  }
};

(async () => {
  console.log("Finovate doctor");
  const { results, config } = d.checkConfig(process.env, loadConfig);
  section("Configuration", results);
  if (!config) { finish(); return; }

  section("Web tokens (JWT)", d.checkJwt(config));
  section("Price feed", await d.checkPriceHub(config, createPriceHub));
  section("MongoDB", await d.checkMongo(config, mongoose, models));
  section("Redis", await d.checkRedis(config, createCache));
  if (!flag("--offline")) section("Real market history", await d.checkMarketData(config, createMarketData, createCache));
  const explicit = Boolean(arg("--url"));
  section("Running server", await d.checkServer(config, (arg("--url") || `http://localhost:${config.port}`).replace(/\/$/, ""), { WebSocketImpl: WebSocket, explicit }));
  if (flag("--ai") && !flag("--offline")) section("Gemini (AI summaries)", await d.checkGemini(config));
  finish();
})().catch((e) => { console.error("\nDoctor crashed:", e); process.exit(2); });

function finish() {
  const n = d.summarize(all);
  console.log(`\n${n.fail ? "PROBLEMS FOUND" : n.warn ? "OK, WITH WARNINGS" : "ALL GOOD"}: ${n.pass} passed, ${n.warn} warning(s), ${n.fail} failed.\n`);
  process.exit(n.fail ? 1 : 0);
}
