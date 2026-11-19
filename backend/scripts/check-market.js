#!/usr/bin/env node
/**
 * Verifies that your configured market-data provider returns real price history.
 * Run it on a machine with internet access:
 *
 *   cd backend && npm run check-market            # checks TCS, RELIANCE, M&M
 *   cd backend && npm run check-market -- INFY    # check specific symbols
 */
require("dotenv").config();
const { loadConfig } = require("../config");
const { createMarketData } = require("../lib/marketData");

(async () => {
  let config;
  try { config = loadConfig(); } catch (e) { console.error(e.message); process.exit(2); }
  if (config.marketDataProvider === "none") {
    console.log("MARKET_DATA_PROVIDER=none: the dashboard will use simulated prices.");
    process.exit(0);
  }
  const symbols = process.argv.slice(2).length ? process.argv.slice(2) : ["TCS", "RELIANCE", "M&M"];
  const md = createMarketData({ config });
  console.log(`\nProvider: ${config.marketDataProvider}\n`);
  let failed = 0;
  for (const symbol of symbols) {
    try {
      const r = await md.getHistory(symbol.toUpperCase(), 1);
      const first = r.points[0], last = r.points[r.points.length - 1];
      console.log(`  ✓ ${symbol}: ${r.points.length} daily closes, ${first.date} (₹${first.close}) -> ${last.date} (₹${last.close})`);
    } catch (e) {
      failed++;
      console.log(`  ✗ ${symbol}: ${e.status || ""} ${e.message}`);
    }
  }
  console.log(failed ? "\nSome symbols failed. If every symbol fails, the provider is blocking this network/host: try MARKET_DATA_PROVIDER=twelvedata with a free key.\n" : "\nReal market data is working.\n");
  process.exit(failed ? 1 : 0);
})();
