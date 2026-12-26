const mongoose = require("mongoose");

const userAuthSchema = new mongoose.Schema(
  {
    // Core Authentication
    email: {
      type: String,
      required: true,
      minlength: 6,
      maxlength: 255,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
      minlength: 6,
      maxlength: 1024,
      select: false,
    },

    // System & Auth States
    isVerified: { type: Boolean, default: true },
    isAdmin: { type: Boolean, default: false },
    canEdit: { type: Boolean, default: false },
    hasSeenWelcome: { type: Boolean, default: false },

    provider: { type: String, default: "local", enum: ["local", "google"] },

    // Password Reset & Immediate Access-Token Revocation
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    tokenVersion: { type: Number, default: 0 },
    passwordChangedAt: { type: Date },

    // Real-Time System (Needed at the Auth level for socket connection checks)
    isOnline: { type: Boolean, default: false },
    lastSeen: { type: Date, default: Date.now },

    // ✅ Arrays explicitly capped at 5 tokens to manage devices securely
    fcmTokens: { type: [String], default: [], select: false }, // Push notification tokens
    refreshTokens: { type: [String], default: [], select: false }, // Security: Active Refresh Tokens
  },
  {
    timestamps: true,
  },
);

// =========================================================================
// ✅ FIX: Removed the 'next' parameter.
// This prevents Mongoose from incorrectly binding the transaction { session }
// options to 'next', totally eliminating the "next is not a function" error.
// =========================================================================
userAuthSchema.pre("save", function () {
  const MAX_TOKENS = 5;

  // Cap fcmTokens: authController & notifications.js insert newest tokens at index 0 ($position: 0)
  if (this.fcmTokens && this.fcmTokens.length > MAX_TOKENS) {
    this.fcmTokens = this.fcmTokens.slice(0, MAX_TOKENS);
  }

  // Cap refreshTokens: authController appends newest tokens to the end
  if (this.refreshTokens && this.refreshTokens.length > MAX_TOKENS) {
    this.refreshTokens = this.refreshTokens.slice(-MAX_TOKENS);
  }
});

userAuthSchema.index({ resetPasswordToken: 1 }, { sparse: true });
userAuthSchema.index({ isVerified: 1 });
userAuthSchema.index({ fcmTokens: 1 });
userAuthSchema.index(
  { isOnline: 1 },
  { partialFilterExpression: { isOnline: true } },
);
userAuthSchema.index(
  { isAdmin: 1 },
  { partialFilterExpression: { isAdmin: true } },
);

module.exports = mongoose.model("UserAuth", userAuthSchema);