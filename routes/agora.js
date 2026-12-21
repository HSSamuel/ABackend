const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const router = express.Router();
const verify = require("./verifyToken"); // Ensures only logged-in users can get tokens
const { generateToken } = require("../controllers/agoraController");

const agoraTokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { error: "Too many call token requests. Please try again shortly." },
  standardHeaders: true,
  legacyHeaders: false,
});

// POST /api/agora/token
router.post("/token", verify, agoraTokenLimiter, generateToken);

module.exports = router;