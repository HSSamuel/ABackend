const mongoose = require("mongoose");
const { generateSlugCode } = require("../utils/shareCode");

const programmeSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
  },
  // ❌ REMOVED: code field
  description: {
    type: String,
    required: false,
    default: "",
  },
  location: {
    type: String,
    required: false,
    default: "",
    trim: true,
  },
  duration: {
    type: String,
    required: false,
    default: "",
    trim: true,
  },
  fee: {
    type: String,
    required: false,
    default: "",
    trim: true,
  },
  image: {
    type: String,
    required: false,
    default: "",
  },
  // ✅ Array to store multiple images
  images: {
    type: [String],
    default: [],
  },
  shareCode: {
    type: String,
    trim: true,
    lowercase: true,
    maxlength: 64,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

programmeSchema.pre("save", function () {
  if (!this.shareCode) {
    this.shareCode = generateSlugCode(this.title, 4, 28);
  }
});

programmeSchema.index({ createdAt: -1 });
programmeSchema.index({ title: 1 });
programmeSchema.index(
  { shareCode: 1 },
  {
    unique: true,
    partialFilterExpression: { shareCode: { $type: "string", $gt: "" } },
  },
);

module.exports = mongoose.model("Programme", programmeSchema);