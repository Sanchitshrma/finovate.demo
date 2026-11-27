/**
 * Small cache with one interface and two backends:
 *   - Redis (when REDIS_URL is set): shared between servers and survives restarts.
 *   - In-memory (otherwise): per process, TTL + size limited.
 *
 * Fail-open by design: a cache must never be able to take the app down. Any Redis error is logged
 * (rate limited) and the caller simply falls through to the real work.
 * Keys are namespaced and versioned: bump NAMESPACE when a cached value's shape changes.
 */
const Redis = require("ioredis");

const NAMESPACE = "finovate:v1:";
const MEMORY_MAX_ENTRIES = 1000;

function createCache({ redisUrl = "", logger = console, now = () => Date.now(), redisOptions = {} } = {}) {
  const memory = new Map(); // key -> { value, expires }
  const inflight = new Map(); // key -> Promise (single-flight: identical concurrent work is done once)
  let client = null;
  let lastErrorLog = 0;

  const logError = (what, err) => {
    if (now() - lastErrorLog > 30000) {
      lastErrorLog = now();
      logger.error(`Redis ${what} failed (continuing without it): ${err && err.message}`);
    }
  };

  if (redisUrl) {
    client = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false, // fail fast while disconnected instead of queueing commands
      connectTimeout: 2000,
      retryStrategy: (times) => Math.min(times * 500, 5000),
      ...redisOptions,
    });
    client.on("error", (err) => logError("connection", err));
  }

  const k = (key) => NAMESPACE + key;

  async function get(key) {
    if (client) {
      try {
        const raw = await client.get(k(key));
        return raw === null ? null : JSON.parse(raw);
      } catch (e) {
        logError("get", e);
        return null;
      }
    }
    const hit = memory.get(key);
    if (!hit) return null;
    if (hit.expires <= now()) { memory.delete(key); return null; }
    return hit.value;
  }

  async function set(key, value, ttlSeconds) {
    if (!(ttlSeconds > 0)) return;
    if (client) {
      try { await client.set(k(key), JSON.stringify(value), "EX", Math.ceil(ttlSeconds)); } catch (e) { logError("set", e); }
      return;
    }
    if (memory.size >= MEMORY_MAX_ENTRIES) memory.delete(memory.keys().next().value);
    memory.set(key, { value, expires: now() + ttlSeconds * 1000 });
  }

  async function del(key) {
    if (client) { try { await client.del(k(key)); } catch (e) { logError("del", e); } return; }
    memory.delete(key);
  }

  /** Returns { value, hit }. Errors thrown by fn are never cached. */
  async function wrap(key, ttlSeconds, fn) {
    const cached = await get(key);
    if (cached !== null) return { value: cached, hit: true };
    if (inflight.has(key)) return { value: await inflight.get(key), hit: false };
    const job = (async () => {
      const value = await fn();
      await set(key, value, ttlSeconds);
      return value;
    })().finally(() => inflight.delete(key));
    inflight.set(key, job);
    return { value: await job, hit: false };
  }

  const isReady = () => Boolean(client) && client.status === "ready";

  /** Waits (bounded) for the Redis connection. Never throws; resolves true/false. Memory cache is always ready. */
  function ready(timeoutMs = 3000) {
    if (!client) return Promise.resolve(true);
    if (isReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok) => { clearTimeout(timer); client.off("ready", onReady); resolve(ok); };
      const onReady = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      client.on("ready", onReady);
    });
  }

  async function close() {
    if (!client) return;
    if (isReady()) { try { await client.quit(); return; } catch (_) { /* fall through */ } }
    client.disconnect(); // not connected: just stop trying
  }

  // The truthful state, for /health and diagnostics: "redis" (connected), "memory", or "redis-unavailable"
  // (REDIS_URL is set but the connection is down, so the app is running without it for now).
  const status = () => (!client ? "memory" : isReady() ? "redis" : "redis-unavailable");

  return { kind: client ? "redis" : "memory", client, get, set, del, wrap, close, ready, isReady, status, namespace: NAMESPACE };
}

module.exports = { createCache, NAMESPACE };
