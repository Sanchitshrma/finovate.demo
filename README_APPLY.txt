UPDATE 6 for finovate.demo: live prices (WebSocket), a real watchlist limit, optional Redis. Apply after updates 1-5.
Full explanation: docs/STAGE_4_REALTIME_AND_CACHE.md

1. Copy everything in this folder (backend/, dashboard/, docs/, README.md, TESTING.md) over your repo root. Replace when asked.
2. cd backend && npm install            (new packages: ws, ioredis, rate-limit-redis)
3. Nothing is required in .env. Optional new settings are documented in backend/.env.example (REDIS_URL, MAX_WATCHLIST, ...).
4. Restart the backend, restart the dashboard, hard-refresh the browser.
5. Test:
     cd backend && npm test                  -> 165 pass, 12 skipped (the Redis ones)
     (optional, needs Redis)  REDIS_TEST_URL=redis://127.0.0.1:6379 npm test      -> 177 pass
     cd dashboard && CI=true npm test -- --watchAll=false                         -> 50 pass
     cd backend && npm run dev   then, in a second terminal:  npm run smoke       -> ~43 checks
6. Open the dashboard: the watchlist header should show "● Live · simulated" and prices should move on their own.
