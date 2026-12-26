const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const admin = require("../config/firebase");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const Group = require("../models/Group");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const CallLog = require("../models/CallLog");
const logger = require("../utils/logger");
const { sendPersonalNotification } = require("../utils/notificationHandler");

let io;
let redisClient;
let redisSubClient;
let isClosing = false;
const disconnectTimers = new Map();
const callDisconnectTimers = new Map();

const isConversationParticipant = async (chatId, userId) => {
  if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) return false;
  return Boolean(
    await Conversation.exists({ _id: chatId, participants: userId }),
  );
};

const isGroupMember = async (groupId, userId) => {
  if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) return false;
  return Boolean(await Group.exists({ _id: groupId, members: userId }));
};

const activeCallTimers = new Map();
const MAX_RING_TIME = 60 * 1000;
const MAX_CALL_DURATION = 45 * 60 * 1000;
const CALL_DISCONNECT_GRACE_MS = 15 * 1000;

const cancelCallTimersForChannel = (channelName) => {
  if (!channelName) return;
  for (const [key, callData] of activeCallTimers.entries()) {
    if (
      key.startsWith(`${channelName}_`) ||
      callData.channelName === channelName
    ) {
      if (callData.timer) clearTimeout(callData.timer);
      if (callData.maxDurationTimer) clearTimeout(callData.maxDurationTimer);
      activeCallTimers.delete(key);
    }
  }
};
const CHANNEL_REGEX = /^call_[a-zA-Z0-9_-]{4,58}$/;
const GROUP_CHANNEL_REGEX = /^call_grp_([0-9a-fA-F]{24})_[a-zA-Z0-9_-]{1,25}$/;

const getSocketCount = async (userId) => {
  try {
    if (!io) return 0;
    const sockets = await io.in(userId).fetchSockets();
    return sockets.length;
  } catch (err) {
    logger.error(`Error fetching sockets for ${userId}: ${err.message}`);
    return 0;
  }
};

const initializeSocket = async (server, allowedOrigins = []) => {
  isClosing = false;
  const ioConfig = {
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        logger.warn(`🚫 Blocked Socket CORS request from: ${origin}`);
        return callback(new Error("Not allowed by CORS"));
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingTimeout: 15000,
    pingInterval: 10000,
  };

  io = new Server(server, ioConfig);

  if (process.env.USE_REDIS === "true") {
    logger.info("🔌 Redis Enabled. Attempting to connect...");
    try {
      const pubClient = createClient({
        url: process.env.REDIS_URL || "redis://localhost:6379",
      });
      const subClient = pubClient.duplicate();

      pubClient.on("error", (err) =>
        logger.warn(`Redis Pub Error: ${err.message}`),
      );
      subClient.on("error", (err) =>
        logger.warn(`Redis Sub Error: ${err.message}`),
      );

      await Promise.all([pubClient.connect(), subClient.connect()]);

      io.adapter(createAdapter(pubClient, subClient));
      redisClient = pubClient;
      redisSubClient = subClient;

      logger.info("✅ Redis Connected & Adapter Configured");
    } catch (err) {
      logger.warn("⚠️ Redis Connection Failed (Using Memory): " + err.message);
    }
  }

  io.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.["auth-token"] ||
        socket.handshake.headers?.authorization?.split(" ")[1];

      if (!token) {
        return next(new Error("Authentication error: Token required"));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET, {
        algorithms: ["HS256"],
      });
      if (
        !decoded?._id ||
        !mongoose.Types.ObjectId.isValid(decoded._id) ||
        decoded.type === "refresh"
      ) {
        return next(new Error("Authentication error: Invalid token"));
      }

      const user = await UserAuth.findById(decoded._id).select(
        "_id isVerified tokenVersion",
      );
      if (!user) {
        logger.warn(
          `Blocked socket connection for deleted/invalid user: ${decoded._id}`,
        );
        return next(new Error("Authentication error: User no longer exists"));
      }

      if (user.isVerified === false) {
        return next(new Error("Authentication error: Account pending approval"));
      }

      if ((decoded.tv ?? 0) !== (user.tokenVersion ?? 0)) {
        return next(new Error("Authentication error: Session revoked"));
      }

      socket.userId = user._id.toString();
      return next();
    } catch (err) {
      logger.error(`Socket Auth Error: ${err.message}`);
      return next(new Error("Authentication error: Invalid or Expired Token"));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.userId;
    logger.info(`🔌 Socket Connected: ${socket.id} (User: ${userId})`);

    socket.join(userId);

    // Run async group room hydration & presence update without delaying listener registration
    void (async () => {
      try {
        const userGroups = await Group.find({ members: userId })
          .select("_id")
          .lean();
        if (socket.connected && userGroups && userGroups.length > 0) {
          userGroups.forEach((group) => socket.join(group._id.toString()));
        }
      } catch (err) {
        logger.error(`Error joining group rooms: ${err.message}`);
      }

      if (socket.connected) {
        await handleConnection(socket, userId);
      }
    })();

    // ✅ INSTANT PRESENCE LISTENER: Fired when mobile app is minimized to background
    socket.on("go_offline", async () => {
      const count = await getSocketCount(userId);
      if (count <= 1) {
        await forceOffline(userId);
      }
    });

    // ✅ INSTANT PRESENCE LISTENER: Fired when mobile app is resumed
    socket.on("go_online", async () => {
      await handleConnection(socket, userId);
    });

    socket.on("join_room", async (room, ack) => {
      const safeAck = typeof ack === "function" ? ack : () => {};
      try {
        if (!room || typeof room !== "string") return safeAck({ ok: false });
        const roomId = room.trim();
        if (!roomId || roomId === userId) return safeAck({ ok: false });

        // 1. Conversation or Group ObjectId rooms — strictly verify membership
        if (mongoose.Types.ObjectId.isValid(roomId)) {
          const [inConv, inGroup] = await Promise.all([
            isConversationParticipant(roomId, userId),
            isGroupMember(roomId, userId),
          ]);
          if (inConv || inGroup) {
            socket.join(roomId);
            return safeAck({ ok: true });
          } else {
            logger.warn(
              `🚫 Blocked unauthorized join_room (${roomId}) by user ${userId}`,
            );
            return safeAck({ ok: false });
          }
        }

        // 2. Call channels ("call_...") — require active 1-on-1 CallLog participation or group membership
        if (roomId.startsWith("call_")) {
          if (!CHANNEL_REGEX.test(roomId)) return safeAck({ ok: false });

          const groupMatch = GROUP_CHANNEL_REGEX.exec(roomId);
          if (groupMatch) {
            const inGroup = await isGroupMember(groupMatch[1], userId);
            if (!inGroup) {
              logger.warn(
                `🚫 Blocked unauthorized group call room join (${roomId}) by user ${userId}`,
              );
              return safeAck({ ok: false });
            }
            socket.join(roomId);
            return safeAck({ ok: true });
          }

          const existingCall = await CallLog.findOne({ channelName: roomId })
            .sort({ createdAt: -1 })
            .select("caller receiver status")
            .lean();

          if (existingCall) {
            if (["ended", "missed", "declined"].includes(existingCall.status)) {
              logger.warn(
                `🚫 Blocked join to ended call channel (${roomId}) by user ${userId}`,
              );
              return safeAck({ ok: false });
            }

            const isCallParticipant =
              existingCall.caller.toString() === userId ||
              existingCall.receiver.toString() === userId;
            if (!isCallParticipant) {
              logger.warn(
                `🚫 Blocked unauthorized call channel join (${roomId}) by user ${userId}`,
              );
              return safeAck({ ok: false });
            }
          } else {
            logger.warn(
              `🚫 Blocked join to unknown call channel (${roomId}) by user ${userId}`,
            );
            return safeAck({ ok: false });
          }

          socket.join(roomId);
          return safeAck({ ok: true });
        }
        return safeAck({ ok: false });
      } catch (err) {
        logger.error(`join_room error: ${err.message}`);
        return safeAck({ ok: false });
      }
    });

    socket.on("leave_room", (room) => {
      if (!room || typeof room !== "string") return;
      const roomId = room.trim();
      if (roomId && roomId !== userId) {
        socket.leave(roomId);
      }
    });

    socket.on("join_group_room", async (groupId) => {
      try {
        if (!groupId) return;
        const gid = groupId.toString();
        if (await isGroupMember(gid, userId)) {
          socket.join(gid);
          logger.info(`User ${userId} dynamically joined group room: ${gid}`);
        } else {
          logger.warn(
            `🚫 Blocked unauthorized join_group_room (${gid}) by user ${userId}`,
          );
        }
      } catch (err) {
        logger.error(`join_group_room error: ${err.message}`);
      }
    });

    socket.on("leave_group_room", (groupId) => {
      if (groupId && groupId.toString() !== userId) {
        socket.leave(groupId.toString());
        logger.info(`User ${userId} dynamically left group room: ${groupId}`);
      }
    });

    socket.on("user_connected", async (uid) => {
      if (uid === userId) {
        await handleConnection(socket, userId);
      }
    });

    socket.on("user_logout", async (uid) => {
      if (uid === userId) {
        const count = await getSocketCount(userId);
        if (count <= 1) {
          await forceOffline(userId);
        }
      }
    });

    socket.on("check_user_status", async ({ userId: targetId } = {}) => {
      try {
        if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) return;
        const count = await getSocketCount(targetId);
        const isOnline = count > 0;

        let lastSeen = new Date();
        const userAuth =
          await UserAuth.findById(targetId).select("lastSeen isOnline");

        if (userAuth) {
          lastSeen = userAuth.lastSeen;
          if (!isOnline && userAuth.isOnline) {
            userAuth.isOnline = false;
            await userAuth.save();
          }
        }

        socket.emit("user_status_result", {
          userId: targetId,
          isOnline: isOnline,
          lastSeen: lastSeen,
        });
      } catch (e) {
        logger.error(`Check Status Error: ${e.message}`);
      }
    });

    socket.on("mark_messages_read", async ({ chatId, messageIds } = {}) => {
      try {
        if (!chatId || !mongoose.Types.ObjectId.isValid(chatId)) return;

        const conv = await Conversation.findOne({
          _id: chatId,
          participants: userId,
        })
          .select("isGroup groupId participants")
          .lean();
        if (!conv) return;

        if (conv.isGroup) {
          await Conversation.updateOne(
            { _id: chatId },
            { $set: { [`lastReadBy.${userId}`]: new Date() } },
          );
          io.to(userId).emit("messages_read", {
            conversationId: chatId,
            readerId: userId,
          });
          return;
        }

        if (!Array.isArray(messageIds) || messageIds.length === 0) return;
        const safeIds = messageIds
          .slice(0, 100)
          .filter(
            (id) =>
              typeof id === "string" && mongoose.Types.ObjectId.isValid(id),
          );
        if (safeIds.length === 0) return;

        await Message.updateMany(
          {
            _id: { $in: safeIds },
            conversationId: chatId,
            sender: { $ne: userId },
          },
          { $set: { status: "read", isRead: true } },
        );

        const payload = {
          chatId,
          conversationId: chatId,
          messageIds: safeIds,
          readerId: userId,
        };
        socket.to(chatId).emit("messages_read_update", payload);
        (conv.participants || []).forEach((pId) => {
          io.to(pId.toString()).emit("messages_read", payload);
        });
      } catch (error) {
        logger.error("❌ Error marking messages read:", error);
      }
    });

    socket.on("message_delivered", async ({ messageId, chatId } = {}) => {
      try {
        if (
          !messageId ||
          !chatId ||
          !mongoose.Types.ObjectId.isValid(messageId) ||
          !mongoose.Types.ObjectId.isValid(chatId)
        ) {
          return;
        }
        const conv = await Conversation.findOne({
          _id: chatId,
          participants: userId,
        })
          .select("isGroup")
          .lean();
        if (!conv || conv.isGroup) return;

        const msg = await Message.findOneAndUpdate(
          {
            _id: messageId,
            conversationId: chatId,
            sender: { $ne: userId },
            status: "sent",
          },
          { $set: { status: "delivered" } },
          { new: true },
        );
        if (msg) {
          const payload = {
            messageId: msg._id,
            status: "delivered",
            chatId: msg.conversationId.toString(),
          };
          io.to(msg.conversationId.toString()).emit(
            "message_status_update",
            payload,
          );
          io.to(msg.sender.toString()).emit("message_status_update", payload);
        }
      } catch (error) {
        logger.error("Delivered status error:", error);
      }
    });

    socket.on("typing", async ({ conversationId, groupId } = {}) => {
      if (groupId && (await isGroupMember(groupId, userId))) {
        socket
          .to(groupId)
          .emit("typing_start", { senderId: userId, conversationId });
      } else if (
        conversationId &&
        (await isConversationParticipant(conversationId, userId))
      ) {
        socket
          .to(conversationId)
          .emit("typing_start", { senderId: userId, conversationId });
      }
    });

    socket.on("stop_typing", async ({ conversationId, groupId } = {}) => {
      if (groupId && (await isGroupMember(groupId, userId))) {
        socket
          .to(groupId)
          .emit("typing_stop", { senderId: userId, conversationId });
      } else if (
        conversationId &&
        (await isConversationParticipant(conversationId, userId))
      ) {
        socket
          .to(conversationId)
          .emit("typing_stop", { senderId: userId, conversationId });
      }
    });

    socket.on("add_reaction", async ({ messageId, emoji } = {}) => {
      try {
        if (
          !messageId ||
          !mongoose.Types.ObjectId.isValid(messageId) ||
          !emoji ||
          typeof emoji !== "string" ||
          emoji.length > 32
        ) {
          return;
        }
        const msg = await Message.findById(messageId)
          .select("conversationId reactions")
          .lean();
        if (!msg) return;

        const convId = msg.conversationId.toString();
        if (!(await isConversationParticipant(convId, userId))) return;

        const alreadySame = (msg.reactions || []).some(
          (r) => r.userId === userId && r.emoji === emoji,
        );

        // Atomic remove of any previous reaction by this user
        let updatedMsg = await Message.findByIdAndUpdate(
          messageId,
          { $pull: { reactions: { userId } } },
          { new: true },
        )
          .select("reactions")
          .lean();

        // If toggling to a new emoji, atomically append it without touching other users' reactions
        if (!alreadySame) {
          updatedMsg = await Message.findByIdAndUpdate(
            messageId,
            { $push: { reactions: { userId, emoji } } },
            { new: true },
          )
            .select("reactions")
            .lean();
        }

        const payload = {
          messageId,
          reactions: updatedMsg?.reactions || [],
          conversationId: convId,
        };
        io.to(convId).emit("message_reaction_update", payload);

        const conv = await Conversation.findById(convId)
          .select("isGroup groupId")
          .lean();
        if (conv?.isGroup && conv.groupId) {
          io.to(conv.groupId.toString()).emit(
            "message_reaction_update",
            payload,
          );
        }
      } catch (error) {
        logger.error("Reaction Error:", error);
      }
    });

    socket.on("call_participant_info", (data) => {
      if (
        !data ||
        typeof data !== "object" ||
        typeof data.channelName !== "string"
      ) {
        return;
      }
      const room = data.channelName.trim();
      if (!room.startsWith("call_") || !socket.rooms.has(room)) {
        logger.warn(
          `🚫 Blocked unauthorized call_participant_info for room (${room}) by user ${userId}`,
        );
        return;
      }
      socket.to(room).emit("participant_info", {
        channelName: room,
        userId,
        ...(Number.isInteger(data.uid) ? { uid: data.uid } : {}),
        ...(typeof data.name === "string"
          ? { name: data.name.trim().slice(0, 120) }
          : {}),
        ...(typeof data.avatar === "string"
          ? { avatar: data.avatar.trim().slice(0, 512) }
          : {}),
        ...(typeof data.isMuted === "boolean" ? { isMuted: data.isMuted } : {}),
        ...(typeof data.isVideoOn === "boolean"
          ? { isVideoOn: data.isVideoOn }
          : {}),
      });
    });

    const clearCallTimers = (callData) => {
      if (!callData) return;
      if (callData.timer) clearTimeout(callData.timer);
      if (callData.maxDurationTimer) clearTimeout(callData.maxDurationTimer);
    };

    const forceEndOngoingCall = async (
      callKey,
      channelName,
      callerId,
      receiverId,
      reason,
    ) => {
      try {
        const entry = activeCallTimers.get(callKey);
        const isGroupChannel =
          Boolean(entry?.isGroupCall) || GROUP_CHANNEL_REGEX.test(channelName);
        if (entry) {
          clearCallTimers(entry);
          activeCallTimers.delete(callKey);
        }

        if (isGroupChannel) {
          // Never kick the group host when one invitee times out or disconnects
          if (receiverId) {
            io.to(receiverId).emit("call_ended", {
              channelName,
              callerId,
              reason,
            });
          }
          return;
        }

        if (callerId && receiverId) {
          io.to(receiverId)
            .to(callerId)
            .emit("call_ended", { channelName, reason });
        }

        const ongoingLog = await CallLog.findOne({
          channelName,
          status: { $in: ["initiated", "ringing", "ongoing"] },
        }).sort({ createdAt: -1 });

        if (ongoingLog) {
          const endTime = new Date();
          const finalStatus =
            ongoingLog.status === "ongoing" ? "ended" : "missed";
          const duration =
            ongoingLog.status === "ongoing" && ongoingLog.startTime
              ? Math.max(0, Math.round((endTime - ongoingLog.startTime) / 1000))
              : 0;

          const updatedLog = await CallLog.findOneAndUpdate(
            { _id: ongoingLog._id, status: ongoingLog.status },
            { status: finalStatus, endTime, duration },
            { new: true },
          ).lean();

          if (updatedLog) {
            await _emitEnrichedCallLog(
              io,
              null,
              updatedLog,
              ongoingLog.caller.toString(),
              ongoingLog.receiver.toString(),
            );
          }
        }
      } catch (err) {
        logger.error(
          `Error force-terminating call (${channelName}): ${err.message}`,
        );
      }
    };

    socket.on(
      "initiate_call",
      async ({ targetUserId, channelName, callerData } = {}, ack) => {
        const safeAck = typeof ack === "function" ? ack : () => {};

        if (
          !targetUserId ||
          !mongoose.Types.ObjectId.isValid(targetUserId) ||
          targetUserId.toString() === userId ||
          !channelName ||
          typeof channelName !== "string" ||
          !CHANNEL_REGEX.test(channelName.trim())
        ) {
          return safeAck({ ok: false, reason: "invalid_params" });
        }

        const safeChannel = channelName.trim();
        const safeCallerData =
          callerData && typeof callerData === "object" ? callerData : {};
        const isGroupCall = safeCallerData.isGroupCall === true;
        const rawGroupId = safeCallerData.groupId
          ? String(safeCallerData.groupId).trim()
          : null;

        if (isGroupCall) {
          if (
            !rawGroupId ||
            !mongoose.Types.ObjectId.isValid(rawGroupId) ||
            !safeChannel.startsWith(`call_grp_${rawGroupId}_`)
          ) {
            return safeAck({ ok: false, reason: "invalid_group_channel" });
          }

          const [callerInGroup, targetInGroup] = await Promise.all([
            isGroupMember(rawGroupId, userId),
            isGroupMember(rawGroupId, targetUserId),
          ]);
          if (!callerInGroup || !targetInGroup) {
            logger.warn(
              `🚫 Blocked unauthorized group call invite (${rawGroupId}) from ${userId} to ${targetUserId}`,
            );
            return safeAck({ ok: false, reason: "unauthorized_group" });
          }
        } else if (GROUP_CHANNEL_REGEX.test(safeChannel)) {
          return safeAck({ ok: false, reason: "invalid_channel" });
        }

        let isTargetBusy = false;
        let mutualChannel = null;

        for (const [, callData] of activeCallTimers.entries()) {
          if (!isGroupCall && callData.channelName === safeChannel) {
            return safeAck({ ok: false, reason: "channel_already_used" });
          }
          if (
            callData.caller === targetUserId ||
            callData.receiver === targetUserId
          ) {
            isTargetBusy = true;
            if (
              callData.caller === targetUserId &&
              callData.receiver === userId
            ) {
              mutualChannel = callData.channelName;
            }
          }
        }

        if (mutualChannel && !isGroupCall) {
          logger.info(
            `📞 Collision detected! Merging ${userId} into ${mutualChannel}`,
          );
          socket.emit("call_ended", {
            channelName: safeChannel,
            reason: "collision_merge",
            existingChannel: mutualChannel,
          });
          return safeAck({
            ok: false,
            reason: "collision_merge",
            existingChannel: mutualChannel,
          });
        }

        if (isTargetBusy && !isGroupCall) {
          socket.emit("call_ended", {
            channelName: safeChannel,
            reason: "user_busy",
          });
          return safeAck({ ok: false, reason: "user_busy" });
        }

        let enrichedCallerData = {
          ...safeCallerData,
          ...(rawGroupId ? { groupId: rawGroupId } : {}),
        };

        try {
          const targetUser = await UserAuth.findById(targetUserId).select(
            "_id isVerified +fcmTokens",
          );
          if (!targetUser || targetUser.isVerified === false) {
            return safeAck({ ok: false, reason: "user_not_found" });
          }

          const callerProfile = await UserProfile.findOne({
            userId: userId,
          })
            .select("fullName profilePicture")
            .lean();

          if (callerProfile) {
            enrichedCallerData.callerName =
              callerProfile.fullName || "Alumni User";
            enrichedCallerData.callerAvatar =
              callerProfile.profilePicture || null;
          }

          if (!isGroupCall) {
            const channelExists = await CallLog.exists({
              channelName: safeChannel,
            });
            if (channelExists) {
              return safeAck({ ok: false, reason: "channel_already_used" });
            }

            await CallLog.create({
              caller: userId,
              receiver: targetUserId,
              channelName: safeChannel,
              callType: safeCallerData.isVideoCall ? "video" : "voice",
              status: "initiated",
              callerName: enrichedCallerData.callerName || "",
              callerPic: enrichedCallerData.callerAvatar || "",
            });
          }

          // Acknowledge immediately once CallLog/group checks pass so caller can fetch Agora token
          safeAck({ ok: true, channelName: safeChannel });

          if (
            Array.isArray(targetUser.fcmTokens) &&
            targetUser.fcmTokens.length > 0 &&
            admin.apps &&
            admin.apps.length > 0
          ) {
            const message = {
              data: {
                type: "incoming_call",
                channelName: safeChannel,
                callerId: userId,
                callerName: enrichedCallerData.callerName || "Alumni User",
                isVideoCall: enrichedCallerData.isVideoCall ? "true" : "false",
                isGroupCall: isGroupCall ? "true" : "false",
                ...(rawGroupId ? { groupId: rawGroupId } : {}),
                callerAvatar: enrichedCallerData.callerAvatar
                  ? String(enrichedCallerData.callerAvatar)
                  : "",
              },
              tokens: targetUser.fcmTokens,
              android: { priority: "high" },
              apns: {
                headers: {
                  "apns-priority": "5",
                  "apns-push-type": "background",
                },
                payload: { aps: { "content-available": 1 } },
              },
            };

            admin
              .messaging()
              .sendEachForMulticast(message)
              .then(async (response) => {
                logger.info(
                  `🔔 High-priority call notification sent to ${targetUserId}`,
                );
                if (response.failureCount > 0) {
                  const failedTokens = [];
                  response.responses.forEach((resp, idx) => {
                    if (
                      !resp.success &&
                      (resp.error?.code ===
                        "messaging/invalid-registration-token" ||
                        resp.error?.code ===
                          "messaging/registration-token-not-registered")
                    ) {
                      failedTokens.push(message.tokens[idx]);
                    }
                  });
                  if (failedTokens.length > 0) {
                    await UserAuth.findByIdAndUpdate(targetUserId, {
                      $pullAll: { fcmTokens: failedTokens },
                    });
                  }
                }
              })
              .catch((err) => logger.error("FCM Call Send Error:", err));
          }
        } catch (error) {
          logger.error("Error creating CallLog:", error);
          return safeAck({ ok: false, reason: "server_error" });
        }

        socket.to(targetUserId).emit("incoming_call", {
          callerId: userId,
          channelName: safeChannel,
          callerData: enrichedCallerData,
        });

        const callKey = `${safeChannel}_${targetUserId}`;
        if (activeCallTimers.has(callKey)) {
          clearCallTimers(activeCallTimers.get(callKey));
        }

        const ringTimer = setTimeout(async () => {
          try {
            logger.info(
              `Call Ring Timeout triggered for ${safeChannel} to user ${targetUserId}`,
            );
            if (isGroupCall) {
              io.to(targetUserId).emit("call_ended", {
                channelName: safeChannel,
                callerId: userId,
                reason: "No Answer",
              });
            } else {
              io.to(targetUserId)
                .to(userId)
                .emit("call_ended", {
                  channelName: safeChannel,
                  reason: "No Answer",
                });

              const updatedLog = await CallLog.findOneAndUpdate(
                {
                  channelName: safeChannel,
                  status: { $in: ["initiated", "ringing"] },
                },
                { status: "missed", endTime: new Date() },
                { new: true },
              ).lean();

              if (updatedLog) {
                await _emitEnrichedCallLog(
                  io,
                  socket,
                  updatedLog,
                  userId,
                  targetUserId,
                );
              }
            }
            activeCallTimers.delete(callKey);

            await sendPersonalNotification(targetUserId, "", "", {
              type: "call_ended",
              channelName: safeChannel,
              reason: "No Answer",
            });
          } catch (err) {
            logger.error(`Ring timeout error (${safeChannel}): ${err.message}`);
            activeCallTimers.delete(callKey);
          }
        }, MAX_RING_TIME);

        activeCallTimers.set(callKey, {
          timer: ringTimer,
          caller: userId,
          receiver: targetUserId,
          channelName: safeChannel,
          isGroupCall,
        });
      },
    );

    socket.on("answer_call", async ({ targetUserId, channelName } = {}) => {
      if (!channelName || typeof channelName !== "string") return;
      const safeChannel = channelName.trim();
      if (!CHANNEL_REGEX.test(safeChannel)) return;

      const groupMatch = GROUP_CHANNEL_REGEX.exec(safeChannel);
      const isGroupChannel = Boolean(groupMatch);
      const callKey = `${safeChannel}_${userId}`;
      const existingEntry = activeCallTimers.get(callKey);
      let resolvedCallerId = targetUserId;

      try {
        if (isGroupChannel) {
          if (
            !resolvedCallerId ||
            !mongoose.Types.ObjectId.isValid(resolvedCallerId) ||
            resolvedCallerId.toString() === userId
          ) {
            return;
          }
          // Ignore duplicate answer_call on an already-answered group invite
          if (existingEntry?.answered) return;
          const [answererInGroup, callerInGroup] = await Promise.all([
            isGroupMember(groupMatch[1], userId),
            isGroupMember(groupMatch[1], resolvedCallerId),
          ]);
          if (!answererInGroup || !callerInGroup) return;
        } else {
          // Atomically transition 1-on-1 call from initiated/ringing -> ongoing only once
          const updatedLog = await CallLog.findOneAndUpdate(
            {
              channelName: safeChannel,
              receiver: userId,
              status: { $in: ["initiated", "ringing"] },
            },
            {
              $set: { status: "ongoing", startTime: new Date() },
            },
            { new: true },
          )
            .select("caller receiver status")
            .lean();

          if (!updatedLog) return;
          resolvedCallerId = updatedLog.caller.toString();
        }
      } catch (error) {
        logger.error("Error answering CallLog:", error);
        return;
      }

      if (resolvedCallerId) {
        socket
          .to(resolvedCallerId)
          .emit("call_answered", { channelName: safeChannel });
      }

      clearCallTimers(existingEntry);

      const heartbeatTimer = setTimeout(() => {
        logger.warn(
          `Missed heartbeat for ${safeChannel}. Force terminating stuck call.`,
        );
        forceEndOngoingCall(
          callKey,
          safeChannel,
          resolvedCallerId,
          userId,
          "Connection Lost",
        );
      }, 60000);

      const maxDurationTimer = setTimeout(() => {
        logger.info(
          `Max call duration reached for ${safeChannel}. Ending call.`,
        );
        forceEndOngoingCall(
          callKey,
          safeChannel,
          resolvedCallerId,
          userId,
          "Max Duration Reached",
        );
      }, MAX_CALL_DURATION);

      activeCallTimers.set(callKey, {
        timer: heartbeatTimer,
        maxDurationTimer,
        caller: resolvedCallerId,
        receiver: userId,
        channelName: safeChannel,
        isGroupCall: isGroupChannel,
        answered: true,
      });
    });

    socket.on("call_heartbeat", ({ channelName } = {}) => {
      if (!channelName || typeof channelName !== "string") return;
      const safeChannel = channelName.trim();

      for (const [key, callData] of activeCallTimers.entries()) {
        if (
          key.startsWith(`${safeChannel}_`) &&
          (callData.caller === userId || callData.receiver === userId)
        ) {
          clearTimeout(callData.timer);

          callData.timer = setTimeout(() => {
            logger.warn(
              `Missed heartbeat for ${safeChannel}. Force terminating stuck call.`,
            );
            forceEndOngoingCall(
              key,
              safeChannel,
              callData.caller,
              callData.receiver,
              "Connection Lost",
            );
          }, 60000);
        }
      }
    });

    socket.on("end_call", async ({ targetUserId, channelName } = {}) => {
      if (!channelName || typeof channelName !== "string") return;
      const safeChannel = channelName.trim();
      const isGroupChannel = GROUP_CHANNEL_REGEX.test(safeChannel);
      const targetStr =
        targetUserId && mongoose.Types.ObjectId.isValid(targetUserId)
          ? targetUserId.toString()
          : null;

      let matchedActiveCall = false;
      const cancelledGroupTargets = new Set();

      for (const [key, callData] of activeCallTimers.entries()) {
        if (
          !key.startsWith(`${safeChannel}_`) ||
          (callData.caller !== userId && callData.receiver !== userId)
        ) {
          continue;
        }

        if (isGroupChannel) {
          if (targetStr) {
            if (callData.receiver !== targetStr && callData.caller !== targetStr) {
              continue;
            }
            cancelledGroupTargets.add(targetStr);
          } else if (callData.caller === userId && callData.receiver) {
            cancelledGroupTargets.add(callData.receiver);
          }
        }

        matchedActiveCall = true;
        clearCallTimers(callData);
        activeCallTimers.delete(key);
      }

      try {
        const log = await CallLog.findOne({ channelName: safeChannel }).sort({
          createdAt: -1,
        });
        if (log) {
          const isParticipant =
            log.caller.toString() === userId ||
            log.receiver.toString() === userId;
          if (!isParticipant) return;
          if (["ended", "missed", "declined"].includes(log.status)) return;

          let finalStatus = "ended";
          let duration = 0;

          if (log.status === "initiated" || log.status === "ringing") {
            finalStatus =
              userId.toString() === log.caller.toString()
                ? "missed"
                : "declined";
          } else if (log.status === "ongoing") {
            const endTime = new Date();
            duration = log.startTime
              ? Math.max(0, Math.round((endTime - log.startTime) / 1000))
              : 0;
            finalStatus = "ended";
          }

          const updatedLog = await CallLog.findOneAndUpdate(
            { _id: log._id, status: log.status },
            { status: finalStatus, endTime: new Date(), duration: duration },
            { new: true },
          ).lean();
          if (!updatedLog) return;

          await _emitEnrichedCallLog(
            io,
            socket,
            updatedLog,
            log.caller.toString(),
            log.receiver.toString(),
          );

          const otherParticipant =
            log.caller.toString() === userId
              ? log.receiver.toString()
              : log.caller.toString();

          socket
            .to(otherParticipant)
            .emit("call_ended", { channelName: safeChannel });
          io.to(safeChannel).emit("call_ended", { channelName: safeChannel });

          sendPersonalNotification(otherParticipant, "", "", {
            type: "call_ended",
            channelName: safeChannel,
            reason: "Caller Ended",
          }).catch(() => {});
          return;
        }
      } catch (error) {
        logger.error("Error ending CallLog:", error);
      }

      if (!matchedActiveCall) return;

      const notifyTargets = isGroupChannel
        ? Array.from(cancelledGroupTargets)
        : targetStr
          ? [targetStr]
          : [];

      for (const recipientId of notifyTargets) {
        socket.to(recipientId).emit("call_ended", {
          channelName: safeChannel,
          callerId: userId,
        });
        sendPersonalNotification(recipientId, "", "", {
          type: "call_ended",
          channelName: safeChannel,
          reason: "Caller Ended",
        }).catch(() => {});
      }

      if (!isGroupChannel) {
        io.to(safeChannel).emit("call_ended", { channelName: safeChannel });
      }
    });

    socket.on("reject_call", async ({ targetUserId, channelName, reason } = {}) => {
      if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId))
        return;

      const safeChannel =
        typeof channelName === "string" && CHANNEL_REGEX.test(channelName.trim())
          ? channelName.trim()
          : null;
      const safeReason =
        typeof reason === "string" && reason.trim()
          ? reason.trim().slice(0, 32)
          : "user_busy";

      let activeMatch = null;
      for (const [key, data] of activeCallTimers.entries()) {
        const channelMatches = !safeChannel || data.channelName === safeChannel;
        if (
          data.receiver === userId &&
          data.caller === targetUserId &&
          channelMatches
        ) {
          clearCallTimers(data);
          activeCallTimers.delete(key);
          activeMatch = data;
          break;
        }
      }

      if (!activeMatch) {
        const initiatedLog = await CallLog.findOne({
          caller: targetUserId,
          receiver: userId,
          ...(safeChannel ? { channelName: safeChannel } : {}),
          status: { $in: ["initiated", "ringing"] },
        })
          .sort({ createdAt: -1 })
          .lean();
        if (!initiatedLog) return;
        activeMatch = { channelName: initiatedLog.channelName };
      }

      if (!activeMatch.isGroupCall) {
        io.to(targetUserId).emit("call_rejected", {
          callerId: userId,
          channelName: activeMatch.channelName,
          reason: safeReason,
        });
      }

      try {
        const updatedLog = await CallLog.findOneAndUpdate(
          {
            channelName: activeMatch.channelName,
            status: { $in: ["initiated", "ringing"] },
          },
          { status: "declined", endTime: new Date() },
          { new: true },
        ).lean();

        if (updatedLog) {
          await _emitEnrichedCallLog(
            io,
            socket,
            updatedLog,
            targetUserId,
            userId,
          );
        }

        if (!activeMatch.isGroupCall) {
          await sendPersonalNotification(targetUserId, "", "", {
            type: "call_rejected",
            channelName: activeMatch.channelName,
            reason: safeReason,
          });
        }
      } catch (error) {
        logger.error("Error updating CallLog on busy reject:", error);
      }
    });

    socket.on("disconnect", async () => {
      if (isClosing) return;
      try {
        const remainingSockets = await getSocketCount(userId);
        if (remainingSockets === 0) {
          const hasActiveCall = Array.from(activeCallTimers.values()).some(
            (callData) =>
              callData.caller === userId || callData.receiver === userId,
          );
          if (hasActiveCall) {
            if (callDisconnectTimers.has(userId)) {
              clearTimeout(callDisconnectTimers.get(userId));
            }
            const graceTimer = setTimeout(async () => {
              callDisconnectTimers.delete(userId);
              try {
                const countNow = await getSocketCount(userId);
                if (countNow > 0) return;

                const matchingEntries = [];
                for (const [key, callData] of activeCallTimers.entries()) {
                  if (
                    callData.caller === userId ||
                    callData.receiver === userId
                  ) {
                    matchingEntries.push([key, callData]);
                  }
                }
                for (const [key, callData] of matchingEntries) {
                  if (callData.isGroupCall && callData.caller === userId) {
                    clearCallTimers(callData);
                    activeCallTimers.delete(key);
                    continue;
                  }
                  await forceEndOngoingCall(
                    key,
                    callData.channelName,
                    callData.caller,
                    callData.receiver,
                    "Connection Lost",
                  );
                }
              } catch (graceErr) {
                logger.error(
                  `Disconnect call grace cleanup error: ${graceErr.message}`,
                );
              }
            }, CALL_DISCONNECT_GRACE_MS);
            graceTimer.unref?.();
            callDisconnectTimers.set(userId, graceTimer);
          }
        }
      } catch (err) {
        logger.error(`Disconnect call cleanup error: ${err.message}`);
      }

      await handleDisconnect(socket, userId);
    });
  });

  return io;
};

async function _emitEnrichedCallLog(io, socket, logDoc, callerId, receiverId) {
  try {
    const callerProfile = await UserProfile.findOne({ userId: callerId })
      .select("fullName profilePicture")
      .lean();
    const receiverProfile = await UserProfile.findOne({ userId: receiverId })
      .select("fullName profilePicture")
      .lean();

    const receiverPayload = {
      _id: logDoc._id,
      type:
        logDoc.status === "missed" || logDoc.status === "declined"
          ? "missed"
          : "received",
      callType: logDoc.callType || "voice",
      remoteId: callerId,
      remoteName: callerProfile ? callerProfile.fullName : "Unknown User",
      remotePic: callerProfile ? callerProfile.profilePicture : "",
      status: logDoc.status,
      duration: logDoc.duration,
      createdAt: logDoc.createdAt,
    };
    io.to(receiverId).emit("call_log_generated", { log: receiverPayload });

    const callerPayload = {
      _id: logDoc._id,
      type: "dialed",
      callType: logDoc.callType || "voice",
      remoteId: receiverId,
      remoteName: receiverProfile ? receiverProfile.fullName : "Unknown User",
      remotePic: receiverProfile ? receiverProfile.profilePicture : "",
      status: logDoc.status,
      duration: logDoc.duration,
      createdAt: logDoc.createdAt,
    };
    io.to(callerId).emit("call_log_generated", { log: callerPayload });
  } catch (e) {
    logger.error("Emit Enriched Log Error:", e);
  }
}

const forceOffline = async (userId) => {
  const lastSeen = new Date();
  await UserAuth.findByIdAndUpdate(userId, { isOnline: false, lastSeen });
  if (io) {
    io.emit("user_status_update", { userId, isOnline: false, lastSeen });
  }
};

const handleConnection = async (socket, userId) => {
  if (disconnectTimers.has(userId)) {
    clearTimeout(disconnectTimers.get(userId));
    disconnectTimers.delete(userId);
  }
  if (callDisconnectTimers.has(userId)) {
    clearTimeout(callDisconnectTimers.get(userId));
    callDisconnectTimers.delete(userId);
  }

  const count = await getSocketCount(userId);

  if (count === 1 || count === 0) {
    await UserAuth.findByIdAndUpdate(userId, { isOnline: true }).catch((e) =>
      logger.error(e),
    );
    if (io) {
      io.emit("user_status_update", { userId, isOnline: true });
    }
  }
};

const handleDisconnect = async (socket, userId) => {
  if (isClosing) return;
  if (disconnectTimers.has(userId)) {
    clearTimeout(disconnectTimers.get(userId));
  }

  const timer = setTimeout(async () => {
    try {
      if (isClosing) return;
      const count = await getSocketCount(userId);
      if (count === 0) {
        await forceOffline(userId);
      }
    } catch (err) {
      logger.error(`handleDisconnect error (${userId}): ${err.message}`);
    } finally {
      disconnectTimers.delete(userId);
    }
  }, 3000);

  timer.unref?.();
  disconnectTimers.set(userId, timer);
};

const getIO = () => {
  if (!io) throw new Error("Socket.io not initialized!");
  return io;
};

const clearAllSocketTimers = () => {
  for (const timer of disconnectTimers.values()) clearTimeout(timer);
  disconnectTimers.clear();
  for (const timer of callDisconnectTimers.values()) clearTimeout(timer);
  callDisconnectTimers.clear();
  for (const callData of activeCallTimers.values()) {
    if (callData.timer) clearTimeout(callData.timer);
    if (callData.maxDurationTimer) clearTimeout(callData.maxDurationTimer);
  }
  activeCallTimers.clear();
};

const closeSocket = async () => {
  isClosing = true;
  // Clear in-memory timers BEFORE disconnecting sockets so shutdown doesn't abort live calls
  clearAllSocketTimers();

  if (io) {
    io.disconnectSockets(true);
    await new Promise((resolve) => io.close(() => resolve()));
    io = null;
    logger.info("🛑 Socket.io server closed.");
  }

  // Sweep any timers created by in-flight async handlers before isClosing took effect
  clearAllSocketTimers();

  if (redisClient && redisClient.isOpen) {
    try {
      await redisClient.quit();
      logger.info("🛑 Redis pub client disconnected.");
    } catch (e) {
      logger.warn(`Redis pub quit error: ${e.message}`);
    }
  }
  if (redisSubClient && redisSubClient.isOpen) {
    try {
      await redisSubClient.quit();
      logger.info("🛑 Redis sub client disconnected.");
    } catch (e) {
      logger.warn(`Redis sub quit error: ${e.message}`);
    }
  }
};

module.exports = {
  initializeSocket,
  getIO,
  closeSocket,
  cancelCallTimersForChannel,
};
