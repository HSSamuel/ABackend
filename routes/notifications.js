const router = require("express").Router();
const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");
const Notification = require("../models/Notification");
const verify = require("./verifyToken");
const Joi = require("joi");

// ==========================================
// 1. SAVE FCM TOKEN (Optimized)
// ==========================================
router.post("/save-token", verify, async (req, res) => {
  const schema = Joi.object({
    fcmToken: Joi.string().max(512).allow(null, ""),
    token: Joi.string().max(512).allow(null, ""),
  });

  const body = req.body || {};
  const { error } = schema.validate(body);

  const rawToken = body.fcmToken || body.token || "";
  const token = typeof rawToken === "string" ? rawToken.trim() : "";

  if (error) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid data format" });
  }

  if (!token) {
    return res
      .status(200)
      .json({ success: true, message: "Empty token ignored" });
  }

  try {
    // Remove this device token from any other account on a shared device and dedupe on current user
    await UserAuth.updateMany(
      { fcmTokens: token },
      { $pull: { fcmTokens: token } },
    );

    // ✅ STEP 2: Push new token to the front & keep only the latest 5
    // "Cap & Slice" Strategy: Ensures one user doesn't flood the DB with tokens
    await UserAuth.findByIdAndUpdate(req.user._id, {
      $push: {
        fcmTokens: {
          $each: [token],
          $position: 0,
          $slice: 5, // Keep only the 5 most recent devices
        },
      },
    });

    res
      .status(200)
      .json({ success: true, message: "Token saved successfully" });
  } catch (err) {
    console.error("Notification Token Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 2. GET NOTIFICATIONS (Filters out Deleted)
// ==========================================
router.get("/my-notifications", verify, async (req, res) => {
  try {
    const userObjId = new mongoose.Types.ObjectId(req.user._id);
    const notifications = await Notification.aggregate([
      {
        $match: {
          $or: [{ recipientId: userObjId }, { isBroadcast: true }],
          deletedBy: { $ne: userObjId },
        },
      },
      { $sort: { createdAt: -1 } },
      { $limit: 30 },
      {
        $addFields: {
          isRead: {
            $cond: [
              { $eq: ["$isBroadcast", true] },
              { $in: [userObjId, { $ifNull: ["$readBy", []] }] },
              { $eq: ["$isRead", true] },
            ],
          },
        },
      },
      { $project: { readBy: 0, deletedBy: 0 } },
    ]);

    const result = notifications.map((doc) => {
      let extractedSenderId = null;
      if (doc.data) {
        extractedSenderId =
          doc.data.id || doc.data.userId || doc.data.senderId || null;
      }
      return {
        ...doc,
        senderId: extractedSenderId,
      };
    });

    res.json({ success: true, data: result });
  } catch (err) {
    console.error("Fetch Notifications Error:", err);
    res
      .status(500)
      .json({ success: false, message: "Error fetching notifications" });
  }
});

// ==========================================
// 3. GET UNREAD COUNT (Smart Badge)
// ==========================================
router.get("/unread-count", verify, async (req, res) => {
  try {
    const count = await Notification.countDocuments({
      $and: [
        // 1. Must be relevant to me (Personal unread OR Broadcast unread)
        {
          $or: [
            { recipientId: req.user._id, isRead: false },
            { isBroadcast: true, readBy: { $ne: req.user._id } },
          ],
        },
        // 2. ✅ MUST NOT be deleted by me
        { deletedBy: { $ne: req.user._id } },
      ],
    });

    res.json({ success: true, count: count });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 4. MARK ALL AS READ
// ==========================================
router.put("/read-all", verify, async (req, res) => {
  try {
    await Promise.all([
      Notification.updateMany(
        {
          recipientId: req.user._id,
          isBroadcast: { $ne: true },
          isRead: false,
        },
        { $set: { isRead: true } },
      ),
      Notification.updateMany(
        {
          isBroadcast: true,
          deletedBy: { $ne: req.user._id },
          readBy: { $ne: req.user._id },
        },
        { $addToSet: { readBy: req.user._id } },
      ),
    ]);
    res.json({ success: true, message: "All notifications marked as read" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 5. MARK AS READ
// ==========================================
router.put("/:id/read", verify, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid ID" });
    }
    const notification = await Notification.findById(req.params.id);
    if (!notification) return res.status(404).json({ message: "Not found" });

    if (notification.isBroadcast) {
      await Notification.findByIdAndUpdate(req.params.id, {
        $addToSet: { readBy: req.user._id },
      });
    } else if (
      notification.recipientId &&
      notification.recipientId.toString() === req.user._id.toString()
    ) {
      notification.isRead = true;
      await notification.save();
    } else {
      return res
        .status(403)
        .json({ success: false, message: "Unauthorized notification access." });
    }
    res.json({ success: true, message: "Marked as read" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 5. CLEAR ALL MY NOTIFICATIONS (Soft Delete)
// ==========================================
router.delete("/clear/all", verify, async (req, res) => {
  try {
    await Promise.all([
      Notification.deleteMany({
        recipientId: req.user._id,
        isBroadcast: { $ne: true },
      }),
      Notification.updateMany(
        { isBroadcast: true, deletedBy: { $ne: req.user._id } },
        { $addToSet: { deletedBy: req.user._id } },
      ),
    ]);
    res.json({ success: true, message: "All notifications cleared" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 6. DELETE SINGLE NOTIFICATION
// ==========================================
router.delete("/:id", verify, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid ID" });
    }
    const notification = await Notification.findOne({
      _id: req.params.id,
      $or: [{ recipientId: req.user._id }, { isBroadcast: true }],
    })
      .select("_id isBroadcast")
      .lean();

    if (!notification) {
      return res
        .status(404)
        .json({ success: false, message: "Notification not found" });
    }

    if (notification.isBroadcast) {
      await Notification.findByIdAndUpdate(req.params.id, {
        $addToSet: { deletedBy: req.user._id },
      });
    } else {
      await Notification.findByIdAndDelete(req.params.id);
    }

    res.json({ success: true, message: "Notification deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;