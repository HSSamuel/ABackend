const mongoose = require("mongoose");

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
    alumniId: { type: String },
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
  },
  { timestamps: true },
);

userProfileSchema.index({
  fullName: "text",
  jobTitle: "text",
  organization: "text",
});
userProfileSchema.index(
  { alumniId: 1 },
  {
    unique: true,
    partialFilterExpression: { alumniId: { $type: "string", $gt: "" } },
  },
);
userProfileSchema.index({ yearOfAttendance: -1 });
userProfileSchema.index({ programmeTitle: 1 });
userProfileSchema.index({ skills: 1 });

module.exports = mongoose.model("UserProfile", userProfileSchema);