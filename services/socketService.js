const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const admin = require("firebase-admin");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const Group = require("../models/Group");
const Message = require("../models/Message");
const CallLog = require("../models/CallLog");
const logger = require("../utils/logger");
const { sendPersonalNotification } = require("../utils/notificationHandler");

let io;
let redisClient;
const disconnectTimers = new Map();

const activeCallTimers = new Map();
const MAX_RING_TIME = 60 * 1000;
const MAX_CALL_DURATION = 45 * 60 * 1000;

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

const initializeSocket = async (server) => {
  const ioConfig = {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
      credentials: true,
    },
    // ✅ PRESENCE SYNC UPGRADE: Aggressive Ghost Connection Purging
    // Pings the client every 5 seconds. If no response in 10 seconds, it kills the socket instantly.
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

      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      const user = await UserAuth.findById(decoded._id).select("_id");
      if (!user) {
        logger.warn(
          `Blocked socket connection for deleted/invalid user: ${decoded._id}`,
        );
        return next(new Error("Authentication error: User no longer exists"));
      }

      socket.userId = decoded._id.toString();
      return next();
    } catch (err) {
      logger.error(`Socket Auth Error: ${err.message}`);
      return next(new Error("Authentication error: Invalid or Expired Token"));
    }
  });

  io.on("connection", async (socket) => {
    const userId = socket.userId;
    logger.info(`🔌 Socket Connected: ${socket.id} (User: ${userId})`);

    socket.join(userId);
    try {
      const userGroups = await Group.find({ members: userId }).select("_id");
      if (userGroups && userGroups.length > 0) {
        userGroups.forEach((group) => socket.join(group._id.toString()));
      }
    } catch (err) {
      logger.error(`Error joining group rooms: ${err.message}`);
    }

    await handleConnection(socket, userId);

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

    socket.on("join_room", (room) => socket.join(room));
    socket.on("leave_room", (room) => socket.leave(room));

    socket.on("join_group_room", (groupId) => {
      if (groupId) {
        socket.join(groupId.toString());
        logger.info(`User ${userId} dynamically joined group room: ${groupId}`);
      }
    });

    socket.on("leave_group_room", (groupId) => {
      if (groupId) {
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
        await forceOffline(userId);
      }
    });

    socket.on("check_user_status", async ({ userId: targetId }) => {
      try {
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

    socket.on(
      "mark_messages_read",
      async ({ chatId, messageIds, userId: readerId }) => {
        try {
          if (!messageIds || messageIds.length === 0) return;
          await Message.updateMany(
            { _id: { $in: messageIds }, conversationId: chatId },
            { $set: { status: "read", isRead: true } },
          );
          socket
            .to(chatId)
            .emit("messages_read_update", { chatId, messageIds, readerId });
        } catch (error) {
          logger.error("❌ Error marking messages read:", error);
        }
      },
    );

    socket.on("message_delivered", async ({ messageId, chatId }) => {
      try {
        const msg = await Message.findByIdAndUpdate(
          messageId,
          { status: "delivered" },
          { new: true },
        );
        if (msg) {
          io.to(chatId).emit("message_status_update", {
            messageId,
            status: "delivered",
            chatId,
          });
        }
      } catch (error) {
        logger.error("Delivered status error:", error);
      }
    });

    socket.on("typing", ({ receiverId, conversationId, groupId }) => {
      if (groupId) {
        socket
          .to(groupId)
          .emit("typing_start", { senderId: userId, conversationId });
      } else if (conversationId) {
        socket
          .to(conversationId)
          .emit("typing_start", { senderId: userId, conversationId });
      }
    });

    socket.on("stop_typing", ({ receiverId, conversationId, groupId }) => {
      if (groupId) {
        socket
          .to(groupId)
          .emit("typing_stop", { senderId: userId, conversationId });
      } else if (conversationId) {
        socket
          .to(conversationId)
          .emit("typing_stop", { senderId: userId, conversationId });
      }
    });

    socket.on("add_reaction", async ({ messageId, chatId, emoji }) => {
      try {
        const msg = await Message.findById(messageId);
        if (!msg) return;

        const existingIndex = msg.reactions.findIndex(
          (r) => r.userId === userId && r.emoji === emoji,
        );

        if (existingIndex > -1) {
          msg.reactions.splice(existingIndex, 1);
        } else {
          msg.reactions = msg.reactions.filter((r) => r.userId !== userId);
          msg.reactions.push({ userId, emoji });
        }

        await msg.save();

        io.to(chatId).emit("message_reaction_update", {
          messageId,
          reactions: msg.reactions,
          conversationId: chatId,
        });
      } catch (error) {
        logger.error("Reaction Error:", error);
      }
    });

    socket.on("call_participant_info", (data) => {
      socket.to(data.channelName).emit("participant_info", data);
    });

    socket.on(
      "initiate_call",
      async ({ targetUserId, channelName, callerData }) => {
        let isTargetBusy = false;
        let mutualChannel = null;

        for (const [key, callData] of activeCallTimers.entries()) {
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

        if (mutualChannel && !callerData.isGroupCall) {
          logger.info(
            `📞 Collision detected! Merging ${userId} into ${mutualChannel}`,
          );
          socket.emit("call_ended", {
            channelName: channelName,
            reason: "collision_merge",
            existingChannel: mutualChannel,
          });
          return;
        }

        if (isTargetBusy && !callerData.isGroupCall) {
          socket.emit("call_ended", { channelName, reason: "user_busy" });
          return;
        }

        let enrichedCallerData = { ...callerData };

        try {
          const callerProfile = await UserProfile.findOne({
            userId: userId,
          }).select("fullName profilePicture");

          if (callerProfile) {
            enrichedCallerData.callerName =
              callerProfile.fullName || "Alumni User";
            enrichedCallerData.callerAvatar =
              callerProfile.profilePicture || null;
          }

          if (!callerData.isGroupCall) {
            await CallLog.create({
              caller: userId,
              receiver: targetUserId,
              channelName: channelName,
              callType: callerData.isVideoCall ? "video" : "voice",
              status: "initiated",
            });
          }

          const targetUser = await UserAuth.findById(targetUserId);
          if (
            targetUser &&
            targetUser.fcmTokens &&
            targetUser.fcmTokens.length > 0
          ) {
            const message = {
              data: {
                type: "incoming_call",
                channelName: channelName,
                callerId: userId,
                callerName: enrichedCallerData.callerName,
                isVideoCall: enrichedCallerData.isVideoCall ? "true" : "false",
                callerAvatar: enrichedCallerData.callerAvatar
                  ? String(enrichedCallerData.callerAvatar)
                  : "",
              },
              tokens: targetUser.fcmTokens,
              android: { priority: "high" },
              apns: { headers: { "apns-priority": "10" } },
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
                      (resp.error.code ===
                        "messaging/invalid-registration-token" ||
                        resp.error.code ===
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
        }

        socket.to(targetUserId).emit("incoming_call", {
          callerId: userId,
          channelName,
          callerData: enrichedCallerData,
        });

        const callKey = `${channelName}_${targetUserId}`;

        const ringTimer = setTimeout(async () => {
          logger.info(
            `Call Ring Timeout triggered for ${channelName} to user ${targetUserId}`,
          );
          io.to(targetUserId)
            .to(userId)
            .emit("call_ended", { channelName, reason: "No Answer" });

          const updatedLog = await CallLog.findOneAndUpdate(
            { channelName: channelName, status: "initiated" },
            { status: "missed", endTime: new Date() },
            { new: true },
          ).lean();

          if (updatedLog) {
            _emitEnrichedCallLog(io, socket, updatedLog, userId, targetUserId);
          }
          activeCallTimers.delete(callKey);

          sendPersonalNotification(targetUserId, "", "", {
            type: "call_ended",
            channelName: channelName,
            reason: "No Answer",
          });
        }, MAX_RING_TIME);

        activeCallTimers.set(callKey, {
          timer: ringTimer,
          caller: userId,
          receiver: targetUserId,
          channelName: channelName,
        });
      },
    );

    socket.on("answer_call", async ({ targetUserId, channelName }) => {
      try {
        await CallLog.findOneAndUpdate(
          { channelName: channelName },
          { status: "ongoing", startTime: new Date() },
        );
      } catch (error) {
        logger.error("Error answering CallLog:", error);
      }

      socket.to(targetUserId).emit("call_answered", { channelName });

      const callKey = `${channelName}_${userId}`;
      const callData = activeCallTimers.get(callKey);
      if (callData) clearTimeout(callData.timer);

      const heartbeatTimer = setTimeout(async () => {
        logger.warn(
          `Missed heartbeat for ${channelName}. Force terminating stuck call.`,
        );

        io.to(targetUserId)
          .to(userId)
          .emit("call_ended", { channelName, reason: "Connection Lost" });

        const updatedLog = await CallLog.findOneAndUpdate(
          { channelName: channelName, status: "ongoing" },
          { status: "ended", endTime: new Date() },
          { new: true },
        ).lean();

        if (updatedLog) {
          _emitEnrichedCallLog(io, socket, updatedLog, targetUserId, userId);
        }
        activeCallTimers.delete(callKey);
      }, 60000);

      activeCallTimers.set(callKey, {
        timer: heartbeatTimer,
        caller: targetUserId,
        receiver: userId,
        channelName: channelName,
      });
    });

    socket.on("call_heartbeat", ({ channelName }) => {
      for (const [key, callData] of activeCallTimers.entries()) {
        if (
          key.startsWith(`${channelName}_`) &&
          (callData.caller === userId || callData.receiver === userId)
        ) {
          clearTimeout(callData.timer);

          const newTimer = setTimeout(async () => {
            logger.warn(
              `Missed heartbeat for ${channelName}. Force terminating stuck call.`,
            );
            io.to(callData.receiver)
              .to(callData.caller)
              .emit("call_ended", { channelName, reason: "Connection Lost" });

            const updatedLog = await CallLog.findOneAndUpdate(
              { channelName: channelName, status: "ongoing" },
              { status: "ended", endTime: new Date() },
              { new: true },
            ).lean();

            if (updatedLog) {
              _emitEnrichedCallLog(
                io,
                null,
                updatedLog,
                callData.caller,
                callData.receiver,
              );
            }
            activeCallTimers.delete(key);
          }, 60000);

          callData.timer = newTimer;
        }
      }
    });

    socket.on("end_call", async ({ targetUserId, channelName }) => {
      for (const [key, callData] of activeCallTimers.entries()) {
        if (
          key.startsWith(`${channelName}_`) &&
          (callData.caller === userId || callData.receiver === userId)
        ) {
          clearTimeout(callData.timer);
          activeCallTimers.delete(key);
        }
      }

      try {
        const log = await CallLog.findOne({ channelName: channelName });
        if (log) {
          let finalStatus = "ended";
          let duration = 0;

          if (log.status === "initiated") {
            finalStatus =
              userId.toString() === log.caller.toString()
                ? "missed"
                : "declined";
          } else if (log.status === "ongoing") {
            const endTime = new Date();
            duration = Math.round((endTime - log.startTime) / 1000);
            finalStatus = "ended";
          }

          const updatedLog = await CallLog.findByIdAndUpdate(
            log._id,
            { status: finalStatus, endTime: new Date(), duration: duration },
            { new: true },
          ).lean();

          if (updatedLog) {
            _emitEnrichedCallLog(
              io,
              socket,
              updatedLog,
              log.caller.toString(),
              log.receiver.toString(),
            );
          }
        }
      } catch (error) {
        logger.error("Error ending CallLog:", error);
      }

      // ✅ ADDED: Aggressively broadcast the end signal to both the personal room and the call channel
      if (targetUserId) {
        socket.to(targetUserId).emit("call_ended", { channelName });
      }
      io.to(channelName).emit("call_ended", { channelName });

      sendPersonalNotification(targetUserId, "", "", {
        type: "call_ended",
        channelName: channelName,
        reason: "Caller Ended",
      });
    });

    socket.on("reject_call", async ({ targetUserId, reason }) => {
      if (targetUserId) {
        io.to(targetUserId).emit("call_rejected", {
          callerId: userId,
          reason: reason || "user_busy",
        });

        for (const [key, data] of activeCallTimers.entries()) {
          if (data.receiver === userId && data.caller === targetUserId) {
            clearTimeout(data.timer);
            activeCallTimers.delete(key);

            try {
              const updatedLog = await CallLog.findOneAndUpdate(
                { channelName: data.channelName, status: "initiated" },
                { status: "declined", endTime: new Date() },
                { new: true },
              ).lean();

              if (updatedLog) {
                _emitEnrichedCallLog(
                  io,
                  socket,
                  updatedLog,
                  targetUserId,
                  userId,
                );
              }

              sendPersonalNotification(targetUserId, "", "", {
                type: "call_rejected",
                channelName: data.channelName,
                reason: reason || "user_busy",
              });
            } catch (error) {
              logger.error("Error updating CallLog on busy reject:", error);
            }
            break;
          }
        }
      }
    });

    socket.on("disconnect", async () => {
      for (const [key, callData] of activeCallTimers.entries()) {
        if (callData.caller === userId || callData.receiver === userId) {
          clearTimeout(callData.timer);

          const otherUser =
            callData.caller === userId ? callData.receiver : callData.caller;
          io.to(otherUser).emit("call_ended", {
            channelName: callData.channelName,
            reason: "Connection Lost",
          });

          activeCallTimers.delete(key);
        }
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
      type: logDoc.status === "missed" ? "missed" : "received",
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
  const timer = setTimeout(async () => {
    const count = await getSocketCount(userId);

    if (count === 0) {
      await forceOffline(userId);
    }
    // Clean up map to prevent memory leaks over time
    disconnectTimers.delete(userId);
  }, 3000);

  disconnectTimers.set(userId, timer);
};

const getIO = () => {
  if (!io) throw new Error("Socket.io not initialized!");
  return io;
};

const closeSocket = async () => {
  if (io) {
    io.close();
    logger.info("🛑 Socket.io server closed.");
  }
  if (redisClient && redisClient.isOpen) {
    await redisClient.quit();
    logger.info("🛑 Redis client disconnected.");
  }
};

module.exports = { initializeSocket, getIO, closeSocket };
