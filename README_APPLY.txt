Changes for the finovate.demo repo. Full explanation: docs/STAGE_3_ORDER_INTEGRITY.md. Testing guide: TESTING.md

1. git checkout -b improvements
2. Copy everything in this folder (backend/, dashboard/, frontend/, docs/, README.md, TESTING.md) over your repo root. Replace when asked.
3. Delete the files listed in FILES_TO_DELETE.txt (old Zerodha-derived images). From the repo root:
      while read f; do rm -f "$f"; done < path/to/FILES_TO_DELETE.txt
4. cd backend && npm install
5. Create backend/.env from backend/.env.example. JWT_SECRET must be 32+ random chars (openssl rand -hex 32).
6. cd backend && npm test      -> 87 tests pass
   cd backend && npm run check-data   (reads your real database; fix any X items first)
   cd backend && npm run dev          then, in a second terminal: npm run smoke
