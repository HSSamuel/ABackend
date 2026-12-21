const router = require("express").Router();
const mongoose = require("mongoose");
const DocumentRequest = require("../models/DocumentRequest");
const UserProfile = require("../models/UserProfile");
const verifyToken = require("./verifyToken");
const { verifyAdmin, verifyEditor } = require("./verifyAdmin");
const { sendPersonalNotification } = require("../utils/notificationHandler");

const VALID_DOC_TYPES = [
  "Transcript",
  "Certificate",
  "Reference Letter",
  "Statement of Result",
];
const VALID_DOC_STATUSES = [
  "Pending",
  "Processing",
  "Ready",
  "Delivered",
  "Rejected",
];

// 1. Create a Request (User)
router.post("/", verifyToken, async (req, res) => {
  try {
    const { type, details } = req.body || {};
    const cleanDetails = typeof details === "string" ? details.trim() : "";

    if (!VALID_DOC_TYPES.includes(type)) {
      return res.status(400).json({ message: "Invalid document type." });
    }
    if (!cleanDetails || cleanDetails.length > 1500) {
      return res.status(400).json({
        message: "Details are required and must be under 1500 characters.",
      });
    }

    const pendingCount = await DocumentRequest.countDocuments({
      user: req.user._id,
      status: "Pending",
    });
    if (pendingCount >= 10) {
      return res.status(429).json({
        message: "You have too many pending document requests.",
      });
    }

    const newDoc = new DocumentRequest({
      user: req.user._id,
      type,
      details: cleanDetails,
    });
    const savedDoc = await newDoc.save();
    res.status(201).json(savedDoc);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 2. Get My Requests (User)
router.get("/my", verifyToken, async (req, res) => {
  try {
    const docs = await DocumentRequest.find({ user: req.user._id }).sort({
      createdAt: -1,
    });
    res.json(docs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 3. Get All Requests (Admin)
router.get("/all", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const filter =
      req.query.status && VALID_DOC_STATUSES.includes(req.query.status)
        ? { status: req.query.status }
        : {};

    const docs = await DocumentRequest.find(filter)
      .populate("user", "email")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const userIds = docs
      .map((d) => d.user && d.user._id)
      .filter(Boolean);

    const profiles = await UserProfile.find({ userId: { $in: userIds } })
      .select("userId fullName alumniId yearOfAttendance")
      .lean();

    const profileMap = {};
    profiles.forEach((p) => {
      profileMap[p.userId.toString()] = p;
    });

    const enrichedDocs = docs.map((doc) => {
      const uid = doc.user && doc.user._id ? doc.user._id.toString() : null;
      const profile = uid ? profileMap[uid] : null;
      return {
        ...doc,
        user: doc.user
          ? {
              _id: doc.user._id,
              email: doc.user.email,
              fullName: profile?.fullName || "Unknown Alumni",
              alumniId: profile?.alumniId || "",
              yearOfAttendance: profile?.yearOfAttendance || null,
            }
          : null,
      };
    });

    res.json(enrichedDocs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 4. Update Status (Admin Editor)
router.put("/:id", verifyToken, verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid document request ID." });
    }

    const { status, adminComment } = req.body || {};
    const updatePayload = {};
    if (status !== undefined) {
      if (!VALID_DOC_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid status value." });
      }
      updatePayload.status = status;
    }
    if (adminComment !== undefined) {
      updatePayload.adminComment =
        typeof adminComment === "string"
          ? adminComment.trim().slice(0, 1500)
          : "";
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({ message: "No valid update fields provided." });
    }

    const doc = await DocumentRequest.findByIdAndUpdate(
      req.params.id,
      updatePayload,
      { new: true, runValidators: true },
    );
    if (!doc) {
      return res.status(404).json({ message: "Document request not found." });
    }

    sendPersonalNotification(
      doc.user,
      "Document Update 📄",
      `Your ${doc.type} request is now ${doc.status}.`,
    ).catch((e) => console.error("Doc update notification failed:", e));

    res.json(doc);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 5. Delete Request (Atomic pending-only delete)
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid document request ID." });
    }

    const deleted = await DocumentRequest.findOneAndDelete({
      _id: req.params.id,
      user: req.user._id,
      status: "Pending",
    });

    if (!deleted) {
      const exists = await DocumentRequest.findOne({
        _id: req.params.id,
        user: req.user._id,
      })
        .select("status")
        .lean();

      if (exists) {
        return res.status(400).json({
          message: "Only pending document requests can be deleted.",
        });
      }
      return res
        .status(404)
        .json({ message: "Request not found or access denied" });
    }

    res.json({ message: "Request deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
