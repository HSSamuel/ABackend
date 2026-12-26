const mongoose = require("mongoose");
const { generateSlugCode } = require("../utils/shareCode");

const eventSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
  },
  description: {
    type: String,
    required: false,
    default: "",
  },
  date: {
    type: Date,
    required: true,
    default: Date.now,
  },
  time: {
    type: String,
    trim: true,
    default: "",
  },
  location: {
    type: String,
    trim: true,
    default: "",
  },
  type: {
    type: String,
    enum: [
      "News",
      "Event",
      "Webinar",
      "Reunion",
      "Seminar",
      "Conference",
      "Workshop",
      "Symposium",
      "AGM",
      "Induction",
    ],
    default: "News",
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
  // ✅ RSVP attendees (ordered oldest -> newest)
  attendees: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
    },
  ],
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

eventSchema.pre("save", function () {
  if (!this.shareCode) {
    this.shareCode = generateSlugCode(this.title, 4, 28);
  }
});

eventSchema.set("toJSON", {
  virtuals: true,
  transform: (doc, ret) => {
    ret.id = ret._id;
    return ret;
  },
});

eventSchema.index({ date: -1 });
eventSchema.index({ type: 1, date: -1 });
eventSchema.index({ createdAt: -1 });
eventSchema.index(
  { shareCode: 1 },
  {
    unique: true,
    partialFilterExpression: { shareCode: { $type: "string", $gt: "" } },
  },
);
eventSchema.index({ attendees: 1 });

module.exports = mongoose.model("Event", eventSchema);