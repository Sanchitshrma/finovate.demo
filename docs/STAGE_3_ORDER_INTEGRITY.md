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

## Other changes

- Gemini key is sent in a header (not the URL); provider error text is no longer returned to the browser; the history, symbol and extra-context inputs are validated and capped; CAGR uses the real date span and volatility is computed rather than left for the model to invent.
- Dashboard prices are deterministic per symbol and minute, so the watchlist, Buy and Sell windows, holdings and chart agree. A duplicate `COALINDIA` entry with two different prices was removed.
- `GET /holdings/:userId` was removed (the dashboard never used it).
- Third-party-derived images and the Kite logo were removed; the Finovate mark replaces them.
- `start` runs `node`; `dev` runs nodemon; unused packages were removed.

## Tests

`cd backend && npm test` runs 87 tests: configuration, validation, order logic including concurrent requests, authentication, the sign-in handoff, access control, the AI proxy, CORS and rate limiting. `npm run smoke` exercises a running backend and real database end to end.

## Remaining work

- httpOnly-cookie sessions, a shared rate-limit store for multiple instances, password-reset delivery, CI, audit logging and monitoring (see Stage 2).
- Server-side market quotes would remove the need to trust the client price at all.
