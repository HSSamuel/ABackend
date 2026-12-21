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
    bio: { type: String, default: "", trim: true, maxlength: 1000 },

    // Professional Fields
    skills: { type: [String], default: [] },
    jobTitle: { type: String, default: "", trim: true, maxlength: 150 },
    organization: { type: String, default: "", trim: true, maxlength: 200 },

    // ASCON History
    programmeTitle: { type: String, required: false, trim: true, maxlength: 200 },
    customProgramme: { type: String, default: "", trim: true, maxlength: 200 },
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
userProfileSchema.index({ skills: 1 });

module.exports = mongoose.model("UserProfile", userProfileSchema);