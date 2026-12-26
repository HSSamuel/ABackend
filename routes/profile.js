const router = require("express").Router();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const Group = require("../models/Group");
const GroupFile = require("../models/GroupFile");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Notification = require("../models/Notification");
const UpdatePost = require("../models/UpdatePost");
const CallLog = require("../models/CallLog");
const verifyToken = require("./verifyToken");
const upload = require("../config/cloudinary");
const { generateAlumniId } = require("../utils/idGenerator");
const { notifyPeersOfNewUser } = require("../utils/notificationHandler");
const { sanitizeMongoKeys } = require("../utils/sanitize");
const logger = require("../utils/logger");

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
  const match = url.match(
    /\/(ascon_alumni_profiles\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
  );
  return match ? decodeURIComponent(match[1]) : null;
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

    let avatarPersisted = false;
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
        { returnDocument: "after", runValidators: true },
      );
      if (req.file && updatedProfile) {
        avatarPersisted = true;
      }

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
            {
              $addToSet: { participants: req.user._id },
              $set: { [`lastReadBy.${req.user._id}`]: new Date() },
            },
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

      const auth = await UserAuth.findById(req.user._id)
        .select(
          "email isVerified isAdmin canEdit isOnline lastSeen hasSeenWelcome",
        )
        .lean();

      if (isFirstTimeSetup) {
        notifyPeersOfNewUser(updatedProfile).catch((err) =>
          logger.error(`❌ Peer notification failed: ${err.message}`),
        );
      }

      const completeness = calculateProfileCompleteness(updatedProfile);
      const profileObj = updatedProfile.toObject();
      delete profileObj._id;

      res.status(200).json({
        ...profileObj,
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
              hasSeenWelcome: Boolean(auth.hasSeenWelcome),
            }
          : {}),
        profileCompletionPercent: completeness.percent,
        isProfileComplete: completeness.isComplete,
      });
    } catch (dbError) {
      if (!avatarPersisted) {
        await cleanupAvatar(req.file);
      }
      logger.error(`❌ Profile Update DB Error: ${dbError.message}`);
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
    const [auth, profile] = await Promise.all([
      UserAuth.findById(req.user._id)
        .select(
          "email isVerified isAdmin canEdit isOnline lastSeen hasSeenWelcome",
        )
        .lean(),
      UserProfile.findOne({ userId: req.user._id }).lean(),
    ]);

    if (!auth || !profile) {
      return res.status(404).json({ message: "User not found" });
    }

    const completeness = calculateProfileCompleteness(profile);
    const { _id: _profileId, ...profileObj } = profile;

    const fullProfile = {
      ...profileObj,
      _id: auth._id,
      userId: auth._id,
      email: auth.email,
      isVerified: auth.isVerified,
      isAdmin: auth.isAdmin,
      canEdit: auth.canEdit,
      isOnline: auth.isOnline,
      lastSeen: auth.lastSeen,
      hasSeenWelcome: Boolean(auth.hasSeenWelcome),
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
    await UserAuth.findByIdAndUpdate(req.user._id, {
      $set: { hasSeenWelcome: true },
    });
    res.status(200).json({ message: "Welcome status updated" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 4. SELF-SERVICE ACCOUNT DELETION (Play Store / App Store Compliance)
// =========================================================
router.delete("/me", verifyToken, async (req, res) => {
  const userId = req.user._id.toString();
  const { password, confirmDelete } = req.body || {};

  let session;
  try {
    const userAuth = await UserAuth.findById(userId).select(
      "+password email provider isAdmin",
    );
    if (!userAuth) {
      return res.status(404).json({ message: "Account not found." });
    }

    const superAdmins = (process.env.SUPER_ADMIN_EMAILS || "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (superAdmins.includes((userAuth.email || "").toLowerCase())) {
      return res.status(403).json({
        message: "Super-admin accounts cannot be self-deleted.",
      });
    }

    if (userAuth.provider === "local") {
      if (!password || typeof password !== "string") {
        return res.status(400).json({
          message: "Please enter your password to confirm account deletion.",
        });
      }
      const validPass = await bcrypt.compare(password, userAuth.password);
      if (!validPass) {
        return res.status(401).json({ message: "Incorrect password." });
      }
    } else if (confirmDelete !== true) {
      return res.status(400).json({
        message: "Explicit confirmation is required to delete your account.",
      });
    }

    const [
      userProfileDoc,
      userPosts,
      userGroupFiles,
      userMediaMessages,
      affectedConvs,
    ] = await Promise.all([
      UserProfile.findOne({ userId }).select("profilePicture").lean(),
      UpdatePost.find({ authorId: userId })
        .select("mediaUrl mediaUrls mediaType")
        .lean(),
      GroupFile.find({ uploader: userId }).select("fileUrl").lean(),
      Message.find({ sender: userId, fileUrl: { $nin: [null, ""] } })
        .select("fileUrl type")
        .lean(),
      Conversation.find({
        $or: [{ participants: userId }, { lastMessageSender: userId }],
      })
        .select("_id")
        .lean(),
    ]);

    session = await mongoose.startSession();
    session.startTransaction();

    await UserAuth.findByIdAndDelete(userId, { session });
    await Promise.all([
      UserProfile.findOneAndDelete({ userId }, { session }),
      Notification.deleteMany({ recipientId: userId }, { session }),
      Notification.updateMany(
        { $or: [{ readBy: userId }, { deletedBy: userId }] },
        { $pull: { readBy: userId, deletedBy: userId } },
        { session },
      ),
      Message.deleteMany({ sender: userId }, { session }),
      Message.updateMany(
        { "reactions.userId": userId },
        { $pull: { reactions: { userId } } },
        { session },
      ),
      Group.updateMany(
        { $or: [{ members: userId }, { admins: userId }] },
        { $pull: { members: userId, admins: userId } },
        { session },
      ),
      Conversation.updateMany(
        { participants: userId },
        {
          $pull: { participants: userId, deletedFor: userId },
          $unset: { [`lastReadBy.${userId}`]: "" },
        },
        { session },
      ),
      UpdatePost.deleteMany({ authorId: userId }, { session }),
      UpdatePost.updateMany(
        { $or: [{ likes: userId }, { "comments.userId": userId }] },
        { $pull: { likes: userId, comments: { userId } } },
        { session },
      ),
      CallLog.deleteMany(
        { $or: [{ caller: userId }, { receiver: userId }] },
        { session },
      ),
      GroupFile.deleteMany({ uploader: userId }, { session }),
    ]);

    for (const conv of affectedConvs || []) {
      const latestMsg = await Message.findOne({
        conversationId: conv._id.toString(),
      })
        .sort({ _id: -1 })
        .select("text type sender createdAt")
        .session(session)
        .lean();

      const preview = !latestMsg
        ? ""
        : latestMsg.type === "image"
          ? "Sent an image"
          : latestMsg.type === "audio"
            ? "Sent a voice note"
            : latestMsg.type === "file"
              ? "Sent a document"
              : latestMsg.text || "";

      await Conversation.updateOne(
        { _id: conv._id },
        {
          $set: {
            lastMessage: preview,
            lastMessageSender: latestMsg ? latestMsg.sender : null,
            ...(latestMsg ? { lastMessageAt: latestMsg.createdAt } : {}),
          },
        },
        { session },
      );
    }

    await session.commitTransaction();
    await session.endSession();
    session = null;

    if (req.io) {
      req.io.in(userId).disconnectSockets(true);
      req.io.emit("admin_stats_update", { type: "USER_DELETED" });
    }

    // Best-effort Cloudinary purge after commit
    const purgeTasks = [];
    if (userProfileDoc?.profilePicture) {
      const pid = extractProfilePublicId(userProfileDoc.profilePicture);
      if (pid) purgeTasks.push(upload.cloudinary.uploader.destroy(pid));
    }
    for (const p of userPosts || []) {
      const resType = p.mediaType === "video" ? "video" : "image";
      const urls = new Set([
        ...(Array.isArray(p.mediaUrls) ? p.mediaUrls : []),
        ...(p.mediaUrl ? [p.mediaUrl] : []),
      ]);
      for (const u of urls) {
        if (typeof u !== "string") continue;
        const m = u.match(
          /\/(ascon_updates\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
        );
        if (m) {
          purgeTasks.push(
            upload.cloudinary.uploader.destroy(decodeURIComponent(m[1]), {
              resource_type: resType,
            }),
          );
        }
      }
    }
    for (const gf of userGroupFiles || []) {
      if (typeof gf.fileUrl !== "string") continue;
      const m = gf.fileUrl.match(/\/(ascon_group_docs\/[^?#]+)(?:[?#]|$)/);
      if (m) {
        purgeTasks.push(
          upload.cloudinary.uploader.destroy(decodeURIComponent(m[1]), {
            resource_type: "raw",
          }),
        );
      }
    }
    for (const msg of userMediaMessages || []) {
      if (typeof msg.fileUrl !== "string") continue;
      const isImage = msg.type === "image";
      const pattern = isImage
        ? /\/(ascon_chat_files\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/
        : /\/(ascon_chat_files\/[^?#]+)(?:[?#]|$)/;
      const m = msg.fileUrl.match(pattern);
      if (m) {
        purgeTasks.push(
          upload.cloudinary.uploader.destroy(decodeURIComponent(m[1]), {
            resource_type: isImage ? "image" : "raw",
          }),
        );
      }
    }
    if (purgeTasks.length > 0) {
      Promise.allSettled(purgeTasks).catch(() => {});
    }

    res.status(200).json({
      success: true,
      message: "Your account and all associated data have been permanently deleted.",
    });
  } catch (err) {
    if (session) {
      await session.abortTransaction().catch(() => {});
      await session.endSession();
    }
    logger.error(`Self Account Delete Error (${userId}): ${err.message}`);
    res.status(500).json({ message: "Failed to delete account." });
  }
});

module.exports = router;
