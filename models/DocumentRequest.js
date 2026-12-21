const mongoose = require("mongoose");

const documentRequestSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "UserAuth", required: true },
    type: {
      type: String,
      enum: [
        "Transcript",
        "Certificate",
        "Reference Letter",
        "Statement of Result",
      ],
      required: true,
    },
    details: { type: String, required: true, trim: true, maxlength: 1500 },
    status: {
      type: String,
      enum: ["Pending", "Processing", "Ready", "Delivered", "Rejected"],
      default: "Pending",
    },
    adminComment: { type: String, default: "", trim: true, maxlength: 1500 },
  },
  { timestamps: true },
);

documentRequestSchema.index({ user: 1, createdAt: -1 });
documentRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model("DocumentRequest", documentRequestSchema);
