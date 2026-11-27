# Stage 4: Live prices, a real watchlist limit, and Redis

## What was built

### Live prices (WebSocket)
- **Price hub** (`backend/lib/priceHub.js`): the single source of prices for the whole API. Today it is a *simulated* feed: a mean-reverting random walk around each stock's reference price, never more than 10% away from it, with about 40% of stocks moving on each tick (`TICK_INTERVAL_MS`, default 1 s). Everything reads from it: the WebSocket stream, `GET /quotes`, and the server's order-price check, so every screen and every order sees the same number.
- **Gateway** (`backend/lib/wsGateway.js`) at `/ws`. Protocol (JSON): the first message must be `{type:"auth", token}` (the JWT is never put in the URL); the server replies `ready`; `subscribe` replaces the symbol set and returns a `snapshot`; changed quotes arrive as `tick` messages containing only subscribed symbols; `ping`/`pong`. Protections: 5-second authentication timeout, origin check (same rule as CORS), at most 5 connections per user, at most the watchlist limit in symbols, 16 KB frames, a message-rate cap, heartbeat that drops dead connections, and the stream ends when the access token expires (close code 4002). Close codes: 4001 unauthorised, 4002 session expired, 4008 too many connections, 4009 flooding.
- **Dashboard** (`services/priceStream.js`, `hooks/usePriceStream.js`): one shared connection, exponential backoff with jitter (1 s up to 30 s), no retry after 4001/4002, ping every 20 s and a dead-connection check. `stockService` takes prices in this order: stream, then `GET /quotes` (one batched request), then the old client-side simulation only if the API is unreachable (with a 30 s circuit breaker so a failing API is not hammered). The watchlist header shows `Live · simulated`, `Reconnecting…` or `Not streaming`.

### Watchlist limit
`9 / 50 tracked` used to be a hard-coded label. The limit is now real: `MAX_WATCHLIST` (default 50, max 200) enforced by `POST /watchlist`, reported by `GET /limits`, shown in the dashboard, and the Add button is disabled when full. The Add Stock window now has "Show more" (it used to stop at the first 24 results) and marks stocks you already track. The catalog is still the 96 stocks in `backend/data/catalog.json`; a larger symbol universe needs a larger catalog (for example NSE's published list of equities) plus a price source for each symbol.

### Redis (optional)
`REDIS_URL` switches on:
1. **Shared cache** for AI summaries (keyed by symbol, data and price series; 12 h; identical simultaneous requests make one Gemini call) and real price history (6 h). Without Redis the same cache runs in memory.
2. **Rate limits** stored in Redis, so they are shared between servers and survive restarts. (Restarting a server no longer clears a block.)
3. **One price feed for several servers.** One server holds a short lease and generates ticks, the others apply the published ticks; if the leader crashes, another takes over within about 5 seconds; a late-starting server loads the current prices at once.

Redis is **fail-open**: if it is unreachable at startup or goes away later the API keeps working (memory cache, per-process rate limits, each server ticking on its own) and rejoins when Redis returns. Do not use Redis for orders, holdings or cash: their safety relies on MongoDB's atomic updates.

MongoDB queries here are small and indexed, so Redis does not make them noticeably faster; the wins are in not repeating slow work (Gemini, market-data requests) and in running more than one server.

## Operating notes
- **WebSockets and hosting:** the API must run on a host that supports long-lived connections (Render web services do; Vercel serverless functions do not). The dashboard derives the socket address from `REACT_APP_BACKEND_URL` (`https` becomes `wss`).
- **Production origins:** in production the WebSocket origin check uses `CORS_ORIGINS`, so the dashboard's address must be listed there.
- **Several servers:** set the same `REDIS_URL` on all of them. Without it each server runs its own random walk and two users on different servers would see different prices.
- **Shutdown:** `SIGTERM`/`SIGINT` closes the WebSocket clients politely, resigns the price-feed lease and closes Redis and MongoDB.

## Using real market data (not done on purpose)
The simulated feed is a deliberate choice for a public demo. To use real quotes, replace `step()` in the price hub with an adapter for your provider; the stream, `/quotes` and the order check need no changes. First check the licence: broker API keys are generally for the account holder's own use, one NSE-authorised vendor states that real-time data may not be shown on trading-education platforms, and NSE lists a fee for displaying even 15-minute-delayed data on a website or app. Also set `PRICE_CHECK=off` or widen `PRICE_TOLERANCE_PCT` if real prices can differ from the catalog.

## Tests
Backend: 213 tests (201 without Redis). `REDIS_TEST_URL=redis://127.0.0.1:6379 npm test` also runs 12 tests against a real Redis: shared cache, shared and persistent rate limits, leader election, crash take-over, and recovery after a Redis outage. The gateway tests use real sockets. Dashboard: 50 tests (stream reconnect logic, price source order, live watchlist updates). `npm run smoke` checks `/limits`, `/quotes` and a real WebSocket session against a running server.

## Diagnostics, and a bug they found

`npm run doctor` (see [HEALTH_CHECKS.md](HEALTH_CHECKS.md)) checks configuration, web tokens, MongoDB, Redis, the price feed and a running server. Running it against a server started while Redis was down exposed a real bug: the price bus waited forever to subscribe, so the API never began listening. It now starts in about 3 seconds without Redis, serves with an in-memory cache and per-process rate limits, and rejoins Redis by itself when it returns (restart the API to move rate limits back to Redis). `/health` now reports `redis-unavailable` honestly instead of `redis`.

`SIM_MAX_DEVIATION_PCT` (default 10) limits how far a simulated price may drift from its reference, and `npm run refresh-catalog` updates the reference prices from recent real closes, so the simulation can sit close to the market (it remains a simulation).

## Remaining work
Real market data with a proper licence; metrics and alerts (connections, tick lag, cache hit rate); load testing the gateway; a larger symbol universe; moving the JWT out of browser storage.
