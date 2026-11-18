#!/usr/bin/env node
/**
 * READ-ONLY pre-flight check. Run it BEFORE starting the new backend for the first time.
 * It looks for existing data that would stop the new unique indexes from building
 * (duplicate holdings / duplicate emails) and reports what will be migrated automatically.
 *
 *   cd backend && npm run check-data
 */
require("dotenv").config();
const mongoose = require("mongoose");
const models = require("../models");

const line = (ok, text) => console.log(`${ok ? "  ✓" : "  ✗"} ${text}`);

(async () => {
  if (!process.env.MONGODB_URL) {
    console.error("MONGODB_URL is not set (create backend/.env first).");
    process.exit(2);
  }
  await mongoose.connect(process.env.MONGODB_URL);
  let blocking = 0;
  console.log("\nFinovate data pre-flight (read-only)\n");

  // 1. Duplicate holdings: would block the unique (userId, name) index.
  const dupHoldings = await models.Holdings.aggregate([
    { $group: { _id: { userId: "$userId", name: "$name" }, n: { $sum: 1 }, ids: { $push: "$_id" } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  line(dupHoldings.length === 0, `Duplicate holdings rows: ${dupHoldings.length}`);
  dupHoldings.forEach((d) => console.log(`      user ${d._id.userId} / ${d._id.name}: ${d.n} rows (${d.ids.join(", ")})`));
  if (dupHoldings.length) blocking++;

  // 2. Duplicate emails (ignoring case): the new code treats them as one account.
  const dupEmails = await models.Users.aggregate([
    { $group: { _id: { $toLower: "$email" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  line(dupEmails.length === 0, `Emails registered more than once (any casing): ${dupEmails.length}`);
  dupEmails.forEach((d) => console.log(`      ${d._id}: ${d.n} accounts`));
  if (dupEmails.length) blocking++;

  // 3. Invalid holdings rows.
  const badHoldings = await models.Holdings.countDocuments({
    $or: [{ qty: { $not: { $gt: 0 } } }, { avg: { $not: { $gt: 0 } } }],
  });
  line(badHoldings === 0, `Holdings with zero/negative/missing qty or avg: ${badHoldings}`);

  // 4. Informational: handled automatically, nothing to do.
  const noCash = await models.Users.countDocuments({ cash: { $exists: false } });
  const mixedCase = await models.Users.countDocuments({ email: { $regex: /[A-Z]/ } });
  const total = await models.Users.countDocuments({});
  console.log(`\n  Info: ${total} users; ${noCash} will get a cash balance on first use (starting balance minus cost of holdings);`);
  console.log(`        ${mixedCase} have upper-case letters in their email (login still works; new signups are lower-cased).`);

  console.log(
    blocking
      ? "\nRESULT: fix the ✗ items above before starting the new backend (merge duplicate rows / accounts in MongoDB).\n"
      : "\nRESULT: safe to start the new backend.\n"
  );
  await mongoose.disconnect();
  process.exit(blocking ? 1 : 0);
})().catch((e) => {
  console.error("Check failed:", e.message);
  process.exit(2);
});
