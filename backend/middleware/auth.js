const jwt = require("jsonwebtoken");

/**
 * Verifies an access token with the exact rules used everywhere (algorithm, issuer, audience, type).
 * Returns { id, email, exp } or throws. Shared by the HTTP middleware and the WebSocket gateway.
 */
function verifyAccessToken(token, { jwtSecret, jwtIssuer, jwtAudience }) {
  const payload = jwt.verify(token, jwtSecret, { algorithms: ["HS256"], issuer: jwtIssuer, audience: jwtAudience });
  if (!payload || payload.tokenType !== "access" || typeof payload.id !== "string") {
    throw new Error("Not an access token");
  }
  return { id: payload.id, email: payload.email, exp: payload.exp };
}

/**
 * Auth middleware built from explicit config (no env reads at import time).
 * Invalid or expired tokens are 401 so the dashboard's interceptor signs the user out;
 * previously they were 403, which the dashboard ignored, leaving expired sessions stuck.
 */
function createAuthMiddleware(config) {
  return function authenticateToken(req, res, next) {
    const header = req.headers["authorization"] || "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ message: "Access token required" });
    }
    try {
      const user = verifyAccessToken(token, config);
      req.user = { id: user.id, email: user.email };
      next();
    } catch (e) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  };
}

module.exports = { createAuthMiddleware, verifyAccessToken };
