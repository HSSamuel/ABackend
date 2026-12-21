const router = require("express").Router();
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const UserSettings = require("../models/UserSettings");
const Group = require("../models/Group");
const Conversation = require("../models/Conversation");
const verifyToken = require("./verifyToken");
const upload = require("../config/cloudinary");
const { generateAlumniId } = require("../utils/idGenerator");
const { notifyPeersOfNewUser } = require("../utils/notificationHandler");

// =========================================================
// ✅ CLEANED: Profile Completeness Logic
// =========================================================
const calculateProfileCompleteness = (profile) => {
  let totalScore = 0;
  // We now base completion strictly on the 5 available core fields
  const maxScore = 5;

  if (profile.profilePicture && profile.profilePicture.trim() !== "")
    totalScore++;
  if (profile.jobTitle && profile.jobTitle.trim() !== "") totalScore++;
  if (profile.organization && profile.organization.trim() !== "") totalScore++;
  if (profile.bio && profile.bio.trim() !== "") totalScore++;
  if (profile.yearOfAttendance) totalScore++;

  const percent = totalScore / maxScore;
  return {
    percent: percent,
    isComplete: percent >= 0.99, // Using 0.99 to account for tiny JS float math discrepancies
  };
};

// =========================================================
// 1. UPDATE PROFILE
// =========================================================
router.put("/update", verifyToken, (req, res) => {
  const uploadMiddleware = upload.single("profilePicture");

  const cleanupAvatar = async (file) => {
    if (!file || !file.filename) return;
    try {
      await upload.cloudinary.uploader.destroy(file.filename);
    } catch (_) {}
  };

  uploadMiddleware(req, res, async (err) => {
    if (err) {
      const status =
        err.statusCode || (err.name === "MulterError" ? 400 : 500);
      return res.status(status).json({
        message: err.message || "Image upload failed.",
      });
    }

    try {
      const currentProfile = await UserProfile.findOne({
        userId: req.user._id,
      });
      if (!currentProfile) {
        await cleanupAvatar(req.file);
        return res.status(404).json({ message: "User profile not found" });
      }

      const hasYearField = Object.prototype.hasOwnProperty.call(
        req.body,
        "yearOfAttendance",
      );
      let newYear = currentProfile.yearOfAttendance;
      if (hasYearField) {
        const rawYear = req.body.yearOfAttendance;
        if (!rawYear || rawYear === "null" || rawYear === "") {
          newYear = currentProfile.yearOfAttendance || null;
        } else {
          const parsed = Number(rawYear);
          const currentYear = new Date().getFullYear();
          if (isNaN(parsed) || parsed < 1973 || parsed > currentYear) {
            await cleanupAvatar(req.file);
            return res.status(400).json({
              message: `Year of attendance must be between 1973 and ${currentYear}.`,
            });
          }
          newYear = parsed;
        }
      }

      let generatedAlumniId = currentProfile.alumniId;
      let isFirstTimeSetup = false;

      if (!generatedAlumniId && newYear) {
        generatedAlumniId = await generateAlumniId(newYear);
        isFirstTimeSetup = true;
      }

      // 3. GROUP, CONVERSATION & LIVE SOCKET ROOM SYNC (Year Change)
      const oldYear = currentProfile.yearOfAttendance;
      if (newYear && newYear != oldYear) {
        if (oldYear) {
          const oldGroupName = `Class of ${oldYear}`;
          const oldGroup = await Group.findOneAndUpdate(
            { name: oldGroupName, type: "Class" },
            { $pull: { members: req.user._id, admins: req.user._id } },
          );
          if (oldGroup) {
            await Conversation.updateOne(
              { groupId: oldGroup._id },
              { $pull: { participants: req.user._id } },
            );
            if (req.io) {
              req.io
                .in(req.user._id.toString())
                .socketsLeave(oldGroup._id.toString());
            }
          }
        }
        const newGroupName = `Class of ${newYear}`;
        const newGroup = await Group.findOneAndUpdate(
          { name: newGroupName, type: "Class" },
          {
            $addToSet: { members: req.user._id },
            $setOnInsert: {
              description: `Official group for the ${newGroupName}`,
            },
          },
          { upsert: true, new: true },
        );
        if (newGroup) {
          await Conversation.updateOne(
            { groupId: newGroup._id },
            { $addToSet: { participants: req.user._id } },
          );
          if (req.io) {
            req.io
              .in(req.user._id.toString())
              .socketsJoin(newGroup._id.toString());
          }
        }
      }

      // 4. Prepare Partial-Safe Update Payload
      const profileUpdateData = {
        alumniId: generatedAlumniId,
      };
      if (req.body.fullName !== undefined)
        profileUpdateData.fullName = req.body.fullName;
      if (req.body.bio !== undefined) profileUpdateData.bio = req.body.bio;
      if (req.body.jobTitle !== undefined)
        profileUpdateData.jobTitle = req.body.jobTitle;
      if (req.body.organization !== undefined)
        profileUpdateData.organization = req.body.organization;
      if (hasYearField) profileUpdateData.yearOfAttendance = newYear;
      if (req.body.programmeTitle !== undefined)
        profileUpdateData.programmeTitle = req.body.programmeTitle;
      if (req.body.customProgramme !== undefined)
        profileUpdateData.customProgramme = req.body.customProgramme;

      if (req.file) {
        profileUpdateData.profilePicture = req.file.path;
      }

      // 5. UPDATE PROFILE
      const updatedProfile = await UserProfile.findOneAndUpdate(
        { userId: req.user._id },
        { $set: profileUpdateData },
        { new: true, runValidators: true },
      );

      const currentSettings = await UserSettings.findOne({
        userId: req.user._id,
      });

      if (isFirstTimeSetup) {
        notifyPeersOfNewUser(updatedProfile).catch((err) =>
          console.error("❌ Peer notification failed:", err),
        );
      }

      const profileObj = updatedProfile.toObject();
      const settingsObj = currentSettings ? currentSettings.toObject() : {};
      delete profileObj._id;
      delete settingsObj._id;

      res.status(200).json({
        ...profileObj,
        ...settingsObj,
        _id: req.user._id,
        userId: req.user._id,
      });
    } catch (dbError) {
      await cleanupAvatar(req.file);
      console.error("❌ DATABASE ERROR:", dbError);
      const status = dbError.name === "ValidationError" ? 400 : 500;
      res
        .status(status)
        .json({ message: dbError.message || "Database Error" });
    }
  });
});

// =========================================================
// 2. GET MY PROFILE (With Calculated Stats)
// =========================================================
router.get("/me", verifyToken, async (req, res) => {
  try {
    const [auth, profile, settings] = await Promise.all([
      UserAuth.findById(req.user._id).select(
        "email isVerified isAdmin canEdit canCreatePolls isOnline lastSeen",
      ),
      UserProfile.findOne({ userId: req.user._id }),
      UserSettings.findOne({ userId: req.user._id }),
    ]);

    if (!auth || !profile) {
      return res.status(404).json({ message: "User not found" });
    }

    const completeness = calculateProfileCompleteness(profile);
    const profileObj = profile.toObject();
    const settingsObj = settings ? settings.toObject() : {};
    delete profileObj._id;
    delete settingsObj._id;

    const fullProfile = {
      ...profileObj,
      ...settingsObj,
      _id: auth._id,
      userId: auth._id,
      email: auth.email,
      isVerified: auth.isVerified,
      isAdmin: auth.isAdmin,
      canEdit: auth.canEdit,
      canCreatePolls: auth.canCreatePolls,
      isOnline: auth.isOnline,
      lastSeen: auth.lastSeen,
      profileCompletionPercent: completeness.percent,
      isProfileComplete: completeness.isComplete,
    };

    res.status(200).json(fullProfile);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 3. WELCOME STATUS
// =========================================================
router.put("/welcome-seen", verifyToken, async (req, res) => {
  try {
    await UserSettings.findOneAndUpdate(
      { userId: req.user._id },
      { $set: { hasSeenWelcome: true } },
      { upsert: true, new: true },
    );
    res.status(200).json({ message: "Welcome status updated" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
