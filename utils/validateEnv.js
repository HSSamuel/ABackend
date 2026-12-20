const logger = require("./logger");

const validateEnv = () => {
  const requiredEnv = [
    "PORT",
    "DB_CONNECT",
    "JWT_SECRET",
    "REFRESH_SECRET",
    "GOOGLE_CLIENT_ID",
    "NODE_ENV",
    "FIREBASE_SERVICE_ACCOUNT",
    "CLIENT_URL",
    "AGORA_APP_ID",
    "AGORA_APP_CERTIFICATE",
    "MAILERSEND_API_KEY",
    "EMAIL_FROM",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
  ];

  const missing = requiredEnv.filter((env) => !process.env[env]);

  if (missing.length > 0) {
    logger.error(
      `❌ CRITICAL ERROR: Missing environment variables: ${missing.join(", ")}`,
    );
    process.exit(1);
  }

  try {
    const parsedFirebase = JSON.parse(
      Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT, "base64").toString(
        "utf8",
      ),
    );
    if (!parsedFirebase.project_id || !parsedFirebase.private_key) {
      throw new Error("Missing project_id or private_key");
    }
  } catch (err) {
    logger.error(
      `❌ CRITICAL ERROR: FIREBASE_SERVICE_ACCOUNT is not valid base64 JSON (${err.message})`,
    );
    process.exit(1);
  }

  if (process.env.NODE_ENV === "production" && !process.env.ALLOWED_ORIGINS) {
    logger.warn(
      "⚠️ WARNING: ALLOWED_ORIGINS is not set in production. Browser CORS requests will be blocked.",
    );
  }

  // ✅ Redis Validation
  if (process.env.USE_REDIS === "true" && !process.env.REDIS_URL) {
    logger.warn(
      "⚠️  WARNING: Redis is enabled (USE_REDIS=true) but REDIS_URL is missing. Defaulting to localhost.",
    );
  }

  logger.info(`🌍 Mode: ${process.env.NODE_ENV || "development"}`);
  logger.info("✅ Environment Variables Validated");
};

module.exports = validateEnv;
