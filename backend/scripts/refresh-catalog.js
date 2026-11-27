#!/usr/bin/env node
/**
 * Brings the demo's reference prices up to date, so the simulated prices start from (and stay near)
 * recent real closing prices instead of the old snapshot.
 *
 *   cd backend
 *   npm run refresh-catalog -- --dry-run          # show what would change, write nothing
 *   npm run refresh-catalog                       # update dashboard/src/data/data.js and backend/data/catalog.json
 *
 * Options: --delay <ms> pause between requests (default 300; use 8000 for Twelve Data's free plan)
 *          --symbols ITC,TCS   only these      --accept-large   also apply changes bigger than 60%
 * Uses MARKET_DATA_PROVIDER from backend/.env (yahoo by default). Run it on a machine with internet access.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { createMarketData } = require("../lib/marketData");
const { createCache } = require("../lib/cache");
const { refreshCatalog } = require("../lib/catalogRefresh");

const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const flag = (name) => process.argv.includes(name);

(async () => {
  const dataJsPath = path.resolve(__dirname, "../../dashboard/src/data/data.js");
  const catalogPath = path.resolve(__dirname, "../data/catalog.json");
  if (!fs.existsSync(dataJsPath)) { console.error("Cannot find " + dataJsPath + ". Run this from the repo's backend folder."); process.exit(2); }

  const config = { marketDataProvider: (process.env.MARKET_DATA_PROVIDER || "yahoo").toLowerCase(), twelveDataApiKey: process.env.TWELVE_DATA_API_KEY || "", historyCacheTtlSeconds: 1 };
  if (config.marketDataProvider === "none") { console.error("MARKET_DATA_PROVIDER=none: nothing to fetch from."); process.exit(2); }
  const md = createMarketData({ config, cache: createCache() });
  const fetchLastClose = async (symbol) => {
    const h = await md.getHistory(symbol, 0.5);
    const last = h.points[h.points.length - 1];
    return { price: last.close, date: last.date };
  };

  const dry = flag("--dry-run");
  const delayMs = Number(arg("--delay") || 300);
  const symbols = arg("--symbols") ? arg("--symbols").split(",").map((s) => s.trim().toUpperCase()) : null;
  console.log(`\nRefreshing reference prices from ${config.marketDataProvider}${dry ? " (dry run, nothing will be written)" : ""}...\n`);

  const result = await refreshCatalog({
    dataJsText: fs.readFileSync(dataJsPath, "utf8"),
    fetchLastClose, symbols, delayMs,
    maxChangePct: flag("--accept-large") ? Infinity : 60,
    onProgress: (i, n, s) => process.stdout.write(`\r  ${i}/${n}  ${s.padEnd(14)}`),
  });
  console.log("\n");

  const f = (n) => n.toFixed(2).padStart(10);
  for (const u of result.updated) console.log(`  ${u.symbol.padEnd(12)} ${f(u.old)} -> ${f(u.new)}   ${(u.changePct >= 0 ? "+" : "") + u.changePct.toFixed(1)}%   (close of ${u.date})`);
  for (const s of result.skipped) console.log(`  SKIPPED ${s.symbol}: ${s.reason}`);
  for (const x of result.failed) console.log(`  FAILED  ${x.symbol}: ${x.reason}`);
  console.log(`\n${result.updated.length} updated, ${result.unchanged.length} unchanged, ${result.skipped.length} skipped, ${result.failed.length} failed (of ${result.total}).`);

  if (result.failed.length === result.total) {
    console.log("\nEvery request failed, so the provider is unreachable from here (no internet, or it blocks this network).\nNothing was changed. Try MARKET_DATA_PROVIDER=twelvedata with a free key, or run it from another network.\n");
    process.exit(1);
  }
  if (dry) { console.log("\nDry run: no files written. Run without --dry-run to apply.\n"); return; }
  if (!result.updated.length) { console.log("\nNothing to update.\n"); return; }

  fs.writeFileSync(dataJsPath, result.text);
  fs.writeFileSync(catalogPath, JSON.stringify(result.catalog, null, 2) + "\n");
  console.log(`\nWrote ${path.relative(process.cwd(), dataJsPath)} and ${path.relative(process.cwd(), catalogPath)}.\nRestart the backend and the dashboard to use the new prices.\n`);
})().catch((e) => { console.error("Refresh failed:", e.message); process.exit(1); });
