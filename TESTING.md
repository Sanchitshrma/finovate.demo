# Testing Finovate

For a one-command check of tokens, Redis, MongoDB, the price feed and a running server, run `cd backend && npm run doctor` (see [docs/HEALTH_CHECKS.md](docs/HEALTH_CHECKS.md)).

Sign-in not working? See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

Run these in order. Each layer catches a different kind of problem.

## 0. Before you change anything
```bash
git checkout -b security-hardening          # work on a branch; `git checkout main` undoes everything
mongodump --uri "$MONGODB_URL" --out ../finovate-db-backup   # optional but wise: backup of your data
cp backend/.env ../backend.env.backup       # keep your old env
node -v                                     # must be 18 or newer (the API uses built-in fetch)
```

## 1. Automated tests (no database needed) — 213 tests (201 without Redis)
```bash
cd backend && npm install && npm test
# with a real Redis, 12 more tests run (shared cache / rate limits / leader election / failover):
docker run -d -p 6379:6379 redis:7        # or: brew install redis && redis-server
REDIS_TEST_URL=redis://127.0.0.1:6379 npm test
```
Covers config rules, validation, order logic (including simultaneous requests), auth, access control,
the login handoff, the AI proxy, CORS and rate limiting.

Dashboard logic (chart data, price consistency, real-data fallback, no request loops) has its own tests (50):
```bash
cd dashboard && CI=true npm test -- --watchAll=false
```

## 1b. Check real market data works from your network
```bash
cd backend && npm run check-market            # TCS, RELIANCE, M&M
```
A `✓` per symbol means the AI Insights chart will show real prices. If every symbol fails, your network or host is blocked by the provider: set `MARKET_DATA_PROVIDER=twelvedata` and a free `TWELVE_DATA_API_KEY`.

## 2. Check your real data (read-only)
```bash
cd backend && npm run check-data
```
Looks for duplicate holdings / duplicate emails that would stop the unique indexes from building.
`✗` lines must be fixed first; everything else is migrated automatically.

## 3. Start everything
```bash
# backend/.env needs: MONGODB_URL, JWT_SECRET (32+ random chars, `openssl rand -hex 32`), and GEMINI_API_KEY for AI
cd backend   && npm run dev     # expect: "DB Connected" then "App started 8000"
cd frontend  && npm start       # landing site
cd dashboard && npm start       # trading dashboard
```
If the backend prints `Invalid configuration:` that is the new fail-fast check — read the message and fix `.env`.

## 4. End-to-end smoke test against your real database
With the backend running:
```bash
cd backend && npm run smoke                 # ~37 checks, creates one throw-away user (run it once per 15 min,
                                            #  or start the backend with RATE_LIMIT_DISABLED=true locally)
cd backend && npm run smoke -- --rate-limit # also proves brute-force protection (blocks your IP ~15 min)
```
Remove the throw-away users afterwards in mongosh:
`db.userdatas.deleteMany({ email: /^smoke\+.*@example\.com$/ })`

## 5. Click-through checklist (about 10 minutes)
- [ ] Landing: home, product (new), pricing, about, support and demo-info pages all load (they did not compile before).
- [ ] Sign-up with a weak password (`abc`) shows an error; `Passw0rd1` works.
- [ ] After sign-up you land on the dashboard and the address bar is clean (no `?token=` / `?code=`).
- [ ] Refresh the dashboard: you stay logged in. Click logout: you return to the landing site.
- [ ] Log in again with the wrong password: a generic "Invalid email or password" message.
- [ ] Watchlist: add a stock, prices show; open Buy and confirm the price matches the watchlist.
- [ ] Buy 5 shares: Funds "available" drops by quantity × price; Holdings shows the stock.
- [ ] Try to buy more than your cash allows: a clear "Insufficient funds" error.
- [ ] Sell part, then all: holdings shrink, then disappear; cash comes back.
- [ ] Open the app in two tabs and sell the same shares in both at once: one succeeds, one is refused.
- [ ] AI Insights: for TCS the chart is irregular like a real stock (not a repeating wave), ends today, and the line under the chart names the source (e.g. Yahoo Finance). The summary appears within roughly 10–30 s.
- [ ] AI Insights with the backend switched to `MARKET_DATA_PROVIDER=none`: the chart still renders, with an amber "Showing simulated prices" note.
- [ ] Watchlist header shows `● Live · simulated` and prices change every second or so with no page reload.
- [ ] Stop the backend: the header changes to `Reconnecting…`; start it again: it returns to `Live · simulated` by itself.
- [ ] The label shows the server's real limit (for example `9 / 50 tracked`); with `MAX_WATCHLIST=3` the Add button is disabled when full.
- [ ] Add Stock window: `Show more` reveals the next 24 stocks; stocks you track show `Added`.
- [ ] Orders page lists your orders; Summary numbers match Funds.
- [ ] Logo: the Finovate mark appears in the landing navbar, footer, dashboard menu and browser tab.
- [ ] Leave the dashboard open past the token lifetime (or set JWT_EXPIRES_IN=1m): you are sent back to sign-in instead of seeing errors.

## 6. Look for leaks (do this on the production build)
```bash
cd dashboard && npm run build
grep -r "AIza" build/ && echo "KEY FOUND - rotate it!" || echo "no Google API key in the bundle"
grep -rn "REACT_APP_GEMINI" src/ || echo "no Gemini variable in source"
```
In the browser (DevTools → Network) confirm: no request URL contains `token=`, and `/ai/insights` requests contain no `apiKey`.

## 7. After deploying
- Backend host env (Render): `JWT_SECRET` (32+ chars), `MONGODB_URL`, `CORS_ORIGINS` (exact front-end URLs), `GEMINI_API_KEY`. `TRUST_PROXY` already defaults to 1.
- If you use a live market-data provider, set `PRICE_CHECK=off` on the backend or orders outside the demo price band will be refused.
- Run `npm run smoke -- https://your-backend-url` against production once.
