const router = require("express").Router();
const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const UserSettings = require("../models/UserSettings");

// Related Models for Cascade Delete
const Message = require("../models/Message");
const Notification = require("../models/Notification");

const Event = require("../models/Event");
const Programme = require("../models/Programme");
const UpdatePost = require("../models/UpdatePost");
const Joi = require("joi");
const verifyToken = require("./verifyToken");
const {
  verifyAdmin: checkAdmin,
  verifyEditor: checkEditor,
} = require("./verifyAdmin");

const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("../config/cloudinary").cloudinary;

// Configure Storage for Admin Content (Events/Programmes)
const adminStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "ascon_content", // Clean separate folder
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});
const adminUpload = multer({ storage: adminStorage });

const {
  sendBroadcastNotification,
  sendPersonalNotification,
} = require("../utils/notificationHandler");
const { generateAlumniId } = require("../utils/idGenerator");

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ==========================================
// 🛡️ MIDDLEWARE (Live DB-backed via verifyToken)
// ==========================================
const verifyAdmin = [verifyToken, checkAdmin];
const verifyEditor = [verifyToken, checkEditor];

// ==========================================
// 🛡️ VALIDATION SCHEMAS
// ==========================================
const eventSchema = Joi.object({
  title: Joi.string().min(5).required(),
  description: Joi.string().min(10).required(),
  date: Joi.date().optional(),
  time: Joi.string().optional().allow(""),
  location: Joi.string().optional().allow(""),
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
  image: Joi.string().optional().allow(""),
});

const programmeSchema = Joi.object({
  title: Joi.string().min(3).required(),
  description: Joi.string().min(5).required(),
  location: Joi.string().required(),
  duration: Joi.string().required(),
  fee: Joi.string().optional().allow(""),
  image: Joi.string().optional().allow(""),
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
    const search = (req.query.search || "").trim();
    const skip = (page - 1) * limit;

    let matchQuery = {};
    if (search) {
      const safeSearch = escapeRegex(search);
      matchQuery = {
        $or: [
          { "profile.fullName": { $regex: safeSearch, $options: "i" } },
          { email: { $regex: safeSearch, $options: "i" } },
          { "profile.alumniId": { $regex: safeSearch, $options: "i" } },
          { "profile.programmeTitle": { $regex: safeSearch, $options: "i" } },
        ],
      };
    }

    const users = await UserAuth.aggregate([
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
      { $match: matchQuery },
      { $sort: { isAdmin: -1, createdAt: -1 } },
      { $skip: skip },
      { $limit: limit },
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
    ]);

    const totalPipeline = await UserAuth.aggregate([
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
      { $count: "total" },
    ]);
    const total = totalPipeline.length > 0 ? totalPipeline[0].total : 0;

    res.json({ users, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.delete("/users/:id", verifyEditor, async (req, res) => {
  try {
    const userId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    if (userId === req.user._id) {
      return res
        .status(400)
        .json({ message: "You cannot delete your own admin account." });
    }

    await Promise.all([
      UserAuth.findByIdAndDelete(userId),
      UserProfile.findOneAndDelete({ userId: userId }),
      UserSettings.findOneAndDelete({ userId: userId }),
      Notification.deleteMany({ recipientId: userId }),
      Message.deleteMany({ sender: userId }),
    ]);

    res.json({
      message: "User and all associated records permanently deleted.",
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/toggle-edit", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    if (req.params.id === req.user._id) {
      return res
        .status(400)
        .json({ message: "You cannot modify your own edit permissions." });
    }

    const userAuth = await UserAuth.findById(req.params.id);
    if (!userAuth) return res.status(404).json({ message: "User not found." });

    userAuth.canEdit = !userAuth.canEdit;
    await userAuth.save();
    res.json({
      message: `Edit permission ${userAuth.canEdit ? "GRANTED" : "REVOKED"}`,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/toggle-admin", verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    if (req.params.id === req.user._id) {
      return res
        .status(400)
        .json({ message: "You cannot revoke your own admin access." });
    }

    const userAuth = await UserAuth.findById(req.params.id);
    if (!userAuth) return res.status(404).json({ message: "User not found." });

    userAuth.isAdmin = !userAuth.isAdmin;
    if (!userAuth.isAdmin) userAuth.canEdit = false;
    await userAuth.save();
    res.json({
      message: `Admin Access ${userAuth.isAdmin ? "GRANTED" : "REVOKED"}`,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/verify", verifyEditor, async (req, res) => {
  try {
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

    await sendPersonalNotification(
      userAuth._id,
      "Account Verified! 🎉",
      "Your ASCON Alumni account has been approved. You can now access your Digital ID.",
    );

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
  async (req, res) => {
    try {
      const { title, description, date, time, type, location } = req.body;

      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (req.body.image) {
        imageUrls = [req.body.image];
      }

      const mainImage = imageUrls.length > 0 ? imageUrls[0] : "";

      const newEvent = new Event({
        title,
        description,
        date: date ? new Date(date) : undefined,
        time,
        type: type || "News",
        image: mainImage,
        images: imageUrls,
        location,
      });
      await newEvent.save();

      await sendBroadcastNotification(
        title,
        `${description.substring(0, 60)}...`,
        { route: "event_detail", id: newEvent._id.toString(), type: "event" },
        mainImage 
      );

      res.status(201).json({ message: "Event created!", event: newEvent });
    } catch (err) {
      console.error("Event Create Error:", err);
      res.status(500).json({ message: err.message });
    }
  },
);

router.put(
  "/events/:id",
  verifyEditor,
  adminUpload.array("images", 5),
  async (req, res) => {
    try {
      const updateData = { ...req.body };

      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      }

      const updatedEvent = await Event.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true },
      );
      res.json({ message: "Event updated!", event: updatedEvent });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

router.delete("/events/:id", verifyEditor, async (req, res) => {
  try {
    await Event.findByIdAndDelete(req.params.id);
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
    const search = (req.query.search || "").trim();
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
  adminUpload.array("images", 5), // ✅ FIXED: Expects an array named "images"
  async (req, res) => {
    const { error } = programmeSchema.validate(req.body);
    if (error)
      return res.status(400).json({ message: error.details[0].message });

    try {
      const { title, description, location, duration, fee } = req.body;

      // Check duplication
      const exists = await Programme.findOne({ title });
      if (exists)
        return res.status(400).json({ message: "Programme already exists." });

      // ✅ Extract Image URLs
      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (req.body.image) {
        imageUrls = [req.body.image];
      }

      const mainImage = imageUrls.length > 0 ? imageUrls[0] : "";

      const newProg = new Programme({
        title,
        description,
        location,
        duration,
        fee,
        image: mainImage,
        images: imageUrls,
      });
      await newProg.save();

      await sendBroadcastNotification(
        title,
        `${description.substring(0, 60)}...`,
        {
          route: "programme_detail",
          id: newProg._id.toString(),
          type: "programme",
        }, // Added type: "programme"
        mainImage, // ✅ Pass the uploaded image URL here
      );

      res.status(201).json({ message: "Programme added!", programme: newProg });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

router.put(
  "/programmes/:id",
  verifyEditor,
  adminUpload.array("images", 5), // ✅ FIXED: Expects an array named "images"
  async (req, res) => {
    const { error } = programmeSchema.validate(req.body);
    if (error)
      return res.status(400).json({ message: error.details[0].message });

    try {
      const updateData = { ...req.body };

      // ✅ Update image only if new file
      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      } else if (req.body.image) {
        updateData.image = req.body.image;
      }

      const updatedProg = await Programme.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true },
      );
      res.json({ message: "Programme updated!", programme: updatedProg });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  },
);

router.delete("/programmes/:id", verifyEditor, async (req, res) => {
  try {
    await Programme.findByIdAndDelete(req.params.id);
    res.json({ message: "Programme deleted." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/fix-id", verifyEditor, async (req, res) => {
  try {
    const { year } = req.body;
    const profile = await UserProfile.findOne({ userId: req.params.id });
    if (!profile)
      return res.status(404).json({ message: "User Profile not found" });

    const parsedYear = year ? Number(year) : new Date().getFullYear();
    const currentYear = new Date().getFullYear();
    if (isNaN(parsedYear) || parsedYear < 1973 || parsedYear > currentYear) {
      return res
        .status(400)
        .json({ message: `Year must be between 1973 and ${currentYear}.` });
    }

    profile.alumniId = await generateAlumniId(parsedYear);
    profile.yearOfAttendance = parsedYear;
    await profile.save();

    res.json({ message: "ID Fixed Successfully!", alumniId: profile.alumniId });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/users/:id/toggle-poll-admin", verifyEditor, async (req, res) => {
  try {
    const userAuth = await UserAuth.findById(req.params.id);
    if (!userAuth) return res.status(404).json({ message: "User not found" });

    userAuth.canCreatePolls = !userAuth.canCreatePolls;
    await userAuth.save();

    res.json({
      message: `Poll Creator permission ${userAuth.canCreatePolls ? "GRANTED" : "REVOKED"}`,
      canCreatePolls: userAuth.canCreatePolls,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
