const { HttpError } = require("./HttpError");
const { checkPrice } = require("./catalog");
const { ensureCash } = require("./funds");
const { round2 } = require("./validation");

const MAX_RETRIES = 5;
const isDuplicateKey = (e) => e && (e.code === 11000 || e.code === "11000");

/**
 * BUY: add to a holding with a new weighted-average cost.
 * Uses optimistic concurrency: the update only succeeds if qty is still what we
 * read, otherwise we re-read and retry. Two simultaneous buys can never overwrite each other.
 */
async function addToHolding(Holdings, userId, name, qty, price) {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const existing = await Holdings.findOne({ userId, name });

    if (!existing) {
      try {
        await Holdings.create({ userId, name, qty, avg: price, price, net: "0.00%", day: "0.00%" });
        return;
      } catch (e) {
        if (isDuplicateKey(e)) continue; // someone created it first; loop and update instead
        throw e;
      }
    }

    const newQty = existing.qty + qty;
    const newAvg = Math.round(((existing.avg * existing.qty + price * qty) / newQty) * 10000) / 10000;
    const updated = await Holdings.findOneAndUpdate(
      { _id: existing._id, qty: existing.qty },
      { $set: { qty: newQty, avg: newAvg, price } },
      { new: true }
    );
    if (updated) return;
  }
  throw new HttpError(409, "Your order conflicted with another one. Please try again.");
}

/**
 * Places a simulated order. Order of operations is chosen so a failure can never
 * create money or shares out of thin air:
 *   BUY : reserve cash (atomic, guarded) -> update holding -> (refund cash if that fails) -> record order
 *   SELL: take shares (atomic, guarded)  -> credit cash -> record order
 */
async function placeOrder({ models, config, priceHub = null }, userId, order) {
  const { name, qty, price, mode } = order;

  const live = priceHub ? priceHub.getQuote(name) : null;
  const priceCheck = checkPrice(name, price, config, live ? live.price : undefined);
  if (!priceCheck.ok) throw new HttpError(400, priceCheck.message);

  await ensureCash(models, config, userId);
  const value = round2(qty * price);

  if (mode === "BUY") {
    const reserved = await models.Users.findOneAndUpdate(
      { _id: userId, cash: { $gte: value } },
      { $inc: { cash: -value } },
      { new: true }
    );
    if (!reserved) throw new HttpError(400, "Insufficient virtual funds for this order.");

    try {
      await addToHolding(models.Holdings, userId, name, qty, price);
    } catch (e) {
      await models.Users.findOneAndUpdate({ _id: userId }, { $inc: { cash: value } }); // refund
      throw e;
    }
  } else {
    const updated = await models.Holdings.findOneAndUpdate(
      { userId, name, qty: { $gte: qty } },
      { $inc: { qty: -qty }, $set: { price } },
      { new: true }
    );
    if (!updated) {
      const owned = await models.Holdings.findOne({ userId, name });
      throw new HttpError(400, owned ? "Insufficient quantity to sell" : "You don't own this stock");
    }
    if (updated.qty === 0) {
      // Guarded so a buy that slipped in meanwhile is not deleted.
      await models.Holdings.deleteOne({ _id: updated._id, qty: 0 });
    }
    await models.Users.findOneAndUpdate({ _id: userId }, { $inc: { cash: value } });
  }

  try {
    await models.Orders.create({ userId, name, qty, price, mode, date: new Date() });
  } catch (e) {
    // The trade itself succeeded; losing only the history row should not undo it.
    console.error("Order executed but history row failed to save:", e);
  }
}

module.exports = { placeOrder, addToHolding };
