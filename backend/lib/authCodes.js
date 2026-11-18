const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Creates a one-time code (returned to the caller); only its hash is stored. */
async function createHandoffCode(AuthHandoffs, userId, ttlSeconds) {
  const code = crypto.randomBytes(32).toString("base64url");
  await AuthHandoffs.create({ codeHash: sha256(code), userId, expiresAt: new Date(Date.now() + ttlSeconds * 1000) });
  return code;
}

/** Atomically consumes a code: findOneAndDelete means it can be used exactly once. */
async function consumeHandoffCode(AuthHandoffs, code) {
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{40,128}$/.test(code)) return null;
  return AuthHandoffs.findOneAndDelete({ codeHash: sha256(code), expiresAt: { $gt: new Date() } });
}

const issueAccessToken = (config, user) =>
  jwt.sign({ id: String(user._id), email: user.email, tokenType: "access" }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: config.jwtExpiresIn,
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
  });

module.exports = { createHandoffCode, consumeHandoffCode, issueAccessToken };
