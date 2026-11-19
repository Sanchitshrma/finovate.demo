# Stage 3: Order integrity, repair and tests

## Fixed (the app did not run end to end before this)

- `frontend`: `PricingPage` and `ProductPage` imported `Brokerage` and `Universe`, which no longer existed, so the landing site failed to compile. The pages now exist (product features and tech stack) or the stale import was removed.
- `dashboard`: `utils/gemini.js` built the AI request but never sent it, so AI summaries could not work. It now calls `POST /ai/insights` and returns `{ text, html }`.
- Expired or invalid tokens returned `403`, but the dashboard only signs the user out on `401`; after the one-hour token expired users saw errors instead of being redirected. They now get `401`.
- `JWT_SECRET` was only checked for presence, so the `.env.example` placeholder was accepted as a real secret. The server now refuses placeholders and secrets under 32 characters.

## Order integrity

- Orders must reference a symbol in the server catalog (`backend/data/catalog.json`, generated from `dashboard/src/data/data.js`) and a price within `PRICE_TOLERANCE_PCT` of its reference price. Set `PRICE_CHECK=off` if a live market-data feed is connected.
- Cash is a server-side ledger. A BUY reserves cash with a guarded atomic update (`cash >= value`), so a user cannot spend more than they have, even with simultaneous requests. A SELL takes shares with a guarded atomic update (`qty >= n`) so the same shares cannot be sold twice.
- BUY updates use optimistic concurrency, so two simultaneous buys cannot overwrite each other's quantity or average cost. If the holding update fails after cash is reserved, the cash is refunded.
- The order history row is written last. `GET /funds` exposes the balance; Funds and Summary read it instead of assuming 50,000.
- Legacy accounts without a cash field receive the starting balance minus the cost of their holdings on first use.
- `holdings` has a unique `(userId, name)` index. Run `npm run check-data` first if the database may contain duplicates.

## AI Insights: real data and speed

- The Insights chart used a sine-wave generator, so every stock drew the same regular zig-zag, and it stopped years before today (calendar days were counted as trading days). The backend now serves real NSE daily closes from `GET /market/history` (provider set by `MARKET_DATA_PROVIDER`: `yahoo` by default, `twelvedata` with a key, or `none`), cached for 6 hours with concurrent requests shared. If real data is unavailable the dashboard falls back to a repaired, clearly labelled simulation (seeded random walk that ends today at the watchlist price). The page states which source it used.
- Gemini requests are faster: thinking is turned off (`thinkingBudget: 0`), the prompt carries about 130 sampled points plus computed statistics instead of up to 750 daily rows, and output is capped at 2048 tokens.
- The server-side wait is configurable (`AI_TIMEOUT_MS`, default 120000; `0` removes the limit). A timeout now returns a clear message. Host limits (for example Render's ~100 s) still apply.
- CAGR on the page uses the real date span instead of the range button label.
- `npm run check-market` verifies the live provider from your machine.

## Sign-in reliability

Verified in a real browser (Firefox) against a real MongoDB, signing up and in through the actual landing page and dashboard.

- The sign-in limiter counted successful logins, so about ten logins in 15 minutes (easy while testing) locked you out with a generic error. Only failed logins count now; sign-ups have their own counter.
- In development the API accepts any `localhost` / `127.0.0.1` port (React moves an app to port 3002 when 3000 is busy). Production still uses the exact `CORS_ORIGINS` list.
- The landing page now checks that the dashboard address is not its own site (which looked like "nothing happened"), shows a "Continue to the dashboard" link, and reports rate-limit, server and "cannot reach the API" errors specifically.
- The dashboard now tells the sign-in page why it was sent back (`?error=handoff_failed` or `session_expired`) instead of redirecting silently.
- Accounts stored with a mixed-case email can sign in.

## Request-loop fix

The watchlist panel re-requested `GET /watchlist` in an endless loop (about 27 requests per second, measured in a real browser): `updatePrices` depended on `userWatchlistSymbols`, and `fetchUserWatchlist` stored a fresh array in that state on every call, so each response created a new `updatePrices`, which re-ran the load effect. Within seconds this used up the API's 300-requests-per-15-minutes limit, so later requests (such as AI Insights) failed with "Too many requests". `updatePrices` no longer depends on that state and the load effect runs once. A regression test (`WatchList.test.js`) fails if the loop returns, and each dashboard page now makes 2-4 requests when opened.

## Other changes

- Gemini key is sent in a header (not the URL); provider error text is no longer returned to the browser; the history, symbol and extra-context inputs are validated and capped; CAGR uses the real date span and volatility is computed rather than left for the model to invent.
- Dashboard prices are deterministic per symbol and minute, so the watchlist, Buy and Sell windows, holdings and chart agree. A duplicate `COALINDIA` entry with two different prices was removed.
- `GET /holdings/:userId` was removed (the dashboard never used it).
- Third-party-derived images and the Kite logo were removed; the Finovate mark replaces them.
- `start` runs `node`; `dev` runs nodemon; unused packages were removed.

## Tests

`cd backend && npm test` runs 112 tests (plus 10 dashboard tests via `cd dashboard && CI=true npm test -- --watchAll=false`): configuration, validation, order logic including concurrent requests, authentication, the sign-in handoff, access control, the AI proxy, CORS and rate limiting. `npm run smoke` exercises a running backend and real database end to end.

## Remaining work

- httpOnly-cookie sessions, a shared rate-limit store for multiple instances, password-reset delivery, CI, audit logging and monitoring (see Stage 2).
- Server-side market quotes would remove the need to trust the client price at all.
