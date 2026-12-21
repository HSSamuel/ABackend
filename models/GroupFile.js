const mongoose = require("mongoose");

const groupFileSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
    },
    uploader: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth", // Links to the user who uploaded
      required: true,
    },
    fileName: { type: String, required: true, trim: true, maxlength: 255 },
    fileUrl: { type: String, required: true },
    fileType: { type: String, maxlength: 120 },
    size: { type: Number, min: 0 },
  },
  { timestamps: true },
);

groupFileSchema.index({ groupId: 1, createdAt: -1 });
groupFileSchema.index({ uploader: 1 });

module.exports = mongoose.model("GroupFile", groupFileSchema);
