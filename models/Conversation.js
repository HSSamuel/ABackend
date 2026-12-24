const mongoose = require("mongoose");

const conversationSchema = new mongoose.Schema(
  {
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],
    lastMessage: { type: String, default: "" },
    lastMessageSender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
    },
    lastMessageAt: { type: Date, default: Date.now },
    isGroup: { type: Boolean, default: false },
    groupName: { type: String, default: "" },
    groupAdmin: { type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" },

    // Deterministic key for 1-on-1 DMs (sorted participant IDs) to prevent duplicate conversations
    dmKey: { type: String },

    // ✅ Link to the Community Group ID
    groupId: { type: mongoose.Schema.Types.ObjectId, ref: "Group" },

    // Per-user read watermark for group conversations (userId -> Date)
    lastReadBy: {
      type: Map,
      of: Date,
      default: {},
    },

    // ✅ NEW: Soft Delete Tracking Array
    deletedFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],
  },
  { timestamps: true },
);

conversationSchema.index({ participants: 1, lastMessageAt: -1 });
conversationSchema.index(
  { groupId: 1 },
  {
    unique: true,
    partialFilterExpression: { groupId: { $type: "objectId" } },
  },
);
conversationSchema.index(
  { dmKey: 1 },
  {
    unique: true,
    partialFilterExpression: { dmKey: { $type: "string", $gt: "" } },
  },
);

module.exports = mongoose.model("Conversation", conversationSchema);
