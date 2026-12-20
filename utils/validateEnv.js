const logger = require("./logger");

const validateEnv = () => {
  const requiredEnv = [
    "DB_CONNECT",
    "JWT_SECRET",
    "REFRESH_SECRET",
    "GOOGLE_CLIENT_ID",
    "FIREBASE_SERVICE_ACCOUNT",
    "CLIENT_URL",
    "AGORA_APP_ID",
    "AGORA_APP_CERTIFICATE",
    "MAILERSEND_API_KEY",
    "EMAIL_FROM",
  ];

  const missing = requiredEnv.filter((env) => !process.env[env]);

  if (missing.length > 0) {
    const msg = `❌ CRITICAL ERROR: Missing environment variables: ${missing.join(", ")}`;
    console.error(msg);
    logger.error(msg);
    process.exit(1);
  }

  const hasCloudinary =
    Boolean(process.env.CLOUDINARY_URL) ||
    Boolean(
      (process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME) &&
        (process.env.CLOUDINARY_API_KEY || process.env.CLOUD_API_KEY) &&
        (process.env.CLOUDINARY_API_SECRET || process.env.CLOUD_API_SECRET),
    );

  if (!hasCloudinary) {
    const msg =
      "⚠️ WARNING: Cloudinary environment variables not detected. Image uploads may fail.";
    console.warn(msg);
    logger.warn(msg);
  }

  try {
    const rawFb = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
    const fbJsonStr = rawFb.startsWith("{")
      ? rawFb
      : Buffer.from(rawFb, "base64").toString("utf8");
    const parsedFirebase = JSON.parse(fbJsonStr);
    if (!parsedFirebase.project_id || !parsedFirebase.private_key) {
      throw new Error("Missing project_id or private_key");
    }
  } catch (err) {
    const msg = `❌ CRITICAL ERROR: FIREBASE_SERVICE_ACCOUNT is not valid JSON or base64 JSON (${err.message})`;
    console.error(msg);
    logger.error(msg);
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
