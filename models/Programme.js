const mongoose = require("mongoose");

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
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

programmeSchema.index({ createdAt: -1 });
programmeSchema.index({ title: 1 });

module.exports = mongoose.model("Programme", programmeSchema);