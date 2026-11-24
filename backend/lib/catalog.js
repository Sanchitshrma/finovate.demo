const catalog = require("../data/catalog.json");

const isTradable = (symbol) => Object.prototype.hasOwnProperty.call(catalog, symbol);
const getReferencePrice = (symbol) => (isTradable(symbol) ? catalog[symbol] : null);

/**
 * The client supplies the order price, so the server only accepts it when it is near
 * a reference price it knows. This stops "buy at ₹0.01" tampering. The complete fix is
 * server-side quotes; this is the pragmatic first line of defence for a simulator.
 */
function checkPrice(symbol, price, { priceCheckEnabled, priceTolerancePct }, liveReference) {
  const catalogRef = getReferencePrice(symbol);
  if (catalogRef === null) return { ok: false, message: "This stock is not available in the demo." };
  // Prefer the live price from the price hub; fall back to the static catalog price.
  const ref = Number.isFinite(liveReference) && liveReference > 0 ? liveReference : catalogRef;
  if (!priceCheckEnabled) return { ok: true };
  const lo = ref * (1 - priceTolerancePct / 100);
  const hi = ref * (1 + priceTolerancePct / 100);
  if (price < lo || price > hi) {
    return { ok: false, message: `Price is outside the allowed range for ${symbol} (${lo.toFixed(2)} – ${hi.toFixed(2)}).` };
  }
  return { ok: true };
}

module.exports = { isTradable, getReferencePrice, checkPrice };
