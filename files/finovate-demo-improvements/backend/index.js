require("dotenv").config();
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

process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));

const startServer = async () => {
  try {
    await mongoose.connect(config.mongoUrl);
    console.log("MongoDB connected");
    createApp({ config, models }).listen(config.port, () => console.log("App started on port " + config.port));
  } catch (error) {
    console.error("Failed to connect to MongoDB:", error.message);
    process.exit(1);
  }
};

startServer();
