const AppError = require("./AppError");

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SANITIZE_DEPTH = 15;

const sanitizeMongoKeys = (value, depth = 0, seen = new WeakSet()) => {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new AppError("Request payload exceeds maximum nesting depth.", 400);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      sanitizeMongoKeys(value[i], depth + 1, seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      if (key.startsWith("$") || key.includes(".") || BLOCKED_KEYS.has(key)) {
        delete value[key];
      } else {
        sanitizeMongoKeys(value[key], depth + 1, seen);
      }
    }
  }
  return value;
};

const sanitizeBody = (req, res, next) => {
  try {
    if (req.body && typeof req.body === "object") {
      sanitizeMongoKeys(req.body);
    }
    next();
  } catch (err) {
    return res
      .status(err.statusCode || 400)
      .json({ message: err.message || "Invalid request payload." });
  }
};

module.exports = { sanitizeMongoKeys, sanitizeBody };