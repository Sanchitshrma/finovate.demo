UPDATE 5 for finovate.demo: fixes the "Too many requests" error. Apply after updates 1-4.

1. Copy everything in this folder (dashboard/, docs/, TESTING.md) over your repo root. Replace when asked.
2. RESTART THE BACKEND (npm run dev). Its rate-limit counters live in memory, so this clears the current block immediately.
3. Restart the dashboard (npm start) and hard-refresh the browser.
4. cd dashboard && CI=true npm test -- --watchAll=false     -> 12 passed
