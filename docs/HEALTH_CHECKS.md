# Checking that everything works

## The one command: `npm run doctor`

```bash
cd backend
npm run doctor                          # everything, plus the server on http://localhost:<PORT> if it is running
npm run doctor -- --url https://your-api.example.com   # a specific server (use that server's JWT settings)
npm run doctor -- --ai                  # also makes one tiny Gemini request to test the key
npm run doctor -- --offline             # skip the checks that need internet
```

It prints `✓` passed, `!` warning, `✗` failed, `i` information, explains each problem and says how to fix it, and exits with code 1 if anything failed.

| Section | What it checks |
|---|---|
| Configuration | `.env` loads; the JWT secret is strong and varied; CORS origins; Gemini key present; rate limiting not switched off in production |
| Web tokens (JWT) | Signs a token and checks that **9 kinds of forged token are rejected**: tampered signature, tampered payload, wrong secret, expired, wrong issuer, wrong audience, wrong type, algorithm `none`, wrong algorithm |
| Price feed | The price hub produces moving prices that stay within the allowed band |
| MongoDB | Reachable, ping time, collections and document counts, and the important indexes (unique email, one holding per stock, one watchlist entry per stock, handoff-code expiry) |
| Redis | Reachable, ping time, write/read round trip, version and memory, which keys Finovate keeps (`ai`, `hist`, `rl`, `hub`), and which server currently leads the live-price feed |
| Real market history | Fetches TCS from the configured provider; warns if unreachable or stale |
| Running server | `/health`; the server **accepts a token signed with your `.env` and rejects forged and expired ones** (so a different `JWT_SECRET` between your `.env` and the running server is caught immediately); protected routes need a token; CORS allows your front-end and refuses others; `/quotes`; a real **WebSocket** session (sign in, snapshot, live ticks, forged token refused, unknown origin refused) |

Run it after changing `.env`, after deploying, and whenever something feels off. `npm run smoke` is the complementary check: it creates a throw-away user and exercises sign-up, orders, cash, concurrency and the live stream end to end.

## Web tokens (JWT): how they work here, and how to look at one

1. Signing in returns a single-use **handoff code** (valid 60 s). The dashboard exchanges it once for an **access token**: a JWT signed with `JWT_SECRET` (HS256), valid for `JWT_EXPIRES_IN` (default 1 hour), carrying the user id, `iss`, `aud` and `tokenType: "access"`.
2. Every API call sends `Authorization: Bearer <token>`. The WebSocket sends the token in its first message, never in the URL.
3. Expired or invalid tokens get `401`, and the dashboard sends you back to sign in with a message.

Look at a token (locally; **never paste a real token into a website** such as jwt.io):

```bash
# 1. In the browser: DevTools -> Application -> Local Storage -> http://localhost:3000 -> copy the value of "token"
# 2. Decode it on your own machine (this only reads it; it does not verify it):
node -e "const [h,p]=process.argv[1].split('.').slice(0,2).map(x=>JSON.parse(Buffer.from(x,'base64url'))); console.log(h); console.log(p); console.log('expires:', new Date(p.exp*1000).toString())" "PASTE_TOKEN_HERE"
```

Quick manual tests:
- No token: `curl -i localhost:8000/allHoldings` -> `401`.
- Garbage token: `curl -i -H "Authorization: Bearer abc" localhost:8000/verify` -> `401`.
- Expiry: set `JWT_EXPIRES_IN=1m` in `backend/.env`, restart, sign in, wait two minutes and click anything: you should land on the sign-in page with "Your session has ended".
- The address bar after signing in must never show `?token=` (it uses a one-time `?handoff=` code that is removed immediately).

## Redis: what to look at

`/health` tells the truth: `"cache":"redis"` (connected), `"memory"` (no `REDIS_URL`), or `"redis-unavailable"` (configured but down: the app keeps running without it). `"prices"` is `leader`, `follower` or `local`.

```bash
redis-cli ping                                         # PONG
redis-cli --scan --pattern 'finovate:v1:*' | head      # everything Finovate keeps
redis-cli get  finovate:v1:hub:leader                  # which server leads the price feed
redis-cli pttl finovate:v1:hub:leader                  # time left on its lease (renewed every second)
redis-cli subscribe finovate:v1:hub:ticks              # watch live price ticks go by as JSON
redis-cli hgetall finovate:v1:hub:quotes | head        # latest price per stock
redis-cli ttl 'finovate:v1:ai:<hash>'                  # how long an AI summary stays cached
```

Things to try: ask for the same AI summary twice (the second response has header `X-Cache: HIT`); stop Redis and use the app (it keeps working, `/health` says `redis-unavailable`); start Redis again (the price feed rejoins by itself; restart the API so rate limits move back to Redis).

## Why prices differ from the real market

They are **simulated**, so they will not match any market screen:

1. Each stock has a fixed *reference price* stored in two files (`dashboard/src/data/data.js` and `backend/data/catalog.json`). These were a snapshot from long ago, so they are out of date.
2. The price hub moves each price randomly around its reference, never further than `SIM_MAX_DEVIATION_PCT` (default 10%).
3. The percentage change shown is measured against that reference, not against yesterday's real close.
4. On the AI page the chart uses **real** daily history when the market-data provider is reachable, so the chart's latest price can differ from the watchlist price on the same screen.

To make them closer (still simulated, never live):

```bash
cd backend
npm run refresh-catalog -- --dry-run     # shows old -> new for all 96 stocks, writes nothing
npm run refresh-catalog                  # updates data.js and catalog.json (run on a machine with internet)
# then in backend/.env:  SIM_MAX_DEVIATION_PCT=2     and restart backend + dashboard
```

The refresh skips any change over 60% (a likely split or wrong ticker) and reports failures without touching those stocks. Showing real exchange data to other people usually needs a data licence: see `docs/STAGE_4_REALTIME_AND_CACHE.md`.

## Checklist after a deploy

1. `npm run doctor -- --url https://your-api` using the production settings: no `✗`.
2. `npm run smoke -- https://your-api`: all checks pass.
3. In the browser DevTools -> Network -> WS: a `/ws` connection stays open and shows `tick` messages.
4. `/health` shows `"cache":"redis"` if you use Redis, and exactly one server reports `"prices":"leader"`.
5. `NODE_ENV=production`, `CORS_ORIGINS` lists only your real front-end addresses, `JWT_SECRET` is long and random, and `RATE_LIMIT_DISABLED` is not set.
