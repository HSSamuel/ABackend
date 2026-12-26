const logger = require("./logger");

// ✅ EXPRESS 5 COMPATIBILITY: The 4-parameter signature (err, req, res, next) is
// strictly maintained. Express requires all 4 arguments to recognize this as an
// error handler, even if 'next' is never invoked inside the function.
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const rawCode = Number(err.statusCode ?? err.status);
  let statusCode =
    Number.isInteger(rawCode) && rawCode >= 400 && rawCode < 600
      ? rawCode
      : 500;
  let message = err.message || "Something went wrong.";
  let isOperational = Boolean(err.isOperational);

  // Normalize Express body-parser, Mongoose, Multer, and JWT errors into safe 4xx responses
  if (err.type === "entity.parse.failed") {
    statusCode = 400;
    message = "Invalid JSON payload.";
    isOperational = true;
  } else if (err.type === "entity.too.large") {
    statusCode = 413;
    message = "Request payload is too large.";
    isOperational = true;
  } else if (err.name === "CastError") {
    statusCode = 400;
    message = `Invalid ${err.path || "identifier"}.`;
    isOperational = true;
  } else if (err.name === "ValidationError") {
    statusCode = 400;
    const details = Object.values(err.errors || {})
      .map((e) => e.message)
      .filter(Boolean)
      .join(", ");
    message = details || "Validation failed.";
    isOperational = true;
  } else if (err.code === 11000) {
    statusCode = 409;
    const dupField = Object.keys(err.keyValue || {})[0] || "field";
    message = `Duplicate value for ${dupField}.`;
    isOperational = true;
  } else if (err.name === "MulterError") {
    statusCode = 400;
    message = err.message;
    isOperational = true;
  } else if (
    err.name === "JsonWebTokenError" ||
    err.name === "TokenExpiredError"
  ) {
    statusCode = 401;
    message = "Invalid or Expired Token";
    isOperational = true;
  }

  const status = `${statusCode}`.startsWith("4") ? "fail" : "error";
  const logLine = `${statusCode} - ${err.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`;

  if (statusCode >= 500) {
    logger.error(`${logLine}\n${err.stack || ""}`);
  } else {
    logger.warn(logLine);
  }

  const hideInternalErrors =
    process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test";
  const clientMessage =
    hideInternalErrors && statusCode >= 500 && !isOperational
      ? "Something went wrong. Please try again later."
      : message;

  res.status(statusCode).json({
    success: false,
    status,
    message: clientMessage,
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
  });
};

module.exports = errorHandler;
