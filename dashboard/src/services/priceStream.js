/**
 * Live price stream over WebSocket (the API's /ws endpoint).
 *
 * One shared connection for the whole dashboard. It authenticates with the JWT in the FIRST message
 * (never in the URL), subscribes to the symbols it is told about, keeps the latest quote per symbol,
 * and reconnects with exponential backoff. If it cannot connect, nothing breaks: prices simply come
 * from the REST fallback in stockService instead.
 *
 * Status: idle | connecting | live | reconnecting | unauthorized
 */
const DEFAULT_API =
  process.env.REACT_APP_BACKEND_URL ||
  (process.env.NODE_ENV === "production" ? "https://finovate-uh8i.onrender.com" : "http://localhost:8000");

export const wsUrlFor = (apiUrl) => apiUrl.replace(/\/+$/, "").replace(/^http/i, "ws") + "/ws";

export class PriceStream {
  constructor({
    url = wsUrlFor(DEFAULT_API),
    getToken = () => localStorage.getItem("token"),
    WebSocketImpl = typeof WebSocket !== "undefined" ? WebSocket : null,
    now = () => Date.now(),
    random = Math.random,
  } = {}) {
    this.url = url;
    this.getToken = getToken;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.random = random;

    this.ws = null;
    this.status = "idle";
    this.symbols = [];
    this.quotes = new Map(); // symbol -> { ...quote, receivedAt }
    this.listeners = new Set();
    this.statusListeners = new Set();
    this.wantOpen = false;
    this.ready = false;
    this.attempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastMessageAt = 0;
  }

  /** Tell the stream which symbols are wanted. Safe to call as often as you like. */
  setSymbols(symbols) {
    const next = [...new Set((symbols || []).map((s) => String(s).trim().toUpperCase()).filter(Boolean))].sort();
    const same = next.length === this.symbols.length && next.every((s, i) => s === this.symbols[i]);
    if (same && (this.wantOpen || next.length === 0)) return;
    this.symbols = next;
    if (next.length === 0) { this.close(); return; }
    if (this.ready) this._sendSubscribe();
    this._ensureConnected();
  }

  onQuotes(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  onStatus(fn) { this.statusListeners.add(fn); return () => this.statusListeners.delete(fn); }
  getQuote(symbol) { return this.quotes.get(String(symbol).toUpperCase()) || null; }
  getAllQuotes() { return Object.fromEntries(this.quotes); }
  isFresh(symbol, maxAgeMs = 5000) {
    const q = this.getQuote(symbol);
    return Boolean(q) && this.status === "live" && this.now() - q.receivedAt <= maxAgeMs;
  }

  close() {
    this.wantOpen = false;
    this.ready = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._stopPing();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = null; ws.onmessage = null; ws.onerror = null; ws.onopen = null;
      try { ws.close(1000, "client closing"); } catch (_) { /* already closed */ }
    }
    this._setStatus("idle");
  }

  // ── internals ───────────────────────────────────────────────────
  _setStatus(status) {
    if (status === this.status) return;
    this.status = status;
    this.statusListeners.forEach((fn) => { try { fn(status); } catch (_) {} });
  }

  _ensureConnected() {
    if (!this.WebSocketImpl) return;           // no WebSocket support: REST fallback only
    this.wantOpen = true;
    if (this.ws || this.reconnectTimer) return; // already connecting/open/waiting to retry
    this._connect();
  }

  _connect() {
    const token = this.getToken();
    if (!token) { this.wantOpen = false; this._setStatus("idle"); return; }
    this._setStatus(this.attempt === 0 ? "connecting" : "reconnecting");

    let ws;
    try { ws = new this.WebSocketImpl(this.url); } catch (_) { this._scheduleReconnect(); return; }
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));
    ws.onmessage = (event) => this._onMessage(event.data);
    ws.onerror = () => { /* a close event always follows; handled there */ };
    ws.onclose = (event) => this._onClose(event);
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    this.lastMessageAt = this.now();
    if (msg.type === "ready") {
      this.ready = true;
      this.attempt = 0;
      this._setStatus("live");
      this._sendSubscribe();
      this._startPing();
    } else if ((msg.type === "snapshot" || msg.type === "tick") && Array.isArray(msg.quotes)) {
      const receivedAt = this.now();
      for (const q of msg.quotes) this.quotes.set(q.symbol, { ...q, receivedAt });
      this.listeners.forEach((fn) => { try { fn(msg.quotes); } catch (_) {} });
    } else if (msg.type === "error") {
      console.warn("Price stream:", msg.message);
    }
  }

  _onClose(event) {
    this.ws = null;
    this.ready = false;
    this._stopPing();
    // 4001 = not authorised, 4002 = session expired: retrying with the same token cannot succeed.
    if (event && (event.code === 4001 || event.code === 4002)) {
      this.wantOpen = false;
      this._setStatus("unauthorized");
      return;
    }
    if (this.wantOpen) this._scheduleReconnect(); else this._setStatus("idle");
  }

  _scheduleReconnect() {
    this._setStatus("reconnecting");
    const base = Math.min(30000, 1000 * 2 ** this.attempt);
    const delay = Math.round(base * (0.5 + this.random() / 2)); // jitter so many tabs don't reconnect in lockstep
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.wantOpen && !this.ws) this._connect();
    }, delay);
  }

  _sendSubscribe() {
    if (this.ws && this.ready) this.ws.send(JSON.stringify({ type: "subscribe", symbols: this.symbols }));
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.ws) return;
      // Nothing heard for a long while: the connection is dead even if the browser has not noticed.
      if (this.now() - this.lastMessageAt > 45000) { try { this.ws.close(); } catch (_) {} return; }
      try { this.ws.send(JSON.stringify({ type: "ping" })); } catch (_) {}
    }, 20000);
  }

  _stopPing() { clearInterval(this.pingTimer); this.pingTimer = null; }
}

const priceStream = new PriceStream();
export default priceStream;
