/**
 * Input validation. Each function returns { ok: true, value } or { ok: false, message }.
 * Messages match the ones the API already returned so the front-ends keep working.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.&-]{0,19}$/;

const MAX_QTY = 100000;
const MAX_PRICE = 10000000;

const fail = (message) => ({ ok: false, message });
const ok = (value) => ({ ok: true, value });
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function validateEmail(email) {
  const value = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (value.length > 254 || !EMAIL_RE.test(value)) return fail("Enter a valid email address.");
  return ok(value);
}

function passwordProblem(password) {
  if (typeof password !== "string" || password.length < 10 || password.length > 128) {
    return "Password must be between 10 and 128 characters.";
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return "Password must include uppercase, lowercase, and number characters.";
  }
  return null;
}

function validateSignup(body = {}) {
  const email = validateEmail(body.email);
  if (!email.ok) return email;
  const problem = passwordProblem(body.password);
  if (problem) return fail(problem);
  return ok({ email: email.value, password: body.password });
}

// Login does not enforce the strength rules, so accounts created earlier still work.
function validateLogin(body = {}) {
  const rawEmail = typeof body.email === "string" ? body.email.trim() : "";
  const email = rawEmail.toLowerCase();
  const password = body.password;
  if (!email || typeof password !== "string" || !password) return fail("Email and password are required");
  return ok({ email, rawEmail, password });
}

function validateSymbol(symbol) {
  const value = typeof symbol === "string" ? symbol.trim().toUpperCase() : "";
  if (!SYMBOL_RE.test(value)) return fail("Enter a valid stock symbol.");
  return ok(value);
}

function validateOrder(body = {}) {
  const name = validateSymbol(body.name);
  if (!name.ok) return name;

  // Accept numbers or plain numeric strings only (Number([5]) or Number(true) would sneak through otherwise).
  const toNum = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN);
  const qty = toNum(body.qty);
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > MAX_QTY) {
    return fail("Quantity must be a whole number between 1 and 100,000.");
  }
  const price = toNum(body.price);
  if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) return fail("Price must be a positive number.");

  const mode = typeof body.mode === "string" ? body.mode.trim().toUpperCase() : "";
  if (mode !== "BUY" && mode !== "SELL") return fail("Order mode must be BUY or SELL.");

  return ok({ name: name.value, qty, price: round2(price), mode });
}

function validateInsightsRequest(body = {}) {
  const symbol = validateSymbol(body.symbol);
  if (!symbol.ok) return symbol;

  const history = body.history;
  if (!Array.isArray(history) || history.length > 1500) return fail("Price history must contain at most 1500 records.");
  if (history.length < 2) return fail("At least two price points are required.");

  const points = [];
  for (const p of history) {
    const date = new Date(p && p.date);
    const close = Number(p && p.close);
    if (Number.isNaN(date.getTime()) || !Number.isFinite(close) || close <= 0) {
      return fail("Price history contains an invalid record.");
    }
    points.push({ date, close });
  }
  points.sort((a, b) => a.date - b.date);

  const extra = typeof body.extraContext === "string" ? body.extraContext.slice(0, 300) : "";
  // Tells the model whether the prices are real daily closes or the demo simulation.
  const dataSource = body.dataSource === "market" ? "market" : "simulated";
  return ok({ symbol: symbol.value, points, extraContext: extra, dataSource });
}

module.exports = { validateEmail, validateSignup, validateLogin, validateSymbol, validateOrder, validateInsightsRequest, passwordProblem, round2, MAX_QTY };
