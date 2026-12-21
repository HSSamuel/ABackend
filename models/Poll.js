const mongoose = require("mongoose");

const pollSchema = new mongoose.Schema({
  question: { type: String, required: true, trim: true, maxlength: 300 },
  options: [
    {
      text: { type: String, required: true, trim: true, maxlength: 120 },
      voteCount: { type: Number, default: 0, min: 0 },
    },
  ],
  votedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],

  // ✅ UPDATED: Made Group Optional (for Global Dashboard Polls)
  group: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Group",
    required: false,
  },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" },
  isActive: { type: Boolean, default: true },
  expiresAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});

pollSchema.index({ group: 1, isActive: 1, createdAt: -1 });
pollSchema.index({ isActive: 1, expiresAt: 1 });

module.exports = mongoose.model("Poll", pollSchema);
