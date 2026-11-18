const jwt = require("jsonwebtoken");

/**
 * Auth middleware built from explicit config (no env reads at import time).
 * Invalid or expired tokens are 401 so the dashboard's interceptor signs the user out;
 * previously they were 403, which the dashboard ignored, leaving expired sessions stuck.
 */
function createAuthMiddleware({ jwtSecret, jwtIssuer, jwtAudience }) {
  return function authenticateToken(req, res, next) {
    const header = req.headers["authorization"] || "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ message: "Access token required" });
    }

    jwt.verify(token, jwtSecret, { algorithms: ["HS256"], issuer: jwtIssuer, audience: jwtAudience }, (err, payload) => {
      if (err || !payload || payload.tokenType !== "access" || typeof payload.id !== "string") {
        return res.status(401).json({ message: "Invalid or expired token" });
      }
      req.user = { id: payload.id, email: payload.email };
      next();
    });
  };
}

module.exports = { createAuthMiddleware };
