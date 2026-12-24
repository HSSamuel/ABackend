const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const sanitizeMongoKeys = (value) => {
  if (Array.isArray(value)) {
    value.forEach(sanitizeMongoKeys);
  } else if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (key.startsWith("$") || key.includes(".") || BLOCKED_KEYS.has(key)) {
        delete value[key];
      } else {
        sanitizeMongoKeys(value[key]);
      }
    }
  }
  return value;
};

const sanitizeBody = (req, res, next) => {
  if (req.body && typeof req.body === "object") {
    sanitizeMongoKeys(req.body);
  }
  next();
};

module.exports = { sanitizeMongoKeys, sanitizeBody };