/**
 * Lets several API servers share ONE price feed through Redis.
 *  - Leader election: a short lease key (SET NX PX). The holder generates ticks; it renews every second.
 *    If it dies the lease expires within a few seconds and another server takes over.
 *  - Ticks are published on a channel (followers apply them) and mirrored into a hash so a server
 *    that starts late can load the current prices immediately.
 * If Redis is unreachable the server falls back to ticking on its own ("local") instead of going quiet.
 */
const crypto = require("crypto");
const { NAMESPACE } = require("./cache");

const LEASE_MS = 4000;
const RENEW_MS = 1000;

const ELECT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('pexpire', KEYS[1], ARGV[2]); return 1
end
if redis.call('set', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 end
return 0`;
const RESIGN = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

function createRedisPriceBus({ client, logger = console, instanceId = crypto.randomUUID() }) {
  if (!client) return null;
  const leaderKey = NAMESPACE + "hub:leader";
  const channel = NAMESPACE + "hub:ticks";
  const hashKey = NAMESPACE + "hub:quotes";
  let sub = null;
  let timer = null;
  let handlers = null;
  let role = null;

  async function elect() {
    try {
      const leader = (await client.eval(ELECT, 1, leaderKey, instanceId, LEASE_MS)) === 1;
      const next = leader ? "leader" : "follower";
      if (next !== role) { role = next; logger.info(`price hub: this server is now the ${next}`); }
      handlers.onRole(next);
    } catch (e) {
      if (role !== "local") { role = "local"; logger.error(`price hub: Redis unreachable, ticking locally (${e.message})`); }
      handlers.onRole("local");
    }
  }

  async function start(h) {
    handlers = h;
    sub = client.duplicate({ enableOfflineQueue: true, maxRetriesPerRequest: null });
    sub.on("error", () => {}); // connection problems are reported by the main client
    sub.on("message", (ch, raw) => {
      if (ch !== channel) return;
      try {
        const msg = JSON.parse(raw);
        if (msg.from !== instanceId) handlers.onTick(msg.quotes);
      } catch (_) { /* ignore malformed messages */ }
    });
    // Never block startup on Redis. The subscribe command is queued by the client and completes by itself
    // whenever the connection is (re)established; we only give it a moment so that, in the normal case,
    // we are subscribed before the first election. (Awaiting it unconditionally hung the whole server at
    // startup whenever Redis was unreachable.)
    const subscribed = sub.subscribe(channel).catch((e) => logger.error("price hub: subscribe failed:", e.message));
    // Only worth waiting when the connection is up (or coming up); if it is already known to be down, don't wait at all.
    if (client.status === "ready") {
      await Promise.race([subscribed, new Promise((resolve) => { const t = setTimeout(resolve, 1500); if (t.unref) t.unref(); })]);
    }
    try {
      const all = await client.hgetall(hashKey);
      handlers.onSnapshot(Object.values(all).map((v) => JSON.parse(v)));
    } catch (_) { /* no snapshot yet, start from reference prices */ }
    await elect();
    timer = setInterval(elect, RENEW_MS);
    if (timer.unref) timer.unref();
  }

  async function publish(quotes) {
    const pipe = client.pipeline();
    pipe.publish(channel, JSON.stringify({ from: instanceId, quotes }));
    for (const q of quotes) pipe.hset(hashKey, q.symbol, JSON.stringify(q));
    pipe.expire(hashKey, 3600);
    await pipe.exec();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    try { await client.eval(RESIGN, 1, leaderKey, instanceId); } catch (_) {}
    if (sub) {
      if (sub.status === "ready") { try { await sub.quit(); return; } catch (_) { /* fall through */ } }
      sub.disconnect();
    }
  }

  return { start, publish, stop, get instanceId() { return instanceId; } };
}

module.exports = { createRedisPriceBus };
