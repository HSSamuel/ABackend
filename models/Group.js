const mongoose = require("mongoose");

const noticeSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 200 },
  content: { type: String, required: true, trim: true, maxlength: 3000 },
  postedBy: { type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" },
  createdAt: { type: Date, default: Date.now },
});

const groupSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 150 },
  description: { type: String, default: "", trim: true, maxlength: 1000 },
  type: {
    type: String,
    enum: ["Chapter", "Interest", "Class", "General"],
    default: "Interest",
  },
  icon: { type: String, default: "" },
  members: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],
  admins: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],

  // ✅ NEW: Notice Board Schema embedded
  notices: [noticeSchema],

  createdAt: { type: Date, default: Date.now },
});

groupSchema.index({ members: 1 });
// Note: Drop legacy `name_1_type_1` in Atlas after deploying so this single unique index serves both uniqueness and type-sorted queries.
groupSchema.index({ type: 1, name: 1 }, { unique: true });

module.exports = mongoose.model("Group", groupSchema);