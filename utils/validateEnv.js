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
    logger.error(
      `❌ CRITICAL ERROR: Missing environment variables: ${missing.join(", ")}`,
    );
    process.exit(1);
  }

  if (process.env.JWT_SECRET === process.env.REFRESH_SECRET) {
    logger.error(
      "❌ CRITICAL ERROR: JWT_SECRET and REFRESH_SECRET must be distinct values.",
    );
    process.exit(1);
  }

  if (
    process.env.NODE_ENV === "production" &&
    (process.env.JWT_SECRET.length < 32 ||
      process.env.REFRESH_SECRET.length < 32)
  ) {
    logger.warn(
      "⚠️ WARNING: JWT_SECRET or REFRESH_SECRET is shorter than 32 characters in production.",
    );
  }

  const hasCloudinary = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET,
  );

  if (!hasCloudinary) {
    logger.warn(
      "⚠️ WARNING: Missing CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, or CLOUDINARY_API_SECRET. Image uploads will fail.",
    );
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
    logger.error(
      `❌ CRITICAL ERROR: FIREBASE_SERVICE_ACCOUNT is not valid JSON or base64 JSON (${err.message})`,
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

  if (process.env.REQUIRE_CALL_LOG === "false") {
    logger.warn(
      "⚠️  WARNING: REQUIRE_CALL_LOG=false (legacy v2.1.0 compatibility mode). Remove this env var after Play Store clients upgrade.",
    );
  }

  logger.info(`🌍 Mode: ${process.env.NODE_ENV || "development"}`);
  logger.info("✅ Environment Variables Validated");
};

module.exports = validateEnv;
