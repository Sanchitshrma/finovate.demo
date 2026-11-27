# Troubleshooting sign-in

How sign-in works: the landing site calls `POST /login`, receives a one-time **handoff code**, and sends the browser to
`<dashboard>?handoff=<code>`. The dashboard exchanges the code for a token (`POST /auth/handoff/exchange`), then calls `/verify`.
When any step fails you now see a message; use it to find the row below.

To see exactly where it stops, open the browser DevTools (Network tab) and sign in: you should see
`/login` 200 -> a navigation to the dashboard -> `/auth/handoff/exchange` 200 -> `/verify` 200.

| What you see | Cause | Fix |
|---|---|---|
| Backend terminal prints `Invalid configuration:` and exits | `JWT_SECRET` missing, under 32 characters, or a placeholder; or `MONGODB_URL` missing | Put a real secret in `backend/.env` (`openssl rand -hex 32`) |
| Toast: "Cannot reach the API at ..." | Backend not running, wrong `REACT_APP_BACKEND_URL`, or (production) the site is not in `CORS_ORIGINS` | Start the backend; fix the URL; in production set `CORS_ORIGINS` to the exact front-end URLs and `NODE_ENV=production` |
| Toast: "The dashboard address (...) is invalid or is the same as this site" | `REACT_APP_DASHBOARD_URL` in `frontend/.env` points at the landing site itself, usually because both apps ended up on port 3000 | Landing: `PORT=3001`, `REACT_APP_DASHBOARD_URL=http://localhost:3000`. Dashboard: `PORT=3000`. **Restart both** (React reads `.env` only at start) |
| Sent back to sign-in with "We could not start your dashboard session" | The code was rejected: the dashboard talks to a different backend than the landing site, the code was used twice, or more than 60 s passed | Make `REACT_APP_BACKEND_URL` identical in `frontend/.env` and `dashboard/.env`; sign in again |
| Sent back to sign-in with "Your session has ended" | The access token expired (1 hour by default) or the backend secret changed | Sign in again |
| "Too many requests. Please try again later." on any page (including AI Insights) | The API's general limit (300 requests per 15 minutes per address) was used up. The cause used to be a bug in the watchlist panel that re-requested `/watchlist` about 27 times a second (fixed in update 5). The block lasts up to 15 minutes | Restart the backend to clear it immediately (the counters live in memory), or wait. If it comes back, open DevTools -> Network and look for a request repeating many times a second: that is a bug, not normal use |
| Toast: "Too many sign-in attempts" | 10 wrong passwords in 15 minutes from one address (successful logins are not counted) | Wait a few minutes. For local testing only: `RATE_LIMIT_DISABLED=true` in `backend/.env` |
| Watchlist says `Not streaming` or stays on `Reconnecting…` | The WebSocket cannot connect: backend not running, a proxy/host without WebSocket support, `CORS_ORIGINS` (production) missing the dashboard address, or the session ended | Prices still refresh through the REST fallback, so the app keeps working. Check the backend terminal and DevTools -> Network -> WS. `Signed out` means sign in again |
| Backend prints `Redis is not reachable at startup` or `rate limits are per-process` | `REDIS_URL` is set but Redis was not reachable when the API started | The API runs without Redis. Fix `REDIS_URL` / start Redis and restart the API (rate limits only switch to Redis at startup) |
| Prices do not match the real market | They are simulated around old reference prices (by design) | See "Why prices differ from the real market" in docs/HEALTH_CHECKS.md; `npm run refresh-catalog` brings the reference prices up to date |
| `/health` says `"cache":"redis-unavailable"` | `REDIS_URL` is set but Redis cannot be reached; the API keeps working without it | Start Redis or fix `REDIS_URL`, then restart the API |
| Not sure what is wrong | Anything | Run `cd backend && npm run doctor` |
| Two servers show different prices | They are not sharing Redis, so each runs its own simulated feed | Set the same `REDIS_URL` on all servers |
| "Your watchlist is full" | `MAX_WATCHLIST` reached (default 50) | Remove a stock, or raise `MAX_WATCHLIST` on the backend |
| "Invalid email or password" for an account that used to work | Wrong password, or the account is in a different database (`MONGODB_URL`) | Check `MONGODB_URL`; run `npm run check-data` |

Local development: any `http://localhost:<port>` or `http://127.0.0.1:<port>` origin is accepted by the API, so a front-end that React
moved to port 3002 still works. In production only the origins in `CORS_ORIGINS` are accepted.
