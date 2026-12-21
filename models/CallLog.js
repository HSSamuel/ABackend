const mongoose = require("mongoose");

const callLogSchema = new mongoose.Schema(
  {
    caller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
      required: true,
    },
    receiver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
      required: true,
    },
    channelName: {
      type: String,
      required: true,
    },
    callType: {
      type: String,
      enum: ["voice", "video"],
      default: "voice",
    },
    status: {
      type: String,
      enum: ["initiated", "ringing", "ongoing", "ended", "missed", "declined"],
      default: "initiated",
    },
    startTime: { type: Date, default: Date.now },
    endTime: { type: Date },
    duration: { type: Number, default: 0, min: 0 },

    callerName: { type: String },
    callerPic: { type: String },
    receiverName: { type: String },
    receiverPic: { type: String },

    // ✅ NEW: Soft Delete Tracking Array
    deletedFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "UserAuth" }],
  },
  { timestamps: true },
);

callLogSchema.index({ caller: 1, createdAt: -1 });
callLogSchema.index({ receiver: 1, createdAt: -1 });
callLogSchema.index({ channelName: 1, createdAt: -1 });

module.exports = mongoose.model("CallLog", callLogSchema);