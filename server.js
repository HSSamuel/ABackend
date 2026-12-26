require("dotenv").config();
const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const compression = require("compression");
const http = require("http");

const validateEnv = require("./utils/validateEnv");
const errorHandler = require("./utils/errorMiddleware");
const AppError = require("./utils/AppError");
const logger = require("./utils/logger");
const { sanitizeMongoKeys } = require("./utils/sanitize");

// Validate environment variables BEFORE loading services (e.g., Firebase Admin)
validateEnv();

const { initializeSocket, closeSocket } = require("./services/socketService");
const runWeeklySmartMatch = require("./services/smartMatchCron");
const configRoutes = require("./routes/config");

// 1. Initialize the App
const app = express();
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// ✅ FIX: Safely parse PROXY_DEPTH for Render/VPS reverse proxies, defaulting to 1
const rawProxyDepth = process.env.PROXY_DEPTH?.trim();
const parsedProxyDepth = rawProxyDepth ? Number(rawProxyDepth) : 1;
app.set(
  "trust proxy",
  Number.isInteger(parsedProxyDepth) && parsedProxyDepth >= 0
    ? parsedProxyDepth
    : 1,
);

// ==========================================
// 🛡️ MIDDLEWARE
// ==========================================
app.use(compression());
app.use(helmet());

app.use(
  morgan("combined", {
    skip: (req, res) => {
      if (req.path === "/" || req.path === "/health") return true;
      const noisyRoutes = ["/favicon.ico", "/.well-known/"];
      return noisyRoutes.some((route) => req.url.includes(route));
    },
    stream: { write: (message) => logger.info(message.trim()) },
  }),
);

// ==========================================
// 🛡️ RATE LIMITING
// ==========================================
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  message: {
    error: "Too many requests from this IP, please try again after 15 minutes.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ==========================================
// 📖 API DOCUMENTATION (Non-Production Only)
// ==========================================
if (process.env.NODE_ENV !== "production") {
  const swaggerJsDoc = require("swagger-jsdoc");
  const swaggerUi = require("swagger-ui-express");
  const swaggerOptions = {
    swaggerDefinition: {
      openapi: "3.0.0",
      info: {
        title: "ASCON Alumni API",
        version: "2.0.0",
        description: "Official API documentation for the ASCON Alumni Platform",
      },
      servers: [
        {
          url: `http://localhost:${process.env.PORT || 5000}`,
        },
      ],
    },
    apis: [path.join(__dirname, "routes", "*.js")],
  };
  const swaggerDocs = swaggerJsDoc(swaggerOptions);
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocs));
}

// ==========================================
// 2. CONFIGURATION & ROUTES
// ==========================================

const getOrigins = () => {
  // 1. Look for the environment variable first (Best Practice)
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
  }

  // 2. Safe fallback ONLY for local development
  if (process.env.NODE_ENV !== "production") {
    return ["http://localhost:3000", "http://localhost:5000"];
  }

  // 3. Secure Production Fallback
  // If in production and ALLOWED_ORIGINS is missing, block all CORS requests
  // until the environment variable is properly configured in the hosting dashboard.
  logger.error(
    "🚨 CRITICAL: ALLOWED_ORIGINS environment variable is missing in production!",
  );
  return [];
};

const allowedOrigins = getOrigins();

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin) return callback(null, true);

      if (allowedOrigins.indexOf(origin) !== -1) {
        return callback(null, true);
      } else {
        logger.warn(`🚫 Blocked CORS request from: ${origin}`);
        return callback(new AppError("Not allowed by CORS", 403));
      }
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "auth-token"],
    credentials: true,
  }),
);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.use((req, res, next) => {
  if (req.body && typeof req.body === "object") sanitizeMongoKeys(req.body);
  if (req.params && typeof req.params === "object") sanitizeMongoKeys(req.params);
  next();
});

let ioInstance = null;
let isShuttingDown = false;
app.use((req, res, next) => {
  req.io = ioInstance;
  next();
});

// ==========================================
// 3. ROUTES
// ==========================================
app.get("/", (req, res) => {
  res.status(200).send("ASCON Server is Awake! 🚀");
});

app.get("/health", (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  const healthy = dbConnected && !isShuttingDown;
  res.status(healthy ? 200 : 503).json({
    status: isShuttingDown ? "shutting_down" : dbConnected ? "ok" : "degraded",
    db: dbConnected ? "connected" : "disconnected",
    uptime: Math.floor(process.uptime()),
  });
});

app.use("/share", require("./routes/share"));
app.use("/api/", apiLimiter);
app.use("/api/auth", require("./routes/auth"));
app.use("/api/directory", require("./routes/directory"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/profile", require("./routes/profile"));
app.use("/api/events", require("./routes/events"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/chat", require("./routes/chat"));
app.use("/api/updates", require("./routes/updates"));
app.use("/api/groups", require("./routes/groups"));
app.use("/api/calls", require("./routes/callLogs"));
app.use("/api/agora", require("./routes/agora"));
app.use("/api/config", configRoutes);

// JSON 404 handler for unmatched routes
app.use((req, res, next) => {
  next(new AppError(`Route not found: ${req.originalUrl}`, 404));
});

app.use(errorHandler);

// ==========================================
// 4. SERVER START
// ==========================================
const PORT = process.env.PORT || 5000;

mongoose.connection.on("error", (err) => {
  logger.error(`❌ MongoDB runtime error: ${err.message}`);
});
mongoose.connection.on("disconnected", () => {
  logger.warn("⚠️ MongoDB disconnected.");
});

logger.info("⏳ Attempting to connect to MongoDB...");

let smartMatchTask = null;

mongoose
  .connect(process.env.DB_CONNECT)
  .then(async () => {
    logger.info("✅ Connected to MongoDB Successfully!");

    if (process.env.USE_REDIS !== "true") {
      try {
        const UserAuth = require("./models/UserAuth");
        await UserAuth.updateMany(
          { isOnline: true },
          { $set: { isOnline: false, lastSeen: new Date() } },
        );
      } catch (presenceErr) {
        logger.warn(`⚠️ Failed to reset stale presence flags: ${presenceErr.message}`);
      }
    }

    try {
      ioInstance = await initializeSocket(server, allowedOrigins);
    } catch (err) {
      logger.error("❌ Socket initialization failed:", err);
      ioInstance = null;
    }

    smartMatchTask = runWeeklySmartMatch();

    server.listen(PORT, () => {
      logger.info(`🚀 Server is running on port ${PORT}`);
    });
  })
  .catch((err) => {
    logger.error("❌ Database Connection Failed:", err);
    process.exit(1);
  });

// ==========================================
// 5. GRACEFUL SHUTDOWN HANDLING
// ==========================================
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`\n⚠️ ${signal} received. Initiating graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    logger.error("⏳ Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    // 0. Stop scheduled background jobs
    if (smartMatchTask && typeof smartMatchTask.stop === "function") {
      smartMatchTask.stop();
      logger.info("🛑 Scheduled cron tasks stopped.");
    }

    // 1. Close Socket.IO FIRST so open WebSocket connections don't deadlock server.close()
    if (typeof closeSocket === "function") {
      await closeSocket();
    }

    // 2. Stop accepting new HTTP requests and drop idle keep-alive sockets
    if (server.listening) {
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
      logger.info("🛑 HTTP server stopped accepting new requests.");
    }

    // 3. Close MongoDB cleanly
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close(false);
      logger.info("🛑 MongoDB connection cleanly closed.");
    }

    logger.info("✅ Graceful shutdown completed. Exiting process.");
    process.exit(0);
  } catch (error) {
    logger.error("❌ Error occurred during graceful shutdown:", error);
    process.exit(1);
  }
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
