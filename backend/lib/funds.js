const { round2 } = require("./validation");

/**
 * Legacy accounts were created before the cash ledger existed. On first use we give
 * them the starting balance minus what their holdings cost. The `$exists: false`
 * filter makes this atomic and idempotent (it can never run twice).
 */
async function ensureCash(models, config, userId) {
  const holdings = await models.Holdings.find({ userId });
  const invested = holdings.reduce((sum, h) => sum + h.avg * h.qty, 0);
  const initial = Math.max(0, round2(config.startingBalance - invested));
  await models.Users.updateOne({ _id: userId, cash: { $exists: false } }, { $set: { cash: initial } });
}

async function getFunds(models, config, userId) {
  await ensureCash(models, config, userId);
  const user = await models.Users.findOne({ _id: userId });
  return { openingBalance: config.startingBalance, cash: round2(user.cash) };
}

module.exports = { ensureCash, getFunds };
