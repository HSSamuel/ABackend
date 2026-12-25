const router = require("express").Router();
const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const UserSettings = require("../models/UserSettings");

// Related Models for Cascade Delete
const Message = require("../models/Message");
const Notification = require("../models/Notification");
const Group = require("../models/Group");
const GroupFile = require("../models/GroupFile");
const Conversation = require("../models/Conversation");
const CallLog = require("../models/CallLog");

const Event = require("../models/Event");
const Programme = require("../models/Programme");
const UpdatePost = require("../models/UpdatePost");
const Joi = require("joi");
const AppError = require("../utils/AppError");
const { sanitizeBody } = require("../utils/sanitize");
const verifyToken = require("./verifyToken");
const {
  verifyAdmin: checkAdmin,
  verifyEditor: checkEditor,
} = require("./verifyAdmin");

const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("../config/cloudinary").cloudinary;

const ALLOWED_ADMIN_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

// Configure Storage for Admin Content (Events/Programmes)
const adminStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "ascon_content",
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});

const adminUpload = multer({
  storage: adminStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_ADMIN_MIMES.has((file.mimetype || "").toLowerCase())) {
      return cb(new AppError("Only JPG, PNG, and WebP images are allowed.", 400));
    }
    cb(null, true);
  },
});

const cleanupUploadedFiles = async (files) => {
  if (!Array.isArray(files) || files.length === 0) return;
  await Promise.allSettled(
    files
      .filter((f) => f && f.filename)
      .map((f) => cloudinary.uploader.destroy(f.filename)),
  );
};

const {
  sendBroadcastNotification,
  sendPersonalNotification,
} = require("../utils/notificationHandler");
const { generateAlumniId } = require("../utils/idGenerator");

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isSuperAdminEmail = (email) => {
  if (!email || typeof email !== "string") return false;
  const configured = (process.env.SUPER_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(email.trim().toLowerCase());
};

const getActorEmail = async (req) => {
  if (req.user?.email) return req.user.email;
  const actor = await UserAuth.findById(req.user?._id).select("email").lean();
  return actor?.email || "";
};

const upsertClassGroup = async (userId, year) => {
  const classGroupName = `Class of ${year}`;
  try {
    return await Group.findOneAndUpdate(
      { name: classGroupName, type: "Class" },
      {
        $addToSet: { members: userId },
        $setOnInsert: { description: `Official group for the ${classGroupName}` },
      },
      { upsert: true, new: true },
    );
  } catch (err) {
    if (err.code === 11000) {
      return Group.findOneAndUpdate(
        { name: classGroupName, type: "Class" },
        { $addToSet: { members: userId } },
        { new: true },
      );
    }
    throw err;
  }
};

// ==========================================
// 🛡️ MIDDLEWARE (Live DB-backed via verifyToken)
// ==========================================
const verifyAdmin = [verifyToken, checkAdmin];
const verifyEditor = [verifyToken, checkEditor];

// ==========================================
// 🛡️ VALIDATION SCHEMAS
// ==========================================
const cleanupContentImageUrls = async (doc) => {
  if (!doc) return;
  const urls = new Set([
    ...(Array.isArray(doc.images) ? doc.images : []),
    ...(doc.image ? [doc.image] : []),
  ]);
  const publicIds = [];
  for (const url of urls) {
    if (typeof url !== "string") continue;
    const match = url.match(
      /\/((?:ascon_events|ascon_content)\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
    );
    if (match) publicIds.push(decodeURIComponent(match[1]));
  }
  if (publicIds.length > 0) {
    await Promise.allSettled(
      publicIds.map((pid) => cloudinary.uploader.destroy(pid)),
    );
  }
};

const eventSchema = Joi.object({
  title: Joi.string().trim().min(3).max(200).required(),
  description: Joi.string().trim().max(5000).optional().allow(""),
  date: Joi.date().optional().allow("", null),
  time: Joi.string().trim().max(100).optional().allow(""),
  location: Joi.string().trim().max(250).optional().allow(""),
  type: Joi.string()
    .valid(
      "News",
      "Event",
      "Reunion",
      "Webinar",
      "Seminar",
      "Conference",
      "Workshop",
      "Symposium",
      "AGM",
      "Induction",
    )
    .default("News"),
  image: Joi.string()
    .trim()
    .uri({ scheme: ["http", "https"] })
    .max(1000)
    .optional()
    .allow(""),
});

const programmeSchema = Joi.object({
  title: Joi.string().trim().min(3).max(200).required(),
  description: Joi.string().trim().max(5000).optional().allow(""),
  location: Joi.string().trim().max(250).optional().allow(""),
  duration: Joi.string().trim().max(120).optional().allow(""),
  fee: Joi.string().trim().max(120).optional().allow(""),
  image: Joi.string()
    .trim()
    .uri({ scheme: ["http", "https"] })
    .max(1000)
    .optional()
    .allow(""),
});

// ==========================================
// 📊 DASHBOARD STATS
// ==========================================
router.get("/stats", verifyAdmin, async (req, res) => {
  try {
    const [userCount, eventCount, progCount, updatesCount] = await Promise.all([
      UserAuth.countDocuments(),
      Event.countDocuments(),
      Programme.countDocuments(),
      UpdatePost.countDocuments(),
    ]);

    res.json({
      users: userCount,
      events: eventCount,
      programmes: progCount,
      totalRegistrations: 0,
      updates: updatesCount,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 1. USER MANAGEMENT (Aggregated)
// ==========================================
router.get("/users", verifyAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const skip = (page - 1) * limit;

    const projectAndFormatStages = [
      {
        $project: {
          password: 0,
          refreshTokens: 0,
          fcmTokens: 0,
          resetPasswordToken: 0,
          resetPasswordExpires: 0,
          "profile._id": 0,
          "settings._id": 0,
        },
      },
      {
        $addFields: {
          fullName: "$profile.fullName",
          alumniId: "$profile.alumniId",
          programmeTitle: "$profile.programmeTitle",
          yearOfAttendance: "$profile.yearOfAttendance",
          profilePicture: "$profile.profilePicture",
        },
      },
    ];

    let users = [];
    let total = 0;

    if (!search) {
      // Fast path: sort & paginate UserAuth BEFORE joining profiles/settings
      [users, total] = await Promise.all([
        UserAuth.aggregate([
          { $sort: { isAdmin: -1, createdAt: -1 } },
          { $skip: skip },
          { $limit: limit },
          {
            $lookup: {
              from: "userprofiles",
              localField: "_id",
              foreignField: "userId",
              as: "profile",
            },
          },
          { $unwind: { path: "$profile", preserveNullAndEmptyArrays: true } },
          {
            $lookup: {
              from: "usersettings",
              localField: "_id",
              foreignField: "userId",
              as: "settings",
            },
          },
          { $unwind: { path: "$settings", preserveNullAndEmptyArrays: true } },
          ...projectAndFormatStages,
        ]),
        UserAuth.countDocuments(),
      ]);
    } else {
      const safeSearch = escapeRegex(search);
      const matchQuery = {
        $or: [
          { "profile.fullName": { $regex: safeSearch, $options: "i" } },
          { email: { $regex: safeSearch, $options: "i" } },
          { "profile.alumniId": { $regex: safeSearch, $options: "i" } },
          { "profile.programmeTitle": { $regex: safeSearch, $options: "i" } },
        ],
      };

      const [facetResult] = await UserAuth.aggregate([
        {
          $lookup: {
            from: "userprofiles",
            localField: "_id",
            foreignField: "userId",
            as: "profile",
          },
        },
        { $unwind: { path: "$profile", preserveNullAndEmptyArrays: true } },
        { $match: matchQuery },
        {
          $facet: {
            users: [
              { $sort: { isAdmin: -1, createdAt: -1 } },
              { $skip: skip },
              { $limit: limit },
              {
                $lookup: {
                  from: "usersettings",
                  localField: "_id",
                  foreignField: "userId",
                  as: "settings",
                },
              },
              {
                $unwind: {
                  path: "$settings",
                  preserveNullAndEmptyArrays: true,
                },
              },
              ...projectAndFormatStages,
            ],
            totalCount: [{ $count: "total" }],
          },
        },
      ]);

      users = facetResult?.users || [];
      total = facetResult?.totalCount?.[0]?.total || 0;
    }

    res.json({ users, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.delete("/users/:id", verifyEditor, async (req, res) => {
  const userId = req.params.id;
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ message: "Invalid user ID." });
  }
  if (userId === req.user._id.toString()) {
    return res
      .status(400)
      .json({ message: "You cannot delete your own admin account." });
  }

  let session;
  try {
    const [targetAuth, actorEmail] = await Promise.all([
      UserAuth.findById(userId).select("email isAdmin canEdit").lean(),
      getActorEmail(req),
    ]);
    if (!targetAuth) {
      return res.status(404).json({ message: "User not found." });
    }
    if (isSuperAdminEmail(targetAuth.email)) {
      return res
        .status(403)
        .json({ message: "Super-admin accounts cannot be deleted." });
    }
    if (targetAuth.isAdmin && !isSuperAdminEmail(actorEmail)) {
      return res
        .status(403)
        .json({ message: "Only a super-admin can delete another admin account." });
    }

    // Snapshot media URLs & affected conversations BEFORE transaction deletes them
    const [
      userProfileDoc,
      userPosts,
      userGroupFiles,
      userMediaMessages,
      affectedConvs,
    ] = await Promise.all([
      UserProfile.findOne({ userId }).select("profilePicture").lean(),
      UpdatePost.find({ authorId: userId }).select("mediaUrl mediaUrls").lean(),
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
      UserSettings.findOneAndDelete({ userId }, { session }),
      Notification.deleteMany({ recipientId: userId }, { session }),
      Notification.updateMany(
        { $or: [{ readBy: userId }, { deletedBy: userId }] },
        { $pull: { readBy: userId, deletedBy: userId } },
        { session },
      ),
      Message.deleteMany({ sender: userId }, { session }),
      Message.updateMany(
        { "reactions.userId": userId.toString() },
        { $pull: { reactions: { userId: userId.toString() } } },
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
          $pull: { participants: userId },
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

    // Refresh lastMessage previews for conversations affected by purged messages
    for (const conv of affectedConvs || []) {
      const latestMsg = await Message.findOne({
        conversationId: conv._id.toString(),
      })
        .sort({ createdAt: -1 })
        .select("text type sender createdAt")
        .session(session)
        .lean();

      const preview = !latestMsg
        ? ""
        : latestMsg.type === "image"
          ? "📷 Image"
          : latestMsg.type === "audio"
            ? "🎤 Voice Note"
            : latestMsg.type === "file"
              ? "📎 Document"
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
    session.endSession();
    session = null;

    if (req.io) {
      req.io.in(userId.toString()).disconnectSockets(true);
    }

    // Best-effort Cloudinary cleanup after transaction commits
    const purgeTasks = [];
    const imageUrlsToPurge = new Set();
    if (userProfileDoc?.profilePicture) {
      imageUrlsToPurge.add(userProfileDoc.profilePicture);
    }
    for (const p of userPosts || []) {
      if (p.mediaUrl) imageUrlsToPurge.add(p.mediaUrl);
      if (Array.isArray(p.mediaUrls)) {
        p.mediaUrls.forEach((u) => imageUrlsToPurge.add(u));
      }
    }
    for (const url of imageUrlsToPurge) {
      if (typeof url !== "string") continue;
      const m = url.match(
        /\/((?:ascon_alumni_profiles|ascon_updates)\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
      );
      if (m) {
        purgeTasks.push(cloudinary.uploader.destroy(decodeURIComponent(m[1])));
      }
    }
    for (const gf of userGroupFiles || []) {
      if (typeof gf.fileUrl !== "string") continue;
      const m = gf.fileUrl.match(/\/(ascon_group_docs\/[^?#]+)(?:[?#]|$)/);
      if (m) {
        purgeTasks.push(
          cloudinary.uploader.destroy(decodeURIComponent(m[1]), {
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
          cloudinary.uploader.destroy(decodeURIComponent(m[1]), {
            resource_type: isImage ? "image" : "raw",
          }),
        );
      }
    }
    if (purgeTasks.length > 0) {
      Promise.allSettled(purgeTasks).catch(() => {});
    }

    res.json({
      message: "User and all associated records permanently deleted.",
    });
  } catch (err) {
    if (session) {
      try {
        await session.abortTransaction();
      } catch (_) {}
      session.endSession();
    }
    console.error("Admin User Delete Error:", err);
    res.status(500).json({ message: "Failed to delete user." });
  }
});

router.put("/users/:id/toggle-edit", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    if (req.params.id === req.user._id.toString()) {
      return res
        .status(400)
        .json({ message: "You cannot modify your own edit permissions." });
    }

    const [userAuth, actorEmail] = await Promise.all([
      UserAuth.findById(req.params.id),
      getActorEmail(req),
    ]);
    if (!userAuth) return res.status(404).json({ message: "User not found." });

    if (isSuperAdminEmail(userAuth.email)) {
      return res
        .status(403)
        .json({ message: "Super-admin permissions cannot be modified." });
    }
    if (userAuth.canEdit && !isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({
        message: "Only a super-admin can revoke another editor's permissions.",
      });
    }

    if (!userAuth.isAdmin && !userAuth.canEdit) {
      return res
        .status(400)
        .json({ message: "Grant Admin access before enabling edit permissions." });
    }

    userAuth.canEdit = !userAuth.canEdit;
    await userAuth.save();
    res.json({
      message: `Edit permission ${userAuth.canEdit ? "GRANTED" : "REVOKED"}`,
    });
  } catch (err) {
    console.error("Toggle Edit Error:", err);
    res.status(500).json({ message: "Failed to update edit permission." });
  }
});

router.put("/users/:id/toggle-admin", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    if (req.params.id === req.user._id.toString()) {
      return res
        .status(400)
        .json({ message: "You cannot revoke your own admin access." });
    }

    const [userAuth, actorEmail] = await Promise.all([
      UserAuth.findById(req.params.id),
      getActorEmail(req),
    ]);
    if (!userAuth) return res.status(404).json({ message: "User not found." });

    if (isSuperAdminEmail(userAuth.email)) {
      return res
        .status(403)
        .json({ message: "Super-admin access cannot be revoked." });
    }
    if (userAuth.isAdmin && !isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({
        message: "Only a super-admin can revoke another admin's access.",
      });
    }

    userAuth.isAdmin = !userAuth.isAdmin;
    if (!userAuth.isAdmin) userAuth.canEdit = false;
    await userAuth.save();
    res.json({
      message: `Admin Access ${userAuth.isAdmin ? "GRANTED" : "REVOKED"}`,
    });
  } catch (err) {
    console.error("Toggle Admin Error:", err);
    res.status(500).json({ message: "Failed to update admin access." });
  }
});

router.put("/users/:id/verify", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    const userAuth = await UserAuth.findById(req.params.id);
    const userProfile = await UserProfile.findOne({ userId: req.params.id });

    if (!userAuth || !userProfile)
      return res.status(404).json({ message: "User not found" });
    if (userAuth.isVerified)
      return res.status(400).json({ message: "User is already verified." });

    if (!userProfile.alumniId) {
      const targetYear = userProfile.yearOfAttendance
        ? Number(userProfile.yearOfAttendance)
        : new Date().getFullYear();
      userProfile.alumniId = await generateAlumniId(targetYear);
      if (!userProfile.yearOfAttendance) {
        userProfile.yearOfAttendance = targetYear;
      }
    }

    userAuth.isVerified = true;
    await Promise.all([userAuth.save(), userProfile.save()]);

    if (userProfile.yearOfAttendance) {
      upsertClassGroup(userAuth._id, userProfile.yearOfAttendance)
        .then((grp) => {
          if (grp) {
            return Conversation.updateOne(
              { groupId: grp._id },
              { $addToSet: { participants: userAuth._id } },
            );
          }
        })
        .catch((e) => console.error("Verify Group Sync Error:", e));
    }

    sendPersonalNotification(
      userAuth._id,
      "Account Verified! 🎉",
      "Your ASCON Alumni account has been approved. Welcome to the ASCON Connect community!",
    ).catch((e) => console.error("Verify notification failed:", e));

    res.json({ message: "User Verified & Notified!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 2. EVENT MANAGEMENT
// ==========================================

router.post(
  "/events",
  verifyEditor,
  adminUpload.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      const { title, description, date, time, type, location, image } = value;

      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (image) {
        imageUrls = [image];
      }

      const cleanDesc = (description || "").trim();
      if (!cleanDesc && imageUrls.length === 0) {
        await cleanupUploadedFiles(req.files);
        return res.status(400).json({
          message: "Please add a description or attach at least one image.",
        });
      }

      const mainImage = imageUrls.length > 0 ? imageUrls[0] : "";

      const newEvent = new Event({
        title,
        description: cleanDesc,
        date: date ? new Date(date) : new Date(),
        time: time || "",
        type: type || "News",
        image: mainImage,
        images: imageUrls,
        location: location || "",
      });
      await newEvent.save();

      const notifBody = cleanDesc
        ? cleanDesc.length > 60
          ? `${cleanDesc.substring(0, 60)}...`
          : cleanDesc
        : "Tap to view details.";

      sendBroadcastNotification(
        title,
        notifBody,
        { route: "event_detail", id: newEvent._id.toString(), type: "event" },
        mainImage,
      ).catch((e) => console.error("Event broadcast failed:", e));

      res.status(201).json({ message: "Event created!", event: newEvent });
    } catch (err) {
      await cleanupUploadedFiles(req.files);
      console.error("Event Create Error:", err);
      res.status(500).json({ message: err.message });
    }
  },
);

router.put(
  "/events/:id",
  verifyEditor,
  adminUpload.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: "Invalid event ID." });
    }

    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      const updateData = {
        title: value.title,
        description: value.description,
        ...(value.date ? { date: new Date(value.date) } : {}),
        ...(value.time !== undefined ? { time: value.time } : {}),
        ...(value.location !== undefined ? { location: value.location } : {}),
        type: value.type,
      };

      const isReplacingImages =
        (req.files && req.files.length > 0) || Boolean(value.image);
      let previousDoc = null;
      if (isReplacingImages) {
        previousDoc = await Event.findById(req.params.id)
          .select("image images")
          .lean();
      }

      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      } else if (value.image) {
        updateData.image = value.image;
        updateData.images = [value.image];
      }

      const updatedEvent = await Event.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true, runValidators: true },
      );
      if (!updatedEvent) {
        await cleanupUploadedFiles(req.files);
        return res.status(404).json({ message: "Event not found." });
      }
      if (previousDoc) {
        const nextUrls = new Set(updateData.images || []);
        const staleDoc = {
          image: nextUrls.has(previousDoc.image) ? "" : previousDoc.image,
          images: (previousDoc.images || []).filter((u) => !nextUrls.has(u)),
        };
        cleanupContentImageUrls(staleDoc).catch(() => {});
      }
      res.json({ message: "Event updated!", event: updatedEvent });
    } catch (err) {
      await cleanupUploadedFiles(req.files);
      res.status(500).json({ message: err.message });
    }
  },
);

router.delete("/events/:id", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid event ID." });
    }
    const deleted = await Event.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Event not found." });
    }
    cleanupContentImageUrls(deleted).catch(() => {});
    res.json({ message: "Event deleted." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 3. PROGRAMME MANAGEMENT
// ==========================================

router.get("/programmes", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    let query = search
      ? { $or: [{ title: { $regex: escapeRegex(search), $options: "i" } }] }
      : {};

    const skip = (page - 1) * limit;
    const programmes = await Programme.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);
    const total = await Programme.countDocuments(query);

    res.json({ programmes, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get("/programmes/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid programme ID." });
    }
    const programme = await Programme.findById(req.params.id);
    if (!programme)
      return res.status(404).json({ message: "Programme not found" });
    res.json({ data: programme });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post(
  "/programmes",
  verifyEditor,
  adminUpload.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    const { error, value } = programmeSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      const { title, description, location, duration, fee, image } = value;

      const exists = await Programme.findOne({ title });
      if (exists) {
        await cleanupUploadedFiles(req.files);
        return res.status(400).json({ message: "Programme already exists." });
      }

      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (image) {
        imageUrls = [image];
      }

      const cleanDesc = (description || "").trim();
      if (!cleanDesc && imageUrls.length === 0) {
        await cleanupUploadedFiles(req.files);
        return res.status(400).json({
          message: "Please add a description or attach at least one flyer/image.",
        });
      }

      const mainImage = imageUrls.length > 0 ? imageUrls[0] : "";

      const newProg = new Programme({
        title,
        description: cleanDesc,
        location: location || "",
        duration: duration || "",
        fee: fee || "",
        image: mainImage,
        images: imageUrls,
      });
      await newProg.save();

      const notifBody = cleanDesc
        ? cleanDesc.length > 60
          ? `${cleanDesc.substring(0, 60)}...`
          : cleanDesc
        : "Tap to view programme details.";

      sendBroadcastNotification(
        title,
        notifBody,
        {
          route: "programme_detail",
          id: newProg._id.toString(),
          type: "programme",
        },
        mainImage,
      ).catch((e) => console.error("Programme broadcast failed:", e));

      res.status(201).json({ message: "Programme added!", programme: newProg });
    } catch (err) {
      await cleanupUploadedFiles(req.files);
      res.status(500).json({ message: err.message });
    }
  },
);

router.put(
  "/programmes/:id",
  verifyEditor,
  adminUpload.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: "Invalid programme ID." });
    }

    const { error, value } = programmeSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      const updateData = {
        title: value.title,
        description: value.description,
        location: value.location,
        duration: value.duration,
        ...(value.fee !== undefined ? { fee: value.fee } : {}),
      };

      const isReplacingImages =
        (req.files && req.files.length > 0) || Boolean(value.image);
      let previousDoc = null;
      if (isReplacingImages) {
        previousDoc = await Programme.findById(req.params.id)
          .select("image images")
          .lean();
      }

      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      } else if (value.image) {
        updateData.image = value.image;
        updateData.images = [value.image];
      }

      const updatedProg = await Programme.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true, runValidators: true },
      );
      if (!updatedProg) {
        await cleanupUploadedFiles(req.files);
        return res.status(404).json({ message: "Programme not found." });
      }
      if (previousDoc) {
        const nextUrls = new Set(updateData.images || []);
        const staleDoc = {
          image: nextUrls.has(previousDoc.image) ? "" : previousDoc.image,
          images: (previousDoc.images || []).filter((u) => !nextUrls.has(u)),
        };
        cleanupContentImageUrls(staleDoc).catch(() => {});
      }
      res.json({ message: "Programme updated!", programme: updatedProg });
    } catch (err) {
      await cleanupUploadedFiles(req.files);
      res.status(500).json({ message: err.message });
    }
  },
);

router.delete("/programmes/:id", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid programme ID." });
    }
    const deleted = await Programme.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Programme not found." });
    }
    cleanupContentImageUrls(deleted).catch(() => {});
    res.json({ message: "Programme deleted." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/fix-id", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    const { year } = req.body || {};
    const profile = await UserProfile.findOne({ userId: req.params.id });
    if (!profile)
      return res.status(404).json({ message: "User Profile not found" });

    const hasYear = year !== undefined && year !== null && year !== "";
    const parsedYear = hasYear ? Number(year) : new Date().getFullYear();
    const maxYear = new Date().getFullYear() + 1;
    if (
      !Number.isInteger(parsedYear) ||
      parsedYear < 1973 ||
      parsedYear > maxYear
    ) {
      return res.status(400).json({
        message: `Year must be a whole number between 1973 and ${maxYear}.`,
      });
    }

    const oldYear = profile.yearOfAttendance;
    profile.alumniId = await generateAlumniId(parsedYear);
    profile.yearOfAttendance = parsedYear;
    await profile.save();

    if (Number(oldYear) !== parsedYear) {
      if (oldYear) {
        const oldGroup = await Group.findOneAndUpdate(
          { name: `Class of ${oldYear}`, type: "Class" },
          { $pull: { members: req.params.id, admins: req.params.id } },
        );
        if (oldGroup) {
          const oldConv = await Conversation.findOneAndUpdate(
            { groupId: oldGroup._id },
            {
              $pull: { participants: req.params.id },
              $unset: { [`lastReadBy.${req.params.id}`]: "" },
            },
          )
            .select("_id")
            .lean();
          if (req.io) {
            req.io.in(req.params.id).socketsLeave(oldGroup._id.toString());
            if (oldConv?._id) {
              req.io.in(req.params.id).socketsLeave(oldConv._id.toString());
            }
          }
        }
      }
      const newGroup = await upsertClassGroup(req.params.id, parsedYear);
      if (newGroup) {
        await Conversation.updateOne(
          { groupId: newGroup._id },
          {
            $addToSet: { participants: req.params.id },
            $set: { [`lastReadBy.${req.params.id}`]: new Date() },
          },
        );
        if (req.io) {
          req.io.in(req.params.id).socketsJoin(newGroup._id.toString());
        }
      }
    }

    res.json({ message: "ID Fixed Successfully!", alumniId: profile.alumniId });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
