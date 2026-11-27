require("dotenv").config();
const http = require("http");
const mongoose = require("mongoose");
const { loadConfig } = require("./config");

let config;
try {
  config = loadConfig();
} catch (err) {
  // Fail fast: never start with a missing or placeholder secret.
  console.error(err.message);
  process.exit(1);
}

const { createApp } = require("./app");
const models = require("./models");
const catalog = require("./data/catalog.json");
const { createCache } = require("./lib/cache");
const { createPriceHub } = require("./lib/priceHub");
const { createRedisPriceBus } = require("./lib/redisPriceBus");
const { attachGateway } = require("./lib/wsGateway");

process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));

const startServer = async () => {
  try {
    await mongoose.connect(config.mongoUrl);
    console.log("MongoDB connected");

    const cache = createCache({ redisUrl: config.redisUrl });
    if (!config.redisUrl) {
      console.log("Redis not configured: using in-memory cache and per-process rate limits");
    } else if (await cache.ready(2000)) {
      console.log("Redis connected: shared cache, rate limits and price feed");
    } else {
      console.warn("Redis is not reachable at startup: continuing without it (in-memory cache, per-process rate limits)");
    }

    // One price feed for the whole API. With Redis, one server leads and the others follow.
    const bus = createRedisPriceBus({ client: cache.client });
    const priceHub = createPriceHub({ catalog, config, bus });
    await priceHub.start();

    const app = createApp({ config, models, cache, priceHub });
    const server = http.createServer(app);
    const gateway = attachGateway({ server, config, hub: priceHub });
    server.listen(config.port, () => console.log("App started on port " + config.port + " (WebSocket at /ws)"));

    let closing = false;
    const shutdown = async (signal) => {
      if (closing) return;
      closing = true;
      console.log(`${signal} received: shutting down`);
      const force = setTimeout(() => process.exit(1), 10000);
      force.unref();
      try {
        await gateway.close();
        await new Promise((resolve) => server.close(() => resolve()));
        await priceHub.stop();
        await cache.close();
        await mongoose.disconnect();
      } catch (e) {
        console.error("Error during shutdown:", e.message);
      }
      process.exit(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    console.error("Failed to start:", error.message);
    process.exit(1);
  }
};

startServer();
