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
    alumniId: { type: String, unique: true, sparse: true },
    profilePicture: { type: String, default: "" },
    bio: { type: String, default: "" },

    // Professional Fields
    skills: { type: [String], default: [] },
    jobTitle: { type: String, default: "" },
    organization: { type: String, default: "" },

    // ASCON History
    programmeTitle: { type: String, required: false },
    customProgramme: { type: String, default: "" },
    yearOfAttendance: { type: Number, required: false },
  },
  { timestamps: true },
);

userProfileSchema.index({
  fullName: "text",
  jobTitle: "text",
  organization: "text",
});
userProfileSchema.index({ yearOfAttendance: -1 });
userProfileSchema.index({ programmeTitle: 1 });

module.exports = mongoose.model("UserProfile", userProfileSchema);