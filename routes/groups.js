// backend/routes/groups.js
const router = require("express").Router();
const mongoose = require("mongoose");
const Group = require("../models/Group");
const GroupFile = require("../models/GroupFile");
const UserProfile = require("../models/UserProfile");
const Conversation = require("../models/Conversation");
const AppError = require("../utils/AppError");
const verifyToken = require("./verifyToken");
const {
  sendPersonalNotification,
  sendToUsers,
} = require("../utils/notificationHandler");

const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("../config/cloudinary").cloudinary;

const ALLOWED_ICON_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const iconStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "ascon_groups",
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});
const uploadIcon = multer({
  storage: iconStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_ICON_MIMES.has((file.mimetype || "").toLowerCase())) {
      return cb(new AppError("Only JPG, PNG, and WebP images are allowed.", 400));
    }
    cb(null, true);
  },
});

const ALLOWED_GROUP_DOCS =
  /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip|jpg|jpeg|png|webp)$/i;
const BLOCKED_DOC_MIMES = new Set([
  "text/html",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
]);

const docStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req, file) => {
    const hasExt = (file.originalname || "").includes(".");
    const ext = hasExt
      ? file.originalname.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "")
      : "";
    const cleanName = (file.originalname || "document")
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9]/g, "_");

    return {
      folder: "ascon_group_docs",
      resource_type: "raw",
      // Cloudinary ignores `format` on raw resources, so the extension MUST live in public_id
      public_id: ext ? `${cleanName}_${Date.now()}.${ext}` : `${cleanName}_${Date.now()}`,
    };
  },
});

const cleanupGroupUpload = async (file, resourceType = "image") => {
  if (!file || !file.filename) return;
  try {
    await cloudinary.uploader.destroy(file.filename, {
      resource_type: resourceType,
    });
  } catch (err) {
    console.error("Failed to cleanup group upload:", err.message);
  }
};

const extractCloudinaryPublicId = (url, folder, isRaw = false) => {
  if (typeof url !== "string") return null;
  const pattern = isRaw
    ? new RegExp(`/(${folder}/[^?#]+)(?:[?#]|$)`)
    : new RegExp(`/(${folder}/[^.?#]+?)(?:\\.[a-zA-Z0-9]+)?(?:[?#]|$)`);
  const match = url.match(pattern);
  return match ? decodeURIComponent(match[1]) : null;
};
const uploadDoc = multer({
  storage: docStorage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (
      !ALLOWED_GROUP_DOCS.test(file.originalname || "") ||
      BLOCKED_DOC_MIMES.has((file.mimetype || "").toLowerCase())
    ) {
      return cb(new AppError("Unsupported document format.", 400));
    }
    cb(null, true);
  },
});

const isUserAdmin = (group, userId) => {
  if (!group || !group.admins) return false;
  return group.admins.some(
    (adminId) => adminId.toString() === userId.toString(),
  );
};

const isUserMember = (group, userId) => {
  if (!group || !group.members) return false;
  return group.members.some(
    (memberId) => memberId.toString() === userId.toString(),
  );
};

const isGlobalEditor = (user) => Boolean(user && user.isAdmin && user.canEdit);

const verifyGroupMember = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group ID." });
    }
    const group = await Group.findById(req.params.groupId);
    if (!group) return res.status(404).json({ message: "Group not found" });
    if (!isUserMember(group, req.user._id) && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Access denied. Group members only." });
    }
    req.group = group;
    next();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const verifyGroupAdmin = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group ID." });
    }
    const group = await Group.findById(req.params.groupId);
    if (!group) return res.status(404).json({ message: "Group not found" });
    if (!isUserAdmin(group, req.user._id) && !isGlobalEditor(req.user)) {
      return res
        .status(403)
        .json({ message: "Only Group Admins can perform this action." });
    }
    req.group = group;
    next();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ==========================================
// 1. GET GROUP INFO
// ==========================================
router.get("/:groupId/info", verifyToken, verifyGroupMember, async (req, res) => {
  try {
    const group = req.group.toObject();

    const memberProfiles = await UserProfile.find({
      userId: { $in: group.members },
    }).select("userId fullName profilePicture jobTitle alumniId");

    const enrichedMembers = memberProfiles.map((p) => ({
      _id: p.userId,
      fullName: p.fullName,
      profilePicture: p.profilePicture,
      jobTitle: p.jobTitle,
      alumniId: p.alumniId,
      isAdmin: isUserAdmin(group, p.userId),
    }));

    res.json({
      success: true,
      data: {
        ...group,
        members: enrichedMembers,
        admins: group.admins || [],
        isCurrentUserAdmin:
          isUserAdmin(group, req.user._id) || isGlobalEditor(req.user),
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 2. UPDATE GROUP ICON
// ==========================================
router.put(
  "/:groupId/icon",
  verifyToken,
  verifyGroupAdmin,
  uploadIcon.single("icon"),
  async (req, res) => {
    try {
      const group = req.group;

      if (req.file) {
        const previousIcon = group.icon;
        group.icon = req.file.path;
        await group.save();

        if (previousIcon && previousIcon !== req.file.path) {
          const oldPublicId = extractCloudinaryPublicId(
            previousIcon,
            "ascon_groups",
          );
          if (oldPublicId) {
            cloudinary.uploader.destroy(oldPublicId).catch(() => {});
          }
        }

        res.json({
          success: true,
          message: "Group icon updated!",
          icon: group.icon,
        });
      } else {
        res.status(400).json({ message: "No image uploaded." });
      }
    } catch (err) {
      await cleanupGroupUpload(req.file, "image");
      res.status(500).json({ message: err.message });
    }
  },
);

// ==========================================
// 3. DOCUMENT ROUTES
// ==========================================

// Upload Document
router.post(
  "/:groupId/documents",
  verifyToken,
  verifyGroupMember,
  uploadDoc.single("file"),
  async (req, res) => {
    try {
      if (!req.file)
        return res.status(400).json({ message: "No file uploaded" });

      const newFile = new GroupFile({
        groupId: req.params.groupId,
        uploader: req.user._id,
        fileName: req.file.originalname,
        fileUrl: req.file.path,
        fileType: req.file.mimetype,
        size: req.file.size,
      });

      await newFile.save();

      res.json({
        success: true,
        message: "File uploaded successfully",
        data: newFile,
      });
    } catch (err) {
      await cleanupGroupUpload(req.file, "raw");
      console.error("Upload Error:", err);
      res.status(500).json({ message: "Upload failed: " + err.message });
    }
  },
);

// Get Documents (Enriched with uploader name instead of exposing email)
router.get(
  "/:groupId/documents",
  verifyToken,
  verifyGroupMember,
  async (req, res) => {
    try {
      const files = await GroupFile.find({ groupId: req.params.groupId })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();

      const uploaderIds = [
        ...new Set(files.map((f) => f.uploader?.toString()).filter(Boolean)),
      ];
      const profiles = await UserProfile.find({ userId: { $in: uploaderIds } })
        .select("userId fullName")
        .lean();
      const profileMap = {};
      profiles.forEach((p) => (profileMap[p.userId.toString()] = p.fullName));

      const enriched = files.map((f) => {
        const uid = f.uploader?.toString();
        return {
          ...f,
          uploader: uid
            ? { _id: f.uploader, fullName: profileMap[uid] || "Member" }
            : null,
        };
      });

      res.json({ success: true, data: enriched });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// DELETE DOCUMENT (Scoped to groupId + fixed ObjectId string comparison)
router.delete(
  "/:groupId/documents/:docId",
  verifyToken,
  verifyGroupMember,
  async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.docId)) {
        return res.status(400).json({ message: "Invalid document ID." });
      }
      const file = await GroupFile.findOne({
        _id: req.params.docId,
        groupId: req.params.groupId,
      });
      if (!file) return res.status(404).json({ message: "File not found" });

      const group = req.group;
      const isUploader =
        file.uploader &&
        file.uploader.toString() === req.user._id.toString();
      const isAdmin =
        isUserAdmin(group, req.user._id) || isGlobalEditor(req.user);

      if (!isUploader && !isAdmin) {
        return res
          .status(403)
          .json({ message: "Unauthorized to delete this file." });
      }

      await GroupFile.findByIdAndDelete(file._id);

      const rawPublicId = extractCloudinaryPublicId(
        file.fileUrl,
        "ascon_group_docs",
        true,
      );
      if (rawPublicId) {
        cloudinary.uploader
          .destroy(rawPublicId, { resource_type: "raw" })
          .catch(() => {});
      }

      res.json({ success: true, message: "File deleted successfully" });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// ==========================================
// 4. EXISTING GROUP LOGIC
// ==========================================

// Get My Groups
router.get("/my-groups", verifyToken, async (req, res) => {
  try {
    const groups = await Group.find({ members: req.user._id })
      .select("name type icon members")
      .lean();
    const formattedGroups = groups.map((g) => ({
      _id: g._id,
      name: g.name,
      type: g.type,
      icon: g.icon,
      memberCount: g.members.length,
    }));
    res.json({ success: true, data: formattedGroups });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Toggle Admin (Blocks non-member takeover & non-member promotion)
router.put("/:groupId/toggle-admin", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group ID." });
    }
    const { targetUserId } = req.body || {};
    if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
      return res.status(400).json({ message: "Valid targetUserId is required." });
    }

    const group = await Group.findById(req.params.groupId);
    if (!group) return res.status(404).json({ message: "Group not found" });

    const amIMember = isUserMember(group, req.user._id);
    if (!amIMember && !isGlobalEditor(req.user)) {
      return res
        .status(403)
        .json({ message: "Only group members can manage this group." });
    }

    if (!isUserMember(group, targetUserId)) {
      return res
        .status(400)
        .json({ message: "Target user is not a member of this group." });
    }

    const amIAdmin =
      isUserAdmin(group, req.user._id) || isGlobalEditor(req.user);
    const hasNoAdmins = !group.admins || group.admins.length === 0;

    // Allow claiming admin ONLY if the group has no admins AND the caller is claiming for themselves
    const isValidSelfClaim =
      hasNoAdmins &&
      amIMember &&
      targetUserId.toString() === req.user._id.toString();

    if (!amIAdmin && !isValidSelfClaim) {
      return res
        .status(403)
        .json({ message: "Only Group Admins can do this." });
    }

    if (!group.admins) group.admins = [];
    const strAdmins = group.admins.map((id) => id.toString());
    const index = strAdmins.indexOf(targetUserId.toString());
    let isAdminNow = false;

    if (index === -1) {
      if (isValidSelfClaim) {
        // Atomic guard against two members claiming simultaneously (handles legacy missing admins field)
        const claimed = await Group.findOneAndUpdate(
          {
            _id: group._id,
            $or: [{ admins: { $exists: false } }, { admins: { $size: 0 } }],
          },
          { $addToSet: { admins: targetUserId } },
          { new: true },
        );
        if (!claimed) {
          return res
            .status(409)
            .json({ message: "This group already has an admin." });
        }
        isAdminNow = true;
      } else {
        group.admins.push(targetUserId);
        isAdminNow = true;
        await group.save();
      }
    } else {
      if (group.admins.length <= 1 && !isGlobalEditor(req.user)) {
        return res
          .status(400)
          .json({ message: "Cannot dismiss the last remaining group admin." });
      }
      const actualIndex = group.admins.findIndex(
        (id) => id.toString() === targetUserId.toString(),
      );
      if (actualIndex !== -1) group.admins.splice(actualIndex, 1);
      await group.save();
    }

    // ✅ NOTIFY USER
    try {
      const msg = isAdminNow
        ? `You are now an Admin of ${group.name}`
        : `You have been removed as Admin of ${group.name}`;

      await sendPersonalNotification(targetUserId, "Group Update", msg, {
        route: "group_info",
        id: group._id.toString(),
      });
    } catch (e) {
      console.error("Admin toggle notification failed", e);
    }

    res.json({ success: true, message: "Admin role updated successfully." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Remove Member
router.put(
  "/:groupId/remove-member",
  verifyToken,
  verifyGroupAdmin,
  async (req, res) => {
    try {
      const { targetUserId } = req.body || {};
      if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
        return res.status(400).json({ message: "Valid targetUserId is required." });
      }
      const group = req.group;
      const targetStr = targetUserId.toString();

      if (!isUserMember(group, targetStr)) {
        return res
          .status(404)
          .json({ message: "User is not a member of this group." });
      }

      if (
        isUserAdmin(group, targetStr) &&
        (group.admins || []).length <= 1 &&
        !isGlobalEditor(req.user)
      ) {
        return res.status(400).json({
          message: "Cannot remove the last remaining group admin.",
        });
      }

      group.members = group.members.filter((id) => id.toString() !== targetStr);
      if (group.admins) {
        group.admins = group.admins.filter((id) => id.toString() !== targetStr);
      }
      await group.save();

      const groupConv = await Conversation.findOneAndUpdate(
        { groupId: req.params.groupId },
        {
          $pull: { participants: targetUserId },
          $unset: { [`lastReadBy.${targetStr}`]: "" },
        },
        { returnDocument: "after" },
      )
        .select("_id")
        .lean();

      if (req.io) {
        req.io.to(targetStr).emit("removed_from_group", {
          groupId: req.params.groupId,
          groupName: group.name,
        });
        // Immediately evict removed user's sockets from both group and conversation rooms
        req.io.in(targetStr).socketsLeave(req.params.groupId.toString());
        if (groupConv?._id) {
          req.io.in(targetStr).socketsLeave(groupConv._id.toString());
        }
      }

      sendPersonalNotification(
        targetStr,
        "Group Alert",
        `You have been removed from the group: ${group.name}`,
      ).catch((e) => console.error("Remove member notification failed", e));

      res.json({ success: true, message: "User removed from group." });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// Get Notices (Enriched with poster name instead of email)
router.get(
  "/:groupId/notices",
  verifyToken,
  verifyGroupMember,
  async (req, res) => {
    try {
      const group = await Group.findById(req.params.groupId)
        .select("notices")
        .lean();
      if (!group) return res.status(404).json({ message: "Group not found" });

      const notices = [...(group.notices || [])].sort(
        (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
      );
      const posterIds = [
        ...new Set(notices.map((n) => n.postedBy?.toString()).filter(Boolean)),
      ];
      const profiles = await UserProfile.find({ userId: { $in: posterIds } })
        .select("userId fullName")
        .lean();
      const profileMap = {};
      profiles.forEach((p) => (profileMap[p.userId.toString()] = p.fullName));

      const enriched = notices.map((n) => {
        const uid = n.postedBy?.toString();
        return {
          ...n,
          postedBy: uid
            ? { _id: n.postedBy, fullName: profileMap[uid] || "Admin" }
            : null,
        };
      });

      res.json({ success: true, data: enriched });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// Post Notice
router.post(
  "/:groupId/notices",
  verifyToken,
  verifyGroupAdmin,
  async (req, res) => {
    try {
      const title =
        typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const content =
        typeof req.body?.content === "string" ? req.body.content.trim() : "";

      if (!title || !content) {
        return res
          .status(400)
          .json({ message: "Title and content are required." });
      }
      if (title.length > 200 || content.length > 3000) {
        return res.status(400).json({ message: "Notice text is too long." });
      }

      const group = req.group;
      group.notices.push({
        title,
        content,
        postedBy: req.user._id,
        createdAt: new Date(),
      });
      await group.save();

    // ✅ NOTIFY GROUP MEMBERS (BROADCAST simulation via socket loop or similar)
    // Since `sendBroadcastNotification` sends to ALL users, we need to iterate here
    // or improve `notificationHandler` to accept a list of IDs.
    // For now, we will use `sendPersonalNotification` in a loop for the members.
    const membersToNotify = group.members.filter(
      (id) => id.toString() !== req.user._id.toString(),
    );

    sendToUsers(
      membersToNotify,
      `Notice: ${group.name}`,
      title,
      { route: "group_info", id: group._id.toString() },
    ).catch((e) => console.error("Notice notification failed", e));

    res.json({ success: true, message: "Notice posted successfully!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Delete Notice
router.delete(
  "/:groupId/notices/:noticeId",
  verifyToken,
  verifyGroupMember,
  async (req, res) => {
    try {
      const group = req.group;
      const notice = group.notices.id(req.params.noticeId);
      if (!notice) return res.status(404).json({ message: "Notice not found" });

      const isPoster =
        notice.postedBy &&
        notice.postedBy.toString() === req.user._id.toString();
      const isAdmin =
        isUserAdmin(group, req.user._id) || isGlobalEditor(req.user);

      if (!isPoster && !isAdmin) {
        return res
          .status(403)
          .json({ message: "Unauthorized to delete this notice." });
      }

      group.notices.pull(req.params.noticeId);
      await group.save();
      res.json({ success: true, message: "Notice deleted." });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// Edit Notice
router.put(
  "/:groupId/notices/:noticeId",
  verifyToken,
  verifyGroupMember,
  async (req, res) => {
    try {
      const title =
        typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const content =
        typeof req.body?.content === "string" ? req.body.content.trim() : "";

      const group = req.group;
      const notice = group.notices.id(req.params.noticeId);
      if (!notice) return res.status(404).json({ message: "Notice not found" });

      const isPoster =
        notice.postedBy &&
        notice.postedBy.toString() === req.user._id.toString();
      const isAdmin =
        isUserAdmin(group, req.user._id) || isGlobalEditor(req.user);

      if (!isPoster && !isAdmin) {
        return res
          .status(403)
          .json({ message: "Unauthorized to edit this notice." });
      }

      if (!title && !content) {
        return res
          .status(400)
          .json({ message: "Provide a title or content to update." });
      }

      if (title) notice.title = title.slice(0, 200);
      if (content) notice.content = content.slice(0, 3000);
      await group.save();
      res.json({ success: true, message: "Notice updated." });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

// Delete Icon
router.delete(
  "/:groupId/icon",
  verifyToken,
  verifyGroupAdmin,
  async (req, res) => {
    try {
      const group = req.group;
      const previousIcon = group.icon;
      group.icon = "";
      await group.save();

      if (previousIcon) {
        const oldPublicId = extractCloudinaryPublicId(
          previousIcon,
          "ascon_groups",
        );
        if (oldPublicId) {
          cloudinary.uploader.destroy(oldPublicId).catch(() => {});
        }
      }

      res.json({ success: true, message: "Group icon removed." });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

module.exports = router;
