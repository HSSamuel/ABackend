const mongoose = require("mongoose");

const userAuthSchema = new mongoose.Schema(
  {
    // Core Authentication
    email: { type: String, required: true, max: 255, min: 6, unique: true },
    password: { type: String, required: true, max: 1024, min: 6 },

    // System & Auth States
    isVerified: { type: Boolean, default: true },
    isAdmin: { type: Boolean, default: false },
    canEdit: { type: Boolean, default: false },
    canCreatePolls: { type: Boolean, default: false },

    provider: { type: String, default: "local", enum: ["local", "google"] },

    // Password Reset
    resetPasswordToken: { type: String },
    resetPasswordExpires: { type: Date },

    // Real-Time System (Needed at the Auth level for socket connection checks)
    isOnline: { type: Boolean, default: false },
    lastSeen: { type: Date, default: Date.now },

    // ✅ Arrays explicitly capped at 5 tokens to manage devices securely
    fcmTokens: { type: [String], default: [] }, // Push notification tokens
    refreshTokens: { type: [String], default: [] }, // Security: Active Refresh Tokens
  },
  {
    timestamps: true,
  },
);

// =========================================================================
// ✅ ADDED: Pre-Save Hook to globally enforce the Array Cap Limits
// This guarantees arrays will never exceed 5 elements, even if manipulated
// directly via .push() and .save() elsewhere in the application.
// =========================================================================
userAuthSchema.pre("save", function (next) {
  const MAX_TOKENS = 5;

  // Cap fcmTokens: The authController unshifts to position 0,
  // so the first 5 elements are the newest ones.
  if (this.fcmTokens && this.fcmTokens.length > MAX_TOKENS) {
    this.fcmTokens = this.fcmTokens.slice(0, MAX_TOKENS);
  }

  // Cap refreshTokens: The authController appends to the end,
  // so the last 5 elements are the newest ones.
  if (this.refreshTokens && this.refreshTokens.length > MAX_TOKENS) {
    this.refreshTokens = this.refreshTokens.slice(-MAX_TOKENS);
  }

  next();
});

module.exports = mongoose.model("UserAuth", userAuthSchema);
