const jwt = require("jsonwebtoken");

const getSecret = () => process.env.JWT_SECRET || "supersecret";

const parseBearer = (req) => {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  return authHeader.slice(7).trim() || null;
};

const requireAdmin = (req, res, next) => {
  const token = parseBearer(req);
  if (!token) {
    return res.status(401).json({ error: "Admin authentication token required" });
  }

  try {
    const decoded = jwt.verify(token, getSecret());
    if (decoded.role !== "admin" || !decoded.adminId) {
      return res.status(403).json({ error: "Access denied. Administrators only." });
    }
    req.admin = { adminId: String(decoded.adminId), role: "admin" };
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired admin token" });
  }
};

const optionalAdmin = (req, res, next) => {
  const token = parseBearer(req);
  if (token) {
    try {
      const decoded = jwt.verify(token, getSecret());
      if (decoded.role === "admin" && decoded.adminId) {
        req.admin = { adminId: String(decoded.adminId), role: "admin" };
      }
    } catch {
      // Ignore invalid token for optional auth on legacy routes
    }
  }
  next();
};

module.exports = { requireAdmin, optionalAdmin };
