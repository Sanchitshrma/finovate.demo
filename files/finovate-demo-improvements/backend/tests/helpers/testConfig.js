const { loadConfig } = require("../../config");

const base = {
  JWT_SECRET: "t".repeat(48),
  MONGODB_URL: "mongodb://unused",
  BCRYPT_ROUNDS: "4", // fast hashing in tests
  RATE_LIMIT_DISABLED: "true",
  GEMINI_API_KEY: "test-gemini-key",
  CORS_ORIGINS: "http://localhost:3000,http://localhost:3001",
  ENABLE_SAMPLE_DATA: "true",
};

module.exports = (overrides = {}) => loadConfig({ ...base, ...overrides });
