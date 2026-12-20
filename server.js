require("dotenv").config();
const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const compression = require("compression");
const swaggerJsDoc = require("swagger-jsdoc");
const swaggerUi = require("swagger-ui-express");
const http = require("http");

const validateEnv = require("./utils/validateEnv");
const errorHandler = require("./utils/errorMiddleware");
const AppError = require("./utils/AppError");
const logger = require("./utils/logger");

const { initializeSocket, closeSocket } = require("./services/socketService");
const runWeeklySmartMatch = require("./services/smartMatchCron");
const configRoutes = require("./routes/config");

// 1. Initialize the App
const app = express();
const server = http.createServer(app);

// ✅ FIX: Allows dynamic configuration via Render/VPS environment variables, defaulting to 1
const proxyDepth = process.env.PROXY_DEPTH || 1;
app.set("trust proxy", Number(proxyDepth));

dotenv.config();
validateEnv();

// ==========================================
// 🛡️ MIDDLEWARE
// ==========================================
app.use(compression());
app.use(helmet());

app.use(
  morgan("combined", {
    skip: (req, res) => {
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

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: {
    error: "Too many authentication attempts, please try again later.",
  },
});

// ==========================================
// 📖 API DOCUMENTATION
// ==========================================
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
        url:
          process.env.NODE_ENV === "production"
            ? "https://ascon-st50.onrender.com"
            : `http://localhost:${process.env.PORT || 5000}`,
      },
    ],
  },
  apis: [path.join(__dirname, "routes", "*.js")],
};
if (process.env.NODE_ENV !== "production") {
  const swaggerDocs = swaggerJsDoc(swaggerOptions);
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocs));
}

// ==========================================
// 2. CONFIGURATION & ROUTES
// ==========================================

const getOrigins = () => {
  // 1. Look for the environment variable first (Best Practice)
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(",").map((origin) =>
      origin.trim(),
    );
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
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "auth-token"],
    credentials: true,
  }),
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const ioPromise = initializeSocket(server, allowedOrigins).catch((err) => {
  logger.error("❌ Socket initialization failed:", err);
  return null;
});

app.use(async (req, res, next) => {
  req.io = await ioPromise;
  next();
});

// ==========================================
// 3. ROUTES
// ==========================================
app.get("/", (req, res) => {
  res.status(200).send("ASCON Server is Awake! 🚀");
});

app.use("/api/", apiLimiter);
app.use("/api/auth", require("./routes/auth"));
app.use("/api/directory", require("./routes/directory"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/profile", require("./routes/profile"));
app.use("/api/events", require("./routes/events"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/chat", require("./routes/chat"));
app.use("/api/updates", require("./routes/updates"));
app.use("/api/polls", require("./routes/polls"));
app.use("/api/groups", require("./routes/groups"));
app.use("/api/calls", require("./routes/callLogs"));
app.use("/api/agora", require("./routes/agora"));
app.use("/api/documents", require("./routes/documents"));
app.use("/api/config", configRoutes);

app.use(errorHandler);

// ==========================================
// 4. SERVER START
// ==========================================
const PORT = process.env.PORT || 5000;

logger.info("⏳ Attempting to connect to MongoDB...");

mongoose
  .connect(process.env.DB_CONNECT)
  .then(async () => {
    logger.info("✅ Connected to MongoDB Successfully!");

    runWeeklySmartMatch();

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
let isShuttingDown = false;

const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`\n⚠️ ${signal} received. Initiating graceful shutdown...`);

  server.close(async () => {
    logger.info("🛑 HTTP server stopped accepting new requests.");

    try {
      if (typeof closeSocket === "function") {
        await closeSocket();
      }

      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.close(false);
        logger.info("🛑 MongoDB connection cleanly closed.");
      }

      logger.info("✅ Graceful shutdown completed. Exiting process.");
      process.exit(0);
    } catch (error) {
      logger.error("❌ Error occurred during graceful shutdown:", error);
      process.exit(1);
    }
  });

  setTimeout(() => {
    logger.error("⏳ Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, 10000).unref();
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
