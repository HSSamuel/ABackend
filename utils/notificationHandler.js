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

const truncateText = (value, maxLen) => {
  const str = String(value ?? "");
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
};

const toSafeHttpsUrl = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch (_) {
    return null;
  }
};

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
    const safeTitle = truncateText(title || "ASCON Alumni", 120);
    const safeBody = truncateText(body || "New update from ASCON Alumni", 500);
    const newNotification = new Notification({
      title: safeTitle,
      message: safeBody,
      isBroadcast: true,
      data: data,
    });
    await newNotification.save();
    logger.info("💾 Broadcast saved to database.");

    if (!isFirebaseReady()) return;

    const safeImageUrl = toSafeHttpsUrl(imageUrl);
    const safeData = stringifyDataPayload({
      ...data,
      image: safeImageUrl || "",
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    });

    const cursor = UserAuth.find({
      isVerified: true,
      "fcmTokens.0": { $exists: true },
    })
      .select("_id +fcmTokens")
      .lean()
      .cursor();

    let chunkIndex = 0;
    let totalTokensSent = 0;
    let chunkTokenMap = new Map();
    const invalidByUser = new Map();

    const flushChunk = async () => {
      const chunk = Array.from(chunkTokenMap.keys());
      if (chunk.length === 0) return;

      const currentIndex = chunkIndex++;
      const message = {
        notification: {
          title: safeTitle,
          body: safeBody,
          ...(safeImageUrl && { image: safeImageUrl }),
        },
        android: {
          notification: {
            channelId: "ascon_high_importance",
            priority: "high",
            ...(safeImageUrl && { imageUrl: safeImageUrl }),
          },
        },
        apns: {
          payload: {
            aps: {
              sound: "default",
              ...(safeImageUrl ? { "mutable-content": 1 } : {}),
            },
          },
          ...(safeImageUrl ? { fcmOptions: { imageUrl: safeImageUrl } } : {}),
        },
        data: safeData,
        tokens: chunk,
      };

      try {
        const response = await admin.messaging().sendEachForMulticast(message);
        totalTokensSent += response.successCount || 0;
        response.responses.forEach((res, idx) => {
          if (!res.success && INVALID_TOKEN_ERRORS.includes(res.error?.code)) {
            const badToken = chunk[idx];
            const uid = chunkTokenMap.get(badToken);
            if (uid) {
              if (!invalidByUser.has(uid)) invalidByUser.set(uid, []);
              invalidByUser.get(uid).push(badToken);
            }
          }
        });
      } catch (sendError) {
        logger.warn(`Broadcast chunk ${currentIndex} failed: ${sendError.message}`);
      }

      chunkTokenMap = new Map();
    };

    for await (const user of cursor) {
      const uidStr = user._id.toString();
      for (const token of getUniqueTokens(user)) {
        chunkTokenMap.set(token, uidStr);
        if (chunkTokenMap.size >= FCM_MULTICAST_BATCH_SIZE) {
          await flushChunk();
        }
      }
    }
    await flushChunk();

    if (chunkIndex === 0) {
      logger.warn("⚠️ No verified users found with FCM Tokens.");
      return;
    }

    if (invalidByUser.size > 0) {
      await Promise.allSettled(
        Array.from(invalidByUser.entries()).map(([uid, badTokens]) =>
          cleanupTokens(uid, badTokens),
        ),
      );
    }

    logger.info(`📢 Broadcast delivered to ${totalTokensSent} device(s).`);
  } catch (error) {
    logger.error(`❌ Broadcast Failed: ${error.message}`);
  }
};

const buildPersonalFcmMessage = (tokens, title, body, data = {}) => {
  const isCall =
    data.type === "call_offer" ||
    data.type === "video_call" ||
    data.type === "incoming_call" ||
    data.type === "call_ended" ||
    data.type === "call_rejected";
  const isChat = data.type === "chat_message";

  const safeTitle = truncateText(
    title || (isChat ? "New Message" : "New Notification"),
    120,
  );
  const safeBody = truncateText(
    body || (isChat ? "" : "You have a new message"),
    240,
  );
  const safeData = stringifyDataPayload(data);
  const message = { tokens };

  if (isCall) {
    message.data = {
      ...safeData,
      type: data.type || "incoming_call",
    };
    message.android = { priority: "high" };
    message.apns = {
      headers: {
        "apns-priority": "5",
        "apns-push-type": "background",
      },
      payload: { aps: { "content-available": 1 } },
    };
  } else if (isChat) {
    // Data-only for Android (rich reply/mark-read actions); APNS alert for iOS lock-screen visibility
    message.data = {
      ...safeData,
      title: safeTitle,
      body: safeBody,
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    };
    message.android = { priority: "high" };
    message.apns = {
      headers: { "apns-priority": "10" },
      payload: {
        aps: {
          alert: { title: safeTitle, body: safeBody },
          sound: "default",
          "content-available": 1,
          category: "CHAT_REPLY",
        },
      },
    };
  } else {
    message.notification = {
      title: safeTitle,
      body: safeBody,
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
    message.apns = {
      payload: {
        aps: { sound: "default" },
      },
    };
  }

  return message;
};

const sendToUsers = async (userIds, title, body, data = {}) => {
  try {
    const uniqueIds = [
      ...new Set(
        (Array.isArray(userIds) ? userIds : [])
          .filter(Boolean)
          .map((id) => id.toString()),
      ),
    ];
    if (uniqueIds.length === 0) return { delivered: false, successCount: 0 };

    const isCall =
      data.type === "call_offer" ||
      data.type === "video_call" ||
      data.type === "incoming_call" ||
      data.type === "call_ended" ||
      data.type === "call_rejected";
    const isChat = data.type === "chat_message";

    const users = await UserAuth.find({
      _id: { $in: uniqueIds },
      isVerified: { $ne: false },
    })
      .select("_id +fcmTokens")
      .lean();

    if (users.length === 0) return { delivered: false, successCount: 0 };

    // Bulk-persist non-call, non-chat notifications in a single MongoDB write
    if (title && body && !isCall && !isChat) {
      const docs = users.map((u) => ({
        recipientId: u._id,
        title: truncateText(title, 120),
        message: truncateText(body, 500),
        isBroadcast: false,
        data,
      }));
      await Notification.insertMany(docs, { ordered: false }).catch((err) =>
        logger.error(`❌ Batch Notification Insert Error: ${err.message}`),
      );
    }

    if (!isFirebaseReady()) return { delivered: false, successCount: 0 };

    const tokenToUserId = new Map();
    for (const user of users) {
      for (const token of getUniqueTokens(user)) {
        tokenToUserId.set(token, user._id.toString());
      }
    }

    const allTokens = Array.from(tokenToUserId.keys());
    if (allTokens.length === 0) return { delivered: false, successCount: 0 };

    const invalidByUser = new Map();
    let totalSuccess = 0;

    for (let i = 0; i < allTokens.length; i += FCM_MULTICAST_BATCH_SIZE) {
      const chunk = allTokens.slice(i, i + FCM_MULTICAST_BATCH_SIZE);
      const message = buildPersonalFcmMessage(chunk, title, body, data);
      try {
        const response = await admin.messaging().sendEachForMulticast(message);
        totalSuccess += response.successCount || 0;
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
      } catch (sendErr) {
        logger.warn(`Multicast chunk ${i} failed: ${sendErr.message}`);
      }
    }

    if (invalidByUser.size > 0) {
      await Promise.allSettled(
        Array.from(invalidByUser.entries()).map(([uid, badTokens]) =>
          cleanupTokens(uid, badTokens),
        ),
      );
    }

    return { delivered: totalSuccess > 0, successCount: totalSuccess };
  } catch (error) {
    logger.error(`❌ Batch User Notification Error: ${error.message}`);
    return { delivered: false, successCount: 0 };
  }
};

const sendPersonalNotification = async (userId, title, body, data = {}) => {
  if (!userId) return { delivered: false, successCount: 0 };
  return sendToUsers([userId], title, body, data);
};

const notifyPeersOfNewUser = async (newUserProfile) => {
  try {
    const { userId, fullName, yearOfAttendance, profilePicture } =
      newUserProfile || {};

    const numericYear = Number(yearOfAttendance);
    if (!userId || !Number.isInteger(numericYear) || numericYear < 1973) {
      return;
    }

    const peers = await UserProfile.find({
      userId: { $ne: userId },
      yearOfAttendance: numericYear,
    })
      .select("userId")
      .limit(500)
      .lean();

    if (peers.length === 0) return;

    const peerIds = peers.map((p) => p.userId.toString());
    const safeName = (fullName || "A classmate").trim();
    const newUserIdStr = userId.toString();

    await sendToUsers(
      peerIds,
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
    );

    logger.info(
      `📢 Notified verified classmates (${peerIds.length} candidates) about new user ${safeName}`,
    );
  } catch (err) {
    logger.error(`❌ Error notifying peers: ${err.message}`);
  }
};

module.exports = {
  sendBroadcastNotification,
  sendPersonalNotification,
  sendToUsers,
  notifyPeersOfNewUser,
};