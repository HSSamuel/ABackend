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
const { sanitizeMongoKeys } = require("../utils/sanitize");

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

const parseSkillsInput = (raw) => {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch (_) {
        items = trimmed.split(",");
      }
    } else if (trimmed.length > 0) {
      items = trimmed.split(",");
    }
  }

  const seen = new Set();
  const clean = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const val = item.trim().slice(0, 50);
    if (!val) continue;
    const key = val.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(val);
      if (clean.length >= 20) break;
    }
  }
  return clean;
};

const extractProfilePublicId = (url) => {
  if (typeof url !== "string") return null;
  const match = url.match(/\/(ascon_alumni_profiles\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/);
  return match ? match[1] : null;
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

      const body = sanitizeMongoKeys(req.body || {});
      const hasYearField = Object.prototype.hasOwnProperty.call(
        body,
        "yearOfAttendance",
      );
      const existingYear = currentProfile.yearOfAttendance;
      let newYear = existingYear;
      if (hasYearField) {
        const rawYear = body.yearOfAttendance;
        if (
          rawYear !== null &&
          rawYear !== undefined &&
          rawYear !== "null" &&
          rawYear !== ""
        ) {
          const parsed = Number(rawYear);
          const maxYear = new Date().getFullYear() + 1;
          if (!Number.isInteger(parsed) || parsed < 1973 || parsed > maxYear) {
            await cleanupAvatar(req.file);
            return res.status(400).json({
              message: `Year of attendance must be a whole number between 1973 and ${maxYear}.`,
            });
          }
          if (existingYear && Number(existingYear) !== parsed) {
            await cleanupAvatar(req.file);
            return res.status(403).json({
              message:
                "Year of attendance cannot be changed once set. Contact an administrator if a correction is needed.",
            });
          }
          newYear = parsed;
        }
      }

      // 1. Prepare Partial-Safe Update Payload (yearOfAttendance is immutable once set)
      const profileUpdateData = {};
      if (body.fullName !== undefined)
        profileUpdateData.fullName = body.fullName;
      if (body.bio !== undefined) profileUpdateData.bio = body.bio;
      if (body.jobTitle !== undefined)
        profileUpdateData.jobTitle = body.jobTitle;
      if (body.organization !== undefined)
        profileUpdateData.organization = body.organization;
      if (!existingYear && hasYearField && newYear != null)
        profileUpdateData.yearOfAttendance = newYear;
      if (body.programmeTitle !== undefined)
        profileUpdateData.programmeTitle = body.programmeTitle;
      if (body.customProgramme !== undefined)
        profileUpdateData.customProgramme = body.customProgramme;
      if (Object.prototype.hasOwnProperty.call(body, "skills")) {
        profileUpdateData.skills = parseSkillsInput(body.skills);
      }

      const previousAvatarUrl = currentProfile.profilePicture;
      if (req.file) {
        profileUpdateData.profilePicture = req.file.path;
      }

      // 2. Validate & persist profile FIRST before burning Alumni ID or mutating Groups
      let updatedProfile = await UserProfile.findOneAndUpdate(
        { userId: req.user._id },
        { $set: profileUpdateData },
        { new: true, runValidators: true },
      );

      // 3. Mint Alumni ID only AFTER profile validation succeeds
      let isFirstTimeSetup = false;
      if (!updatedProfile.alumniId && newYear) {
        const generatedAlumniId = await generateAlumniId(newYear);
        const withId = await UserProfile.findOneAndUpdate(
          {
            userId: req.user._id,
            $or: [
              { alumniId: { $exists: false } },
              { alumniId: null },
              { alumniId: "" },
            ],
          },
          { $set: { alumniId: generatedAlumniId } },
          { new: true },
        );
        if (withId) {
          updatedProfile = withId;
          isFirstTimeSetup = true;
        }
      }

      // 4. INITIAL CLASS GROUP, CONVERSATION & SOCKET ROOM SYNC (only when year is set for the first time)
      if (!existingYear && newYear) {
        const newGroupName = `Class of ${newYear}`;
        let newGroup;
        try {
          newGroup = await Group.findOneAndUpdate(
            { name: newGroupName, type: "Class" },
            {
              $addToSet: { members: req.user._id },
              $setOnInsert: {
                description: `Official group for the ${newGroupName}`,
              },
            },
            { upsert: true, new: true },
          );
        } catch (groupErr) {
          if (groupErr.code === 11000) {
            newGroup = await Group.findOneAndUpdate(
              { name: newGroupName, type: "Class" },
              { $addToSet: { members: req.user._id } },
              { new: true },
            );
          } else {
            throw groupErr;
          }
        }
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

      // Best-effort cleanup of replaced Cloudinary avatar
      if (req.file && previousAvatarUrl && previousAvatarUrl !== req.file.path) {
        const oldPublicId = extractProfilePublicId(previousAvatarUrl);
        if (oldPublicId) {
          upload.cloudinary.uploader.destroy(oldPublicId).catch(() => {});
        }
      }

      const [auth, currentSettings] = await Promise.all([
        UserAuth.findById(req.user._id)
          .select("email isVerified isAdmin canEdit isOnline lastSeen")
          .lean(),
        UserSettings.findOne({ userId: req.user._id }).lean(),
      ]);

      if (isFirstTimeSetup) {
        notifyPeersOfNewUser(updatedProfile).catch((err) =>
          console.error("❌ Peer notification failed:", err),
        );
      }

      const completeness = calculateProfileCompleteness(updatedProfile);
      const profileObj = updatedProfile.toObject();
      const settingsObj = currentSettings ? { ...currentSettings } : {};
      delete profileObj._id;
      delete settingsObj._id;

      res.status(200).json({
        ...profileObj,
        ...settingsObj,
        _id: req.user._id,
        userId: req.user._id,
        ...(auth
          ? {
              email: auth.email,
              isVerified: auth.isVerified,
              isAdmin: auth.isAdmin,
              canEdit: auth.canEdit,
              isOnline: auth.isOnline,
              lastSeen: auth.lastSeen,
            }
          : {}),
        profileCompletionPercent: completeness.percent,
        isProfileComplete: completeness.isComplete,
      });
    } catch (dbError) {
      await cleanupAvatar(req.file);
      console.error("❌ DATABASE ERROR:", dbError);
      const status =
        dbError.statusCode || (dbError.name === "ValidationError" ? 400 : 500);
      res.status(status).json({
        message:
          status < 500
            ? dbError.message || "Invalid profile data."
            : "Failed to update profile. Please try again.",
      });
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
        "email isVerified isAdmin canEdit isOnline lastSeen",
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
