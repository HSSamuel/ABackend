// backend/utils/notificationHandler.js
const admin = require("../config/firebase");
const UserAuth = require("../models/UserAuth");
const Notification = require("../models/Notification");
const UserProfile = require("../models/UserProfile");
const logger = require("./logger");

const getUniqueTokens = (user) => {
  let allTokens = [];
  if (user.fcmTokens && user.fcmTokens.length > 0) {
    allTokens = [...user.fcmTokens];
  }
  if (user.deviceToken && !allTokens.includes(user.deviceToken)) {
    allTokens.push(user.deviceToken);
  }
  return [...new Set(allTokens)];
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

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const cleanupTokens = async (userId, tokensToRemove) => {
  if (tokensToRemove.length === 0) return;
  try {
    await UserAuth.findByIdAndUpdate(userId, {
      $pull: { fcmTokens: { $in: tokensToRemove } },
    });
    await UserAuth.updateOne(
      { _id: userId, deviceToken: { $in: tokensToRemove } },
      { $unset: { deviceToken: "" } },
    );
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

    const usersWithTokens = await UserAuth.find({
      $or: [
        { fcmTokens: { $exists: true, $not: { $size: 0 } } },
        { deviceToken: { $nin: [null, ""] } },
      ],
    }).select("_id fcmTokens deviceToken");

    if (usersWithTokens.length === 0) {
      logger.warn("⚠️ No users found with FCM Tokens.");
      return;
    }

    const safeImageUrl =
      typeof imageUrl === "string" && imageUrl.startsWith("http")
        ? imageUrl
        : null;
    const safeData = stringifyDataPayload({
      ...data,
      image: safeImageUrl || "",
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    });

    const promises = usersWithTokens.map(async (user) => {
      const uniqueTokens = getUniqueTokens(user);
      if (uniqueTokens.length === 0) return;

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
        tokens: uniqueTokens,
      };

      try {
        const response = await admin.messaging().sendEachForMulticast(message);
        const failedTokens = [];

        response.responses.forEach((res, idx) => {
          if (!res.success) {
            const errorCode = res.error?.code;
            if (INVALID_TOKEN_ERRORS.includes(errorCode)) {
              failedTokens.push(uniqueTokens[idx]);
            }
          }
        });

        if (failedTokens.length > 0) {
          await cleanupTokens(user._id, failedTokens);
        }
      } catch (sendError) {
        logger.warn(`Failed to send to user ${user._id}: ${sendError.message}`);
      }
    });

    await Promise.all(promises);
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

    const extractedSenderId = data.senderId || data.id || null;
    const extractedProfilePic = data.profilePicture || "";

    if (title && body && !isCall) {
      const newNotification = new Notification({
        recipientId: userId,
        title,
        message: body,
        isBroadcast: false,
        senderId: extractedSenderId,
        profilePicture: extractedProfilePic,
        data: data,
      });
      await newNotification.save();
    }

    const user = await UserAuth.findById(userId).select(
      "fcmTokens deviceToken",
    );
    if (!user) return;

    const uniqueTokens = getUniqueTokens(user);
    if (uniqueTokens.length === 0) {
      logger.warn(`⚠️ User ${userId} has no tokens.`);
      return;
    }

    let message = {
      tokens: uniqueTokens,
    };

    if (isCall) {
      const safeStringifiedData = {};
      for (const [key, value] of Object.entries(data)) {
        safeStringifiedData[key] =
          typeof value === "object" ? JSON.stringify(value) : String(value);
      }

      message.data = {
        ...safeStringifiedData,
        type: data.type || "incoming_call",
      };

      message.android = {
        priority: "high",
      };

      message.apns = {
        headers: { "apns-priority": "10" },
        payload: { aps: { "content-available": 1 } },
      };
    } else if (isChat) {
      const safeStringifiedData = {};
      for (const [key, value] of Object.entries(data)) {
        safeStringifiedData[key] =
          typeof value === "object" ? JSON.stringify(value) : String(value);
      }

      // ✅ FIX 6 & 3: Removed `message.notification` here.
      // This forces the OS to stay quiet and passes the raw data payload directly
      // to Flutter's _firebaseMessagingBackgroundHandler to build the rich UI.
      message.data = {
        title: title || "New Message",
        body: body || "",
        ...safeStringifiedData,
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
      message.data = stringifyDataPayload({
        ...data,
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      });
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
      if (!res.success) {
        const errorCode = res.error?.code;
        if (INVALID_TOKEN_ERRORS.includes(errorCode)) {
          failedTokens.push(uniqueTokens[idx]);
        }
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
    const { userId, fullName, yearOfAttendance, city, profilePicture } =
      newUserProfile;

    const queries = [];

    if (
      yearOfAttendance &&
      yearOfAttendance !== "General" &&
      yearOfAttendance !== "Unknown"
    ) {
      queries.push({ yearOfAttendance: yearOfAttendance });
    }

    if (city && city.trim() !== "") {
      queries.push({
        city: { $regex: new RegExp(`^${escapeRegex(city.trim())}$`, "i") },
      });
    }

    if (queries.length === 0) return;

    const peers = await UserProfile.find({
      userId: { $ne: userId },
      $or: queries,
    }).select("userId yearOfAttendance city");

    if (peers.length === 0) return;

    const newUserIdStr = userId.toString();
    const firstName = fullName.split(" ")[0];

    const promises = peers.map((peer) => {
      let title = "New Alumni Joined! 🎉";
      let body = `${firstName} just joined the ASCON Alumni Network!`;

      if (peer.yearOfAttendance == yearOfAttendance) {
        title = "Classmate Alert! 🎓";
        body = `${fullName} from your Class of ${yearOfAttendance} just joined!`;
      } else if (
        peer.city &&
        city &&
        peer.city.toLowerCase() === city.toLowerCase()
      ) {
        title = "New Alumni Near You! 📍";
        body = `${firstName} just joined the network from ${city}. Say hi!`;
      }

      return sendPersonalNotification(peer.userId.toString(), title, body, {
        type: "new_alumni",
        route: "alumni_detail",
        id: newUserIdStr,
        senderId: newUserIdStr,
        profilePicture: profilePicture || "",
        fullName: fullName,
      });
    });

    await Promise.all(promises);
    logger.info(`📢 Notified ${peers.length} peers about new user ${fullName}`);
  } catch (err) {
    logger.error(`❌ Error notifying peers: ${err.message}`);
  }
};

module.exports = {
  sendBroadcastNotification,
  sendPersonalNotification,
  notifyPeersOfNewUser,
};