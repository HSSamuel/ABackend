const mongoose = require("mongoose");
const { generateSlugCode } = require("../utils/shareCode");

const userProfileSchema = new mongoose.Schema(
  {
    // Link to the Auth Account
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserAuth",
      required: true,
      unique: true,
    },

    // Core Identity
    fullName: {
      type: String,
      required: true,
      minlength: 2,
      maxlength: 255,
      trim: true,
    },
    profilePicture: { type: String, default: "" },
    bio: { type: String, default: "", trim: true, maxlength: 1000 },

    // Professional Fields
    skills: {
      type: [
        {
          type: String,
          trim: true,
          maxlength: 50,
        },
      ],
      default: [],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length <= 20,
        message: "You can list up to 20 skills.",
      },
    },
    jobTitle: { type: String, default: "", trim: true, maxlength: 150 },
    organization: { type: String, default: "", trim: true, maxlength: 200 },

    // ASCON History
    programmeTitle: { type: String, required: false, trim: true, maxlength: 200 },
    customProgramme: { type: String, default: "", trim: true, maxlength: 200 },
    yearOfAttendance: {
      type: Number,
      required: false,
      min: 1973,
      validate: {
        validator: (v) =>
          v == null ||
          (Number.isInteger(v) && v <= new Date().getFullYear() + 1),
        message: "Year of attendance must be a valid integer year.",
      },
    },

    // Public non-enumerable profile slug (hides UserAuth._id in shared links)
    shareCode: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 64,
    },
  },
  { timestamps: true },
);

userProfileSchema.pre("save", function () {
  if (!this.shareCode) {
    this.shareCode = generateSlugCode(this.fullName, 4, 24);
  }
});

userProfileSchema.index({
  fullName: "text",
  jobTitle: "text",
  organization: "text",
});

userProfileSchema.index({ yearOfAttendance: -1 });
userProfileSchema.index({ programmeTitle: 1 });
userProfileSchema.index({ skills: 1 });
userProfileSchema.index(
  { shareCode: 1 },
  {
    unique: true,
    partialFilterExpression: { shareCode: { $type: "string", $gt: "" } },
  },
);

module.exports = mongoose.model("UserProfile", userProfileSchema);