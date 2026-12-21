// backend/utils/notificationHandler.js
const admin = require("../config/firebase");
const UserAuth = require("../models/UserAuth");
const Notification = require("../models/Notification");
const UserProfile = require("../models/UserProfile");
const logger = require("./logger");

const FCM_MULTICAST_BATCH_SIZE = 500;

const isFirebaseReady = () => {
  if (!admin.apps || admin.apps.length === 0) {
    logger.warn("⚠️ Skipping FCM push: Firebase Admin is not initialized.");
    return false;
  }
  return true;
};

const getUniqueTokens = (user) => {
  if (!user || !Array.isArray(user.fcmTokens) || user.fcmTokens.length === 0) {
    return [];
  }
  return [...new Set(user.fcmTokens.filter((t) => typeof t === "string" && t.trim() !== ""))];
};

const INVALID_TOKEN_ERRORS = [
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
];

const stringifyDataPayload = (data = {}) => {
  const safeData = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    safeData[key] =
      typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  return safeData;
};

const cleanupTokens = async (userId, tokensToRemove) => {
  if (!tokensToRemove || tokensToRemove.length === 0) return;
  try {
    await UserAuth.findByIdAndUpdate(userId, {
      $pull: { fcmTokens: { $in: tokensToRemove } },
    });
    logger.info(
      `🧹 Cleaned up ${tokensToRemove.length} invalid tokens for user ${userId}`,
    );
  } catch (err) {
    logger.error(`❌ Token Cleanup Error: ${err.message}`);
  }
};

const sendBroadcastNotification = async (
  title,
  body,
  data = {},
  imageUrl = null,
) => {
  try {
    const newNotification = new Notification({
      title,
      message: body,
      isBroadcast: true,
      data: data,
    });
    await newNotification.save();
    logger.info("💾 Broadcast saved to database.");

    if (!isFirebaseReady()) return;

    const usersWithTokens = await UserAuth.find({
      isVerified: true,
      fcmTokens: { $exists: true, $not: { $size: 0 } },
    })
      .select("_id +fcmTokens")
      .lean();

    if (usersWithTokens.length === 0) {
      logger.warn("⚠️ No verified users found with FCM Tokens.");
      return;
    }

    const tokenToUserId = new Map();
    for (const user of usersWithTokens) {
      for (const token of getUniqueTokens(user)) {
        tokenToUserId.set(token, user._id.toString());
      }
    }

    const allTokens = Array.from(tokenToUserId.keys());
    if (allTokens.length === 0) return;

    const safeImageUrl =
      typeof imageUrl === "string" && imageUrl.startsWith("http")
        ? imageUrl
        : null;
    const safeData = stringifyDataPayload({
      ...data,
      image: safeImageUrl || "",
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    });

    const invalidByUser = new Map();

    for (let i = 0; i < allTokens.length; i += FCM_MULTICAST_BATCH_SIZE) {
      const chunk = allTokens.slice(i, i + FCM_MULTICAST_BATCH_SIZE);
      const message = {
        notification: {
          title: String(title || "ASCON Alumni"),
          body: String(body || ""),
          ...(safeImageUrl && { image: safeImageUrl }),
        },
        android: {
          notification: {
            channelId: "ascon_high_importance",
            priority: "high",
            ...(safeImageUrl && { imageUrl: safeImageUrl }),
          },
        },
        data: safeData,
        tokens: chunk,
      };

      try {
        const response = await admin.messaging().sendEachForMulticast(message);
        response.responses.forEach((res, idx) => {
          if (!res.success && INVALID_TOKEN_ERRORS.includes(res.error?.code)) {
            const badToken = chunk[idx];
            const uid = tokenToUserId.get(badToken);
            if (uid) {
              if (!invalidByUser.has(uid)) invalidByUser.set(uid, []);
              invalidByUser.get(uid).push(badToken);
            }
          }
        });
      } catch (sendError) {
        logger.warn(`Broadcast chunk ${i} failed: ${sendError.message}`);
      }
    }

    if (invalidByUser.size > 0) {
      await Promise.allSettled(
        Array.from(invalidByUser.entries()).map(([uid, badTokens]) =>
          cleanupTokens(uid, badTokens),
        ),
      );
    }
  } catch (error) {
    logger.error(`❌ Broadcast Failed: ${error.message}`);
  }
};

const sendPersonalNotification = async (userId, title, body, data = {}) => {
  try {
    const isCall =
      data.type === "call_offer" ||
      data.type === "video_call" ||
      data.type === "incoming_call" ||
      data.type === "call_ended" ||
      data.type === "call_rejected";

    const isChat = data.type === "chat_message";

    // Persist non-call, non-chat personal notifications to the in-app bell feed
    if (title && body && !isCall && !isChat) {
      const newNotification = new Notification({
        recipientId: userId,
        title,
        message: body,
        isBroadcast: false,
        data: data,
      });
      await newNotification.save();
    }

    if (!isFirebaseReady()) return;

    const user = await UserAuth.findById(userId)
      .select("_id +fcmTokens")
      .lean();
    if (!user) return;

    const uniqueTokens = getUniqueTokens(user);
    if (uniqueTokens.length === 0) return;

    const safeData = stringifyDataPayload(data);
    let message = { tokens: uniqueTokens };

    if (isCall) {
      message.data = {
        ...safeData,
        type: data.type || "incoming_call",
      };
      message.android = { priority: "high" };
      message.apns = {
        headers: { "apns-priority": "10" },
        payload: { aps: { "content-available": 1 } },
      };
    } else if (isChat) {
      // Data-only payload so Flutter builds rich reply/mark-read actions
      message.data = {
        ...safeData,
        title: String(title || "New Message"),
        body: String(body || ""),
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      };
      message.android = { priority: "high" };
      message.apns = {
        payload: {
          aps: {
            "content-available": 1,
            category: "CHAT_REPLY",
          },
        },
      };
    } else {
      message.notification = {
        title: String(title || "New Notification"),
        body: String(body || "You have a new message"),
      };
      message.data = {
        ...safeData,
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      };
      message.android = {
        notification: {
          channelId: "ascon_high_importance",
          priority: "high",
          sound: "default",
          visibility: "public",
        },
      };
    }

    const response = await admin.messaging().sendEachForMulticast(message);

    const failedTokens = [];
    response.responses.forEach((res, idx) => {
      if (!res.success && INVALID_TOKEN_ERRORS.includes(res.error?.code)) {
        failedTokens.push(uniqueTokens[idx]);
      }
    });

    if (failedTokens.length > 0) {
      await cleanupTokens(user._id, failedTokens);
    }
  } catch (error) {
    logger.error(`❌ Personal Notification Error: ${error.message}`);
  }
};

const notifyPeersOfNewUser = async (newUserProfile) => {
  try {
    const { userId, fullName, yearOfAttendance, profilePicture } =
      newUserProfile || {};

    if (
      !userId ||
      !yearOfAttendance ||
      yearOfAttendance === "General" ||
      yearOfAttendance === "Unknown"
    ) {
      return;
    }

    const peers = await UserProfile.find({
      userId: { $ne: userId },
      yearOfAttendance: yearOfAttendance,
    })
      .select("userId")
      .lean();

    if (peers.length === 0) return;

    const peerIds = peers.map((p) => p.userId);
    const verifiedPeers = await UserAuth.find({
      _id: { $in: peerIds },
      isVerified: true,
    })
      .select("_id")
      .lean();

    if (verifiedPeers.length === 0) return;

    const safeName = (fullName || "A classmate").trim();
    const newUserIdStr = userId.toString();
    const BATCH_SIZE = 25;

    for (let i = 0; i < verifiedPeers.length; i += BATCH_SIZE) {
      const batch = verifiedPeers.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(
        batch.map((peer) =>
          sendPersonalNotification(
            peer._id.toString(),
            "Classmate Alert! 🎓",
            `${safeName} from your Class of ${yearOfAttendance} just joined!`,
            {
              type: "new_alumni",
              route: "alumni_detail",
              id: newUserIdStr,
              senderId: newUserIdStr,
              profilePicture: profilePicture || "",
              fullName: safeName,
            },
          ),
        ),
      );
    }

    logger.info(
      `📢 Notified ${verifiedPeers.length} verified classmates about new user ${safeName}`,
    );
  } catch (err) {
    logger.error(`❌ Error notifying peers: ${err.message}`);
  }
};

module.exports = {
  sendBroadcastNotification,
  sendPersonalNotification,
  notifyPeersOfNewUser,
};