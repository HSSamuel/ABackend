const winston = require("winston");
const path = require("path");
const fs = require("fs");

// Ensure logs directory exists safely (gracefully degrades to console-only on read-only FS)
const logDir = path.join(__dirname, "../logs");
let canWriteLogFiles = true;
try {
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
} catch (_) {
  canWriteLogFiles = false;
}

const uppercaseLevel = winston.format((info) => {
  info.level = info.level.toUpperCase();
  return info;
});

const logFormat = winston.format.printf(
  ({ level, message, timestamp, stack }) => {
    return `${timestamp} [${level}]: ${stack || message}`;
  },
);

const fileRotationOptions = {
  maxsize: 5 * 1024 * 1024, // 5 MB max per log file
  maxFiles: 3,
  tailable: true,
};

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || "info",
  format: winston.format.combine(
    winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  exceptionHandlers: [
    ...(canWriteLogFiles
      ? [
          new winston.transports.File({
            filename: path.join(logDir, "exceptions.log"),
            ...fileRotationOptions,
          }),
        ]
      : []),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
        uppercaseLevel(),
        logFormat,
      ),
    }),
  ],
  rejectionHandlers: [
    ...(canWriteLogFiles
      ? [
          new winston.transports.File({
            filename: path.join(logDir, "rejections.log"),
            ...fileRotationOptions,
          }),
        ]
      : []),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
        uppercaseLevel(),
        logFormat,
      ),
    }),
  ],
  transports: [
    ...(canWriteLogFiles
      ? [
          new winston.transports.File({
            filename: path.join(logDir, "error.log"),
            level: "error",
            ...fileRotationOptions,
          }),
          new winston.transports.File({
            filename: path.join(logDir, "combined.log"),
            ...fileRotationOptions,
          }),
        ]
      : []),
    new winston.transports.Console({
      format: winston.format.combine(
        uppercaseLevel(),
        winston.format.colorize(),
        logFormat,
      ),
    }),
  ],
});

module.exports = logger;
