const router = require("express").Router();
const mongoose = require("mongoose");
const CallLog = require("../models/CallLog");
const UserProfile = require("../models/UserProfile");
const verify = require("./verifyToken");
const { sendPersonalNotification } = require("../utils/notificationHandler");
const { cancelCallTimersForChannel } = require("../services/socketService");

// ==========================================
// 1. GET MY CALL HISTORY (Batched, No N+1)
// ==========================================
router.get("/", verify, async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const rawLogs = await CallLog.find({
      $or: [{ caller: userId }, { receiver: userId }],
      deletedFor: { $ne: userId },
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit + 1)
      .lean();
    const hasMore = rawLogs.length > limit;
    const logs = hasMore ? rawLogs.slice(0, limit) : rawLogs;

    const otherIds = [
      ...new Set(
        logs.map((log) =>
          log.caller.toString() === userId
            ? log.receiver.toString()
            : log.caller.toString(),
        ),
      ),
    ];

    const profiles = await UserProfile.find({ userId: { $in: otherIds } })
      .select("userId fullName profilePicture")
      .lean();

    const profileMap = {};
    profiles.forEach((p) => {
      profileMap[p.userId.toString()] = p;
    });

    const enrichedLogs = logs.map((log) => {
      const isCaller = log.caller.toString() === userId;
      const otherId = isCaller ? log.receiver : log.caller;
      const profile = profileMap[otherId.toString()];

      const fallbackName = isCaller ? log.receiverName : log.callerName;
      const fallbackPic = isCaller ? log.receiverPic : log.callerPic;

      return {
        _id: log._id,
        type: _determineType(log, isCaller),
        callType: log.callType || "voice",
        remoteId: otherId,
        remoteName: profile?.fullName || fallbackName || "Unknown User",
        remotePic: profile?.profilePicture || fallbackPic || "",
        status: log.status,
        duration: log.duration,
        createdAt: log.createdAt,
      };
    });

    res.json({ success: true, data: enrichedLogs, page, limit, hasMore });
  } catch (err) {
    console.error("Call Logs Error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch logs" });
  }
});

function _determineType(log, isCaller) {
  if (log.status === "missed") return "missed";
  if (log.status === "declined") return isCaller ? "dialed" : "missed";
  if (isCaller) return "dialed";
  return "received";
}

// ==========================================
// 2. DECLINE INCOMING CALL (Background CallKit REST Fallback)
// ==========================================
router.post("/decline", verify, async (req, res) => {
  try {
    const { channelName, targetUserId, reason } = req.body || {};
    const userId = req.user._id;
    const safeChannel =
      typeof channelName === "string" ? channelName.trim() : "";

    const filter = {
      receiver: userId,
      status: { $in: ["initiated", "ringing"] },
    };
    if (safeChannel) {
      filter.channelName = safeChannel;
    } else if (
      targetUserId &&
      mongoose.Types.ObjectId.isValid(targetUserId)
    ) {
      filter.caller = targetUserId;
      filter.createdAt = { $gte: new Date(Date.now() - 5 * 60 * 1000) };
    } else {
      return res
        .status(400)
        .json({ success: false, message: "channelName or targetUserId required" });
    }

    const updatedLog = await CallLog.findOneAndUpdate(
      filter,
      { status: "declined", endTime: new Date() },
      { sort: { createdAt: -1 }, new: true },
    ).lean();

    if (!updatedLog) {
      return res.status(200).json({ success: true, message: "No active call to decline" });
    }

    const callerId = updatedLog.caller.toString();
    const resolvedChannel = updatedLog.channelName;
    const declineReason =
      typeof reason === "string" && reason.trim()
        ? reason.trim().slice(0, 32)
        : "declined";

    cancelCallTimersForChannel(resolvedChannel);

    if (req.io) {
      req.io.to(callerId).emit("call_rejected", {
        callerId: userId.toString(),
        channelName: resolvedChannel,
        reason: declineReason,
      });
    }

    sendPersonalNotification(callerId, "", "", {
      type: "call_rejected",
      channelName: resolvedChannel,
      reason: declineReason,
    }).catch(() => {});

    res.status(200).json({ success: true, message: "Call declined" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// 3. DELETE CALL LOG (Soft Delete)
// ==========================================
router.delete("/:id", verify, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid call log ID" });
    }

    const updated = await CallLog.findOneAndUpdate(
      {
        _id: req.params.id,
        $or: [{ caller: req.user._id }, { receiver: req.user._id }],
      },
      { $addToSet: { deletedFor: req.user._id } },
      { new: true },
    );

    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Call log not found" });
    }

    res.json({ success: true, message: "Deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
