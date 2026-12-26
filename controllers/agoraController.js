const crypto = require("crypto");
const mongoose = require("mongoose");
const { RtcTokenBuilder, RtcRole } = require("agora-access-token");
const CallLog = require("../models/CallLog");
const Group = require("../models/Group");
const logger = require("../utils/logger");

const CHANNEL_REGEX = /^call_[a-zA-Z0-9_-]{4,58}$/;
const MAX_CALL_DURATION_SECS = 2700; // 45 minutes hard cap

const deriveAgoraUid = (userId) => {
  const hash = crypto.createHash("sha256").update(String(userId)).digest();
  // Positive 31-bit integer (1 .. 2147483647) compatible with all Agora SDKs
  const val = hash.readUInt32BE(0) & 0x7fffffff;
  return val === 0 ? 1 : val;
};

const groupCallSessionSchema = new mongoose.Schema({
  channelName: { type: String, required: true, unique: true },
  groupId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Group",
    required: true,
  },
  startedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now, expires: 7200 },
});
const GroupCallSession =
  mongoose.models.GroupCallSession ||
  mongoose.model("GroupCallSession", groupCallSessionSchema);

exports.generateToken = async (req, res) => {
  const { channelName, uid, groupId } = req.body || {};

  if (!req.user?._id) {
    return res.status(401).json({ error: "Authentication required" });
  }

  if (
    !channelName ||
    typeof channelName !== "string" ||
    !CHANNEL_REGEX.test(channelName.trim())
  ) {
    return res.status(400).json({ error: "Valid channelName is required" });
  }

  const safeChannel = channelName.trim();
  const parsedUid =
    uid === undefined || uid === null || uid === "" ? 0 : Number(uid);
  if (!Number.isInteger(parsedUid) || parsedUid < 0 || parsedUid > 4294967295) {
    return res.status(400).json({ error: "Invalid uid" });
  }

  const appId = process.env.AGORA_APP_ID;
  const appCertificate = process.env.AGORA_APP_CERTIFICATE;
  if (!appId || !appCertificate) {
    return res.status(500).json({ error: "Call service is not configured" });
  }

  try {
    const userId = req.user._id.toString();
    let remainingDurationSecs = MAX_CALL_DURATION_SECS;

    const existingCall = await CallLog.findOne({ channelName: safeChannel })
      .sort({ createdAt: -1 })
      .select("caller receiver status startTime createdAt")
      .lean();

    if (existingCall) {
      const isParticipant =
        existingCall.caller?.toString() === userId ||
        existingCall.receiver?.toString() === userId;

      if (!isParticipant) {
        return res
          .status(403)
          .json({ error: "You are not authorized to join this call." });
      }

      if (["ended", "missed", "declined"].includes(existingCall.status)) {
        return res.status(403).json({ error: "This call has already ended." });
      }

      // Enforce hard 45-minute cap measured from call startTime (prevents infinite renewal)
      const anchorTime = new Date(
        existingCall.startTime || existingCall.createdAt,
      ).getTime();
      const elapsedSecs = Math.max(0, Math.floor((Date.now() - anchorTime) / 1000));
      remainingDurationSecs = MAX_CALL_DURATION_SECS - elapsedSecs;

      if (remainingDurationSecs <= 0) {
        return res
          .status(403)
          .json({ error: "Maximum call duration reached." });
      }
    } else if (groupId) {
      if (!mongoose.Types.ObjectId.isValid(groupId)) {
        return res.status(400).json({ error: "Invalid groupId" });
      }
      if (!safeChannel.startsWith(`call_grp_${groupId}_`)) {
        return res
          .status(403)
          .json({ error: "Channel does not belong to this group." });
      }
      const isMember = await Group.exists({ _id: groupId, members: userId });
      if (!isMember) {
        return res
          .status(403)
          .json({ error: "You are not a member of this group." });
      }

      let groupSession = await GroupCallSession.findOne({
        channelName: safeChannel,
      }).lean();

      if (!groupSession) {
        // Prevent flooding groupcallsessions or bypassing the 45-min cap with rapid suffix cycling
        const recentWindow = new Date(Date.now() - 15 * 60 * 1000);
        const recentGroupSessions = await GroupCallSession.countDocuments({
          groupId,
          createdAt: { $gte: recentWindow },
        });
        if (recentGroupSessions >= 3) {
          return res.status(429).json({
            error:
              "Too many group call sessions started recently. Please join the active call or wait a few minutes.",
          });
        }

        try {
          groupSession = await GroupCallSession.findOneAndUpdate(
            { channelName: safeChannel },
            {
              $setOnInsert: {
                channelName: safeChannel,
                groupId,
                startedAt: new Date(),
              },
            },
            { upsert: true, returnDocument: "after" },
          ).lean();
        } catch (upsertErr) {
          if (upsertErr.code === 11000) {
            groupSession = await GroupCallSession.findOne({
              channelName: safeChannel,
            }).lean();
          } else {
            throw upsertErr;
          }
        }
      }

      if (
        !groupSession ||
        groupSession.groupId?.toString() !== groupId.toString()
      ) {
        return res
          .status(403)
          .json({ error: "Channel does not belong to this group." });
      }

      const anchorTime = new Date(
        groupSession.startedAt || groupSession.createdAt || Date.now(),
      ).getTime();
      const elapsedSecs = Math.max(
        0,
        Math.floor((Date.now() - anchorTime) / 1000),
      );
      remainingDurationSecs = MAX_CALL_DURATION_SECS - elapsedSecs;

      if (remainingDurationSecs <= 0) {
        return res
          .status(403)
          .json({ error: "Maximum call duration reached." });
      }
    } else {
      return res
        .status(404)
        .json({ error: "Active call session not found for this channel." });
    }

    const serverUid = deriveAgoraUid(userId);
    const useServerUid =
      req.body?.bindUid === true || process.env.STRICT_AGORA_UID === "true";
    const effectiveUid = useServerUid ? serverUid : parsedUid;

    const role = RtcRole.PUBLISHER;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + remainingDurationSecs;

    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      safeChannel,
      effectiveUid,
      role,
      privilegeExpiredTs,
    );

    res.json({
      token,
      uid: effectiveUid,
      serverUid,
      channelName: safeChannel,
      maxDurationSecs: remainingDurationSecs,
    });
  } catch (error) {
    logger.error(`Agora Token Error: ${error.message}`);
    res.status(500).json({ error: "Failed to generate token" });
  }
};