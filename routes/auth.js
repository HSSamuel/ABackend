const router = require("express").Router();
const rateLimit = require("express-rate-limit");
const upload = require("../config/cloudinary"); // ✅ ADDED: Import Cloudinary Multer

const {
  register,
  login,
  googleLogin,
  refreshToken,
  forgotPassword,
  resetPassword,
  logout,
} = require("../controllers/authController");

const verifyToken = require("./verifyToken");
const { sanitizeBody } = require("../utils/sanitize");

const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: {
    message:
      "Too many password reset requests from this IP, please try again after an hour.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: {
    message: "Too many login attempts. Please try again after 15 minutes.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: {
    message: "Too many registration attempts. Please try again in an hour.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: {
    message: "Too many token refresh requests. Please try again shortly.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const resetExecuteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: {
    message: "Too many password reset attempts. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ==========================================
// 🔓 PUBLIC ROUTES (No Token Required)
// ==========================================
router.post(
  "/register",
  registerLimiter,
  upload.single("profilePicture"),
  sanitizeBody,
  register,
);

router.post("/login", loginLimiter, login);
router.post("/google", loginLimiter, googleLogin);
router.post("/refresh", refreshLimiter, refreshToken);
router.post("/forgot-password", passwordResetLimiter, forgotPassword);
router.post("/reset-password", resetExecuteLimiter, resetPassword);

// ==========================================
// 🔒 PROTECTED ROUTES (Token Required)
// ==========================================
router.post("/logout", verifyToken, logout);

// ==========================================
// 🔓 APP VERSION CONFIGURATION (Legacy alias synced with MIN_APP_VERSION)
// ==========================================
router.get("/app-version", (req, res) => {
  const minVersion = process.env.MIN_APP_VERSION || "2.1.0";
  res.set("Cache-Control", "no-store");
  res.json({
    success: true,
    data: {
      latestVersion: process.env.LATEST_APP_VERSION || minVersion,
      minRequiredVersion: minVersion,
      playStoreUrl:
        "https://play.google.com/store/apps/details?id=com.ascon.app",
    },
  });
});

module.exports = router;
