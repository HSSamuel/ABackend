const router = require("express").Router();
const DocumentRequest = require("../models/DocumentRequest");
const UserProfile = require("../models/UserProfile");
const verifyToken = require("./verifyToken");
const { verifyAdmin, verifyEditor } = require("./verifyAdmin");
const { sendPersonalNotification } = require("../utils/notificationHandler");

// 1. Create a Request (User)
router.post("/", verifyToken, async (req, res) => {
  try {
    const { type, details } = req.body;
    const newDoc = new DocumentRequest({
      user: req.user._id,
      type,
      details,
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
    const docs = await DocumentRequest.find()
      .populate("user", "email")
      .sort({ createdAt: -1 })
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
    const { status, adminComment } = req.body;
    const doc = await DocumentRequest.findByIdAndUpdate(
      req.params.id,
      { status, adminComment },
      { new: true, runValidators: true },
    );
    if (!doc) {
      return res.status(404).json({ message: "Document request not found." });
    }

    if (doc) {
      await sendPersonalNotification(
        doc.user,
        "Document Update 📄",
        `Your ${doc.type} request is now ${status}.`,
      );
    }

    res.json(doc);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ✅ 5. DELETE REQUEST (User) - NEW ROUTE
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    // Find the doc and ensure it belongs to the requesting user
    const doc = await DocumentRequest.findOne({
      _id: req.params.id,
      user: req.user._id,
    });

    if (!doc) {
      return res
        .status(404)
        .json({ message: "Request not found or access denied" });
    }

    if (doc.status !== "Pending") {
      return res.status(400).json({
        message: "Only pending document requests can be deleted.",
      });
    }

    await DocumentRequest.findByIdAndDelete(req.params.id);

    res.json({ message: "Request deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
