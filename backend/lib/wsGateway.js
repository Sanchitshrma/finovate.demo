/**
 * WebSocket gateway: streams live quotes from the price hub to signed-in browsers.
 *
 * Protocol (JSON text frames), path /ws:
 *   client -> {type:"auth", token}              must be the FIRST message, within 5 s
 *   server -> {type:"ready", maxSymbols, serverTime}
 *   client -> {type:"subscribe", symbols:[..]}  REPLACES the subscription set (idempotent)
 *   server -> {type:"snapshot", quotes:[..], ignored:[..]}
 *   server -> {type:"tick", quotes:[..]}        only changed quotes for subscribed symbols
 *   client -> {type:"ping"}  server -> {type:"pong"}
 * Close codes: 4001 unauthorized/timeout, 4002 session expired, 4008 too many connections, 4009 flooding.
 *
 * The JWT travels in the first message, never in the URL (URLs end up in logs and history).
 */
const { WebSocketServer } = require("ws");
const { verifyAccessToken } = require("../middleware/auth");
const { validateSymbol } = require("./validation");

function attachGateway({ server, config, hub, logger = console, path = "/ws", heartbeatMs = 30000, authTimeoutMs = 5000 }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const clients = new Set();
  const perUser = new Map();

  const originAllowed = (origin) =>
    !origin ||
    config.corsOrigins.includes(origin) ||
    (!config.isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)); // same rule as CORS

  server.on("upgrade", (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, "http://localhost").pathname; } catch (_) { socket.destroy(); return; }
    if (pathname !== path) { socket.destroy(); return; }
    if (!originAllowed(req.headers.origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    const client = { ws, user: null, symbols: new Set(), times: [], expTimer: null };
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });

    const send = (obj) => {
      // A slow client must not make the server buffer without limit: drop, the next tick supersedes it.
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(JSON.stringify(obj));
    };
    client.send = send;

    const authTimer = setTimeout(() => ws.close(4001, "Authentication timeout"), authTimeoutMs);
    if (authTimer.unref) authTimer.unref();

    ws.on("message", (data) => {
      const t = Date.now();
      client.times = client.times.filter((x) => t - x < 10000);
      client.times.push(t);
      if (client.times.length > 30) { ws.close(4009, "Too many messages"); return; }

      let msg;
      try { msg = JSON.parse(data.toString()); } catch (_) { send({ type: "error", message: "Invalid JSON" }); return; }
      if (!msg || typeof msg.type !== "string") { send({ type: "error", message: "Invalid message" }); return; }

      if (!client.user) {
        if (msg.type !== "auth") { ws.close(4001, "Authenticate first"); return; }
        let user;
        try { user = verifyAccessToken(typeof msg.token === "string" ? msg.token : "", config); }
        catch (_) { ws.close(4001, "Invalid or expired token"); return; }

        const open = perUser.get(user.id) || 0;
        if (open >= config.wsMaxConnectionsPerUser) { ws.close(4008, "Too many connections"); return; }
        perUser.set(user.id, open + 1);
        client.user = user;
        clearTimeout(authTimer);
        clients.add(client);
        // End the stream exactly when the access token expires.
        const ms = Math.min(Math.max(0, user.exp * 1000 - Date.now()), 2 ** 31 - 1);
        client.expTimer = setTimeout(() => ws.close(4002, "Session expired"), ms);
        if (client.expTimer.unref) client.expTimer.unref(); // never keep the process alive just for this
        send({ type: "ready", maxSymbols: config.maxWatchlist, serverTime: Date.now() });
        return;
      }

      if (msg.type === "ping") { send({ type: "pong" }); return; }

      if (msg.type === "subscribe") {
        if (!Array.isArray(msg.symbols) || msg.symbols.length > config.maxWatchlist) {
          send({ type: "error", message: `Subscribe to at most ${config.maxWatchlist} symbols` });
          return;
        }
        const valid = [];
        const ignored = [];
        for (const raw of msg.symbols) {
          const s = validateSymbol(raw);
          if (s.ok && hub.has(s.value)) valid.push(s.value); else ignored.push(String(raw).slice(0, 20));
        }
        client.symbols = new Set(valid);
        send({ type: "snapshot", quotes: hub.getQuotes(valid), ignored });
        return;
      }

      send({ type: "error", message: "Unknown message type" });
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      clearTimeout(client.expTimer);
      if (client.user) {
        clients.delete(client);
        const n = (perUser.get(client.user.id) || 1) - 1;
        if (n <= 0) perUser.delete(client.user.id); else perUser.set(client.user.id, n);
      }
    });
    ws.on("error", () => {}); // a broken socket is cleaned up by the close handler
  });

  const off = hub.subscribe((changed) => {
    for (const c of clients) {
      if (!c.symbols.size) continue;
      const out = changed.filter((q) => c.symbols.has(q.symbol));
      if (out.length) c.send({ type: "tick", quotes: out });
    }
  });

  // Drop connections that stopped answering pings (closed laptop lid, dead network).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) {}
    }
  }, heartbeatMs);
  if (heartbeat.unref) heartbeat.unref();

  async function close() {
    clearInterval(heartbeat);
    off();
    for (const ws of wss.clients) ws.close(1001, "Server shutting down");
    await new Promise((resolve) => wss.close(() => resolve()));
  }

  return { wss, close, stats: () => ({ connections: clients.size }) };
}

module.exports = { attachGateway };
