/**
 * Refreshes the reference prices in dashboard/src/data/data.js (and regenerates backend/data/catalog.json)
 * from a source of recent closing prices. Pure logic: the caller supplies `fetchLastClose(symbol)`.
 *
 * Safety: a price that fails validation, or that would move more than `maxChangePct` (default 60%),
 * is NOT applied and is reported instead, because a wild jump is usually a data error (a split, a wrong ticker).
 */
const ENTRY_RE = /(name:\s*"([A-Z0-9&.\-]+)",\s*price:\s*)([0-9]+(?:\.[0-9]+)?)/g;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\&-]/g, "\\$&");

function parseEntries(dataJsText) {
  const entries = [];
  for (const m of dataJsText.matchAll(ENTRY_RE)) entries.push({ symbol: m[2], price: Number(m[3]) });
  return entries;
}

function toCatalog(dataJsText) {
  const catalog = {};
  for (const e of parseEntries(dataJsText)) catalog[e.symbol] = e.price;
  return catalog;
}

async function refreshCatalog({ dataJsText, fetchLastClose, symbols = null, maxChangePct = 60, delayMs = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onProgress = () => {} }) {
  const entries = parseEntries(dataJsText).filter((e) => !symbols || symbols.includes(e.symbol));
  let text = dataJsText;
  const updated = [], unchanged = [], failed = [], skipped = [];

  for (let i = 0; i < entries.length; i++) {
    const { symbol, price: oldPrice } = entries[i];
    try {
      const got = await fetchLastClose(symbol);
      const price = Number(got && got.price);
      if (!Number.isFinite(price) || price <= 0) throw new Error("invalid price from source");
      const rounded = Math.round(price * 100) / 100;
      const changePct = ((rounded - oldPrice) / oldPrice) * 100;
      if (Math.abs(changePct) > maxChangePct) {
        skipped.push({ symbol, old: oldPrice, new: rounded, changePct, reason: `change of ${changePct.toFixed(1)}% exceeds ${maxChangePct}% (split or wrong ticker?)` });
      } else if (rounded === oldPrice) {
        unchanged.push({ symbol, price: oldPrice, date: got.date });
      } else {
        text = text.replace(new RegExp(`(name:\\s*"${escapeRe(symbol)}",\\s*price:\\s*)([0-9]+(?:\\.[0-9]+)?)`), `$1${rounded}`);
        updated.push({ symbol, old: oldPrice, new: rounded, changePct, date: got.date });
      }
    } catch (e) {
      failed.push({ symbol, reason: e.message });
    }
    onProgress(i + 1, entries.length, symbol);
    if (delayMs && i < entries.length - 1) await sleep(delayMs);
  }
  return { text, catalog: toCatalog(text), updated, unchanged, failed, skipped, total: entries.length };
}

module.exports = { refreshCatalog, parseEntries, toCatalog };
