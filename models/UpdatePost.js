const mongoose = require("mongoose");
const { generateShortCode } = require("../utils/shareCode");

// Schema for Comments inside a Post
const commentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
      required: true,
    },
    text: { type: String, required: true, maxlength: 500, trim: true },
    isEdited: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// Main Post Schema
const updatePostSchema = new mongoose.Schema(
  {
    authorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
      required: true,
    },

    text: { type: String, maxlength: 1000, default: "" },
    mediaUrl: { type: String, default: "" }, // Kept for backward compatibility
    mediaUrls: { type: [String], default: [] }, // ✅ NEW: Array for multiple images
    mediaType: {
      type: String,
      enum: ["image", "video", "none"],
      default: "none",
    },

    likes: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],
    comments: [commentSchema],

    isBlocked: { type: Boolean, default: false },
    shareCode: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 32,
    },
  },
  {
    timestamps: true,
  },
);

updatePostSchema.pre("save", function () {
  if (!this.shareCode) {
    this.shareCode = generateShortCode(8);
  }
});

updatePostSchema.index({ isBlocked: 1, createdAt: -1 });
updatePostSchema.index({ authorId: 1, createdAt: -1 });
updatePostSchema.index(
  { shareCode: 1 },
  {
    unique: true,
    partialFilterExpression: { shareCode: { $type: "string", $gt: "" } },
  },
);

module.exports = mongoose.model("UpdatePost", updatePostSchema);
