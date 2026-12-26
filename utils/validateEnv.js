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

  const missing = requiredEnv.filter(
    (env) => !process.env[env] || !process.env[env].trim(),
  );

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
    if (
      !parsedFirebase.project_id ||
      !parsedFirebase.private_key ||
      !parsedFirebase.client_email
    ) {
      throw new Error("Missing project_id, client_email, or private_key");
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

  const cleanupRejectedUploads = async (req) => {
  const uploaded = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : []),
  ].filter((f) => f && f.filename);
  if (uploaded.length === 0) return;

  try {
    const { cloudinary } = require("../config/cloudinary");
    await Promise.allSettled(
      uploaded.map((file) => {
        const isImage =
          Boolean(file.mimetype && file.mimetype.startsWith("image/")) &&
          /\.(jpg|jpeg|png|webp|gif)$/i.test(file.originalname || "");
        return cloudinary.uploader.destroy(file.filename, {
          resource_type: isImage ? "image" : "raw",
        });
      }),
    );
  } catch (_) {}
};

const sanitizeBody = (req, res, next) => {
  try {
    if (req.body && typeof req.body === "object") {
      sanitizeMongoKeys(req.body);
    }
    next();
  } catch (err) {
    cleanupRejectedUploads(req).finally(() => next(err));
  }
};

  logger.info(`🌍 Mode: ${process.env.NODE_ENV || "development"}`);
  logger.info("✅ Environment Variables Validated");
};

module.exports = validateEnv;
