# Testing Finovate

Run these in order. Each layer catches a different kind of problem.

## 0. Before you change anything
```bash
git checkout -b security-hardening          # work on a branch; `git checkout main` undoes everything
mongodump --uri "$MONGODB_URL" --out ../finovate-db-backup   # optional but wise: backup of your data
cp backend/.env ../backend.env.backup       # keep your old env
node -v                                     # must be 18 or newer (the API uses built-in fetch)
```

## 1. Automated tests (no database needed) — 87 tests
```bash
cd backend && npm install && npm test
```
Covers config rules, validation, order logic (including simultaneous requests), auth, access control,
the login handoff, the AI proxy, CORS and rate limiting.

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
- [ ] AI Insights: a symbol returns a summary (needs `GEMINI_API_KEY` on the backend). This feature never worked before.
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
