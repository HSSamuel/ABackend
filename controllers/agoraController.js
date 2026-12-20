const { RtcTokenBuilder, RtcRole } = require("agora-access-token");
const CallLog = require("../models/CallLog");

const CHANNEL_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;

exports.generateToken = async (req, res) => {
  const { channelName, uid } = req.body;

  if (
    !channelName ||
    typeof channelName !== "string" ||
    !CHANNEL_REGEX.test(channelName.trim())
  ) {
    return res.status(400).json({ error: "Valid channelName is required" });
  }

  const safeChannel = channelName.trim();
  const parsedUid = uid === undefined || uid === null || uid === "" ? 0 : Number(uid);
  if (!Number.isInteger(parsedUid) || parsedUid < 0 || parsedUid > 4294967295) {
    return res.status(400).json({ error: "Invalid uid" });
  }

  const appId = process.env.AGORA_APP_ID;
  const appCertificate = process.env.AGORA_APP_CERTIFICATE;
  if (!appId || !appCertificate) {
    return res.status(500).json({ error: "Call service is not configured" });
  }

  try {
    // If a 1-on-1 CallLog exists for this channel, enforce strict participant & active-state checks
    const existingCall = await CallLog.findOne({ channelName: safeChannel })
      .sort({ createdAt: -1 })
      .select("caller receiver status")
      .lean();

    if (existingCall) {
      const userId = req.user._id.toString();
      const isParticipant =
        existingCall.caller.toString() === userId ||
        existingCall.receiver.toString() === userId;

      if (!isParticipant) {
        return res
          .status(403)
          .json({ error: "You are not authorized to join this call." });
      }

      if (["ended", "missed", "declined"].includes(existingCall.status)) {
        return res.status(403).json({ error: "This call has already ended." });
      }
    }

    const role = RtcRole.PUBLISHER;

    // ⏱️ COST SAFEGUARD: Set Max Call Duration to 45 minutes (2700 seconds)
    const expirationTimeInSeconds = 2700;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      safeChannel,
      parsedUid,
      role,
      privilegeExpiredTs,
    );

    res.json({
      token,
      channelName: safeChannel,
      maxDurationSecs: expirationTimeInSeconds,
    });
  } catch (error) {
    console.error("Agora Token Error:", error);
    res.status(500).json({ error: "Failed to generate token" });
  }
};