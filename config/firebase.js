const admin = require("firebase-admin");
const dotenv = require("dotenv");
const logger = require("../utils/logger"); // ✅ Import Logger

dotenv.config();

try {
  const rawAccount = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!rawAccount) {
    logger.error("❌ Firebase Admin Init Error: FIREBASE_SERVICE_ACCOUNT is missing.");
  } else if (!admin.apps.length) {
    const jsonStr = rawAccount.startsWith("{")
      ? rawAccount
      : Buffer.from(rawAccount, "base64").toString("utf8");
    const serviceAccount = JSON.parse(jsonStr);
    if (typeof serviceAccount.private_key === "string") {
      serviceAccount.private_key = serviceAccount.private_key.replace(
        /\\n/g,
        "\n",
      );
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    logger.info("🔥 Firebase Admin Initialized Successfully");
  }
} catch (error) {
  logger.error(`❌ Firebase Admin Init Error: ${error.message}`);
}

module.exports = admin;
