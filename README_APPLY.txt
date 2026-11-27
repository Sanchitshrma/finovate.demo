UPDATE 7 for finovate.demo: health checks (npm run doctor), a price-refresh tool, and a fix for the API hanging at startup when Redis is down.
Apply after updates 1-6. Guide: docs/HEALTH_CHECKS.md

1. Copy everything in this folder (backend/, docs/, README.md, TESTING.md) over your repo root. Replace when asked.
2. No new packages. Restart the backend.
3. Check everything:        cd backend && npm run doctor
   (add  -- --ai  to test the Gemini key,  -- --offline  to skip internet checks)
4. Bring prices closer to the market (optional, needs internet; still simulated):
        cd backend && npm run refresh-catalog -- --dry-run      # look first
        cd backend && npm run refresh-catalog                   # then apply
   then add SIM_MAX_DEVIATION_PCT=2 to backend/.env and restart backend + dashboard.
5. Tests:  cd backend && npm test    -> 201 pass, 12 skipped (needs Redis for those)
