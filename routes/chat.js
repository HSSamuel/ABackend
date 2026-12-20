// backend/routes/chat.js
const router = require("express").Router();
const mongoose = require("mongoose");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const Group = require("../models/Group");
const verify = require("./verifyToken");

const cloudinaryConfig = require("../config/cloudinary");
const cloudinary = cloudinaryConfig.cloudinary;
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const { sendPersonalNotification } = require("../utils/notificationHandler");

// ---------------------------------------------------------
// 🛠️ SETUP FILE UPLOAD
// ---------------------------------------------------------
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req, file) => {
    let resourceType = "raw";
    if (file.mimetype.startsWith("image/")) resourceType = "image";
    if (
      file.originalname.match(
        /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|zip|rar|txt|csv)$/i,
      )
    ) {
      resourceType = "raw";
    }

    const hasExtension = file.originalname.includes(".");
    const nameWithoutExt = file.originalname
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9]/g, "_");
    const extension = hasExtension
      ? file.originalname.split(".").pop().toLowerCase()
      : "";

    let publicId = `${nameWithoutExt}-${Date.now()}`;
    if (resourceType === "raw" && extension) {
      publicId += `.${extension}`;
    }

    return {
      folder: "ascon_chat_files",
      resource_type: resourceType,
      public_id: publicId,
      format: resourceType === "raw" ? undefined : file.mimetype.split("/")[1],
    };
  },
});

const ALLOWED_CHAT_EXTENSIONS =
  /\.(jpg|jpeg|png|webp|gif|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip|m4a|mp3|wav|aac|ogg)$/i;

const upload = multer({
  storage: storage,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB max
  fileFilter: (req, file, cb) => {
    const allowedMime =
      file.mimetype.startsWith("image/") ||
      file.mimetype.startsWith("audio/") ||
      file.mimetype === "application/octet-stream" ||
      ALLOWED_CHAT_EXTENSIONS.test(file.originalname);

    const blockedUnsafe =
      /\.(html|htm|svg|js|mjs|cjs|exe|bat|cmd|sh|php|apk)$/i.test(
        file.originalname,
      ) ||
      file.mimetype === "image/svg+xml" ||
      file.mimetype === "text/html";

    if (blockedUnsafe || !allowedMime) {
      return cb(new Error("Unsupported or unsafe file type."));
    }
    cb(null, true);
  },
});

const isParticipant = (conversation, userId) =>
  Boolean(
    conversation &&
      conversation.participants &&
      conversation.participants.some(
        (p) => p.toString() === userId.toString(),
      ),
  );

// ---------------------------------------------------------
// 1. CHECK UNREAD STATUS
// ---------------------------------------------------------
router.get("/unread-status", verify, async (req, res) => {
  try {
    const conversations = await Conversation.find({
      participants: req.user._id,
      deletedFor: { $ne: req.user._id },
    })
      .select("_id")
      .lean();
    const conversationIds = conversations.map((c) => c._id.toString());

    const unreadCount = await Message.countDocuments({
      conversationId: { $in: conversationIds },
      sender: { $ne: req.user._id },
      deletedFor: { $ne: req.user._id },
      isRead: false,
    });

    res.status(200).json({
      hasUnread: unreadCount > 0,
      unreadCount: unreadCount,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 2. GET ALL CONVERSATIONS
// ---------------------------------------------------------
router.get("/", verify, async (req, res) => {
  try {
    const chats = await Conversation.find({
      participants: { $in: [req.user._id] },
      deletedFor: { $ne: req.user._id },
      lastMessage: { $nin: [null, ""] },
    })
      .populate("groupId", "name icon")
      .sort({ updatedAt: -1 })
      .lean();

    const allParticipantIds = new Set();
    chats.forEach((chat) =>
      chat.participants.forEach((pId) => allParticipantIds.add(pId.toString())),
    );

    const profiles = await UserProfile.find({
      userId: { $in: Array.from(allParticipantIds) },
    }).lean();

    const auths = await UserAuth.find({
      _id: { $in: Array.from(allParticipantIds) },
    })
      .select("email isOnline lastSeen")
      .lean();

    const profileMap = {};
    const authMap = {};

    profiles.forEach((p) => (profileMap[p.userId.toString()] = p));
    auths.forEach((a) => (authMap[a._id.toString()] = a));

    const chatIdStrings = chats.map((c) => c._id.toString());
    const currentUserObjId = new mongoose.Types.ObjectId(req.user._id);

    // Batch unread counts and latest message statuses in 2 queries instead of 2N
    const [unreadAgg, lastMsgAgg] = await Promise.all([
      Message.aggregate([
        {
          $match: {
            conversationId: { $in: chatIdStrings },
            sender: { $ne: currentUserObjId },
            deletedFor: { $ne: currentUserObjId },
            isRead: false,
          },
        },
        { $group: { _id: "$conversationId", count: { $sum: 1 } } },
      ]),
      Message.aggregate([
        {
          $match: {
            conversationId: { $in: chatIdStrings },
            deletedFor: { $ne: currentUserObjId },
          },
        },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$conversationId",
            status: { $first: "$status" },
            isRead: { $first: "$isRead" },
          },
        },
      ]),
    ]);

    const unreadMap = {};
    unreadAgg.forEach((u) => {
      unreadMap[u._id.toString()] = u.count;
    });

    const lastMsgMap = {};
    lastMsgAgg.forEach((m) => {
      lastMsgMap[m._id.toString()] = m;
    });

    const enrichedChats = chats.map((chat) => {
      if (chat.isGroup && chat.groupId) {
        chat.groupName = chat.groupId.name;
        chat.groupIcon = chat.groupId.icon;
      }

      const enrichedParticipants = chat.participants.map((pId) => {
        const idStr = pId.toString();
        const profile = profileMap[idStr];
        const auth = authMap[idStr];

        let displayName = "Unknown User";
        if (profile && profile.fullName) displayName = profile.fullName;
        else if (auth && auth.email) displayName = auth.email.split("@")[0];

        return {
          _id: idStr,
          fullName: displayName,
          profilePicture: profile ? profile.profilePicture : "",
          jobTitle: profile ? profile.jobTitle : "",
          isOnline: auth ? Boolean(auth.isOnline) : false,
          lastSeen: auth ? auth.lastSeen : null,
          exists: !!auth,
        };
      });

      const cid = chat._id.toString();
      const lastMsgDoc = lastMsgMap[cid];

      return {
        ...chat,
        participants: enrichedParticipants,
        unreadCount: unreadMap[cid] || 0,
        lastMessageStatus: lastMsgDoc ? lastMsgDoc.status : "sent",
        lastMessageIsRead: lastMsgDoc ? Boolean(lastMsgDoc.isRead) : false,
      };
    });

    res.json({ success: true, data: enrichedChats });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 3. START OR GET CONVERSATION (LAZY CREATION FIX)
// ---------------------------------------------------------
router.post("/start", verify, async (req, res) => {
  const { receiverId, groupId } = req.body;

  if (!receiverId && !groupId) {
    return res.status(400).json({ message: "Missing receiverId or groupId" });
  }

  try {
    let chat;
    if (groupId) {
      chat = await Conversation.findOne({ groupId: groupId });
      if (!chat) {
        const group = await Group.findById(groupId);
        if (!group) return res.status(404).json({ message: "Group not found" });

        const isMember = (group.members || []).some(
          (id) => id.toString() === req.user._id.toString(),
        );
        if (!isMember) {
          return res
            .status(403)
            .json({ message: "You are not a member of this group." });
        }

        chat = new Conversation({
          isGroup: true,
          groupId: groupId,
          groupName: group.name,
          participants: group.members,
        });
        await chat.save();
      } else {
        if (!isParticipant(chat, req.user._id)) {
          const group = await Group.findById(groupId).select("members");
          if (
            group &&
            group.members.some((m) => m.toString() === req.user._id)
          ) {
            chat.participants.push(req.user._id);
            await chat.save();
          } else {
            return res
              .status(403)
              .json({ message: "You are no longer a member of this group." });
          }
        }
      }
    } else {
      chat = await Conversation.findOne({
        isGroup: false,
        participants: { $all: [req.user._id, receiverId], $size: 2 },
      });

      if (!chat) {
        return res.status(200).json({ success: true, data: null });
      }
    }

    const chatObj = chat.toObject ? chat.toObject() : chat;
    res.status(200).json({ success: true, data: chatObj });
  } catch (err) {
    console.error("Chat Start Error:", err);
    res.status(500).json({ message: err.message || "Failed to start chat" });
  }
});

// ---------------------------------------------------------
// 4. BULK DELETE MESSAGES
// ---------------------------------------------------------
router.post("/delete-multiple", verify, async (req, res) => {
  try {
    const { messageIds, deleteForEveryone } = req.body;
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return res.status(400).json({ message: "messageIds array is required." });
    }

    const firstMsg = await Message.findById(messageIds[0]);
    if (!firstMsg)
      return res.status(404).json({ message: "Message not found" });

    const conversation = await Conversation.findById(firstMsg.conversationId);
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized conversation access." });
    }

    let isAdmin = false;
    if (conversation.groupId) {
      const group = await Group.findById(conversation.groupId);
      if (
        group &&
        group.admins &&
        group.admins.some((id) => id.toString() === req.user._id.toString())
      ) {
        isAdmin = true;
      }
    }

    if (deleteForEveryone) {
      const query = {
        _id: { $in: messageIds },
        conversationId: firstMsg.conversationId,
      };
      if (!isAdmin) query.sender = req.user._id;

      await Message.deleteMany(query);

      const latestMsg = await Message.findOne({
        conversationId: firstMsg.conversationId,
      }).sort({ createdAt: -1 });

      let newPreview = "";
      let newSender = null;
      let newTime = conversation.createdAt;

      if (latestMsg) {
        if (latestMsg.type === "image") newPreview = "📷 Image";
        else if (latestMsg.type === "audio") newPreview = "🎤 Voice Note";
        else if (latestMsg.type === "file") newPreview = "📎 Document";
        else newPreview = latestMsg.text;

        newSender = latestMsg.sender;
        newTime = latestMsg.createdAt;
      }

      await Conversation.findByIdAndUpdate(firstMsg.conversationId, {
        lastMessage: newPreview,
        lastMessageSender: newSender,
        lastMessageAt: newTime,
      });

      _emitDeleteEvent(
        req,
        firstMsg.conversationId,
        messageIds,
        true,
        conversation,
      );
    } else {
      await Message.updateMany(
        {
          _id: { $in: messageIds },
          conversationId: firstMsg.conversationId,
        },
        { $addToSet: { deletedFor: req.user._id } },
      );
      _emitDeleteEvent(
        req,
        firstMsg.conversationId,
        messageIds,
        false,
        conversation,
      );
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

async function _emitDeleteEvent(
  req,
  conversationId,
  messageIds,
  isHardDelete,
  conversation,
) {
  if (!conversation || !req.io) return;
  if (!isHardDelete) {
    req.io.to(req.user._id.toString()).emit("messages_deleted_bulk", {
      conversationId,
      messageIds,
      isHardDelete: false,
    });
    return;
  }

  if (conversation.isGroup && conversation.groupId) {
    req.io.to(conversation.groupId.toString()).emit("messages_deleted_bulk", {
      conversationId,
      messageIds,
      isHardDelete: true,
    });
  } else {
    conversation.participants.forEach((userId) => {
      req.io.to(userId.toString()).emit("messages_deleted_bulk", {
        conversationId,
        messageIds,
        isHardDelete: true,
      });
    });
  }
}

// ---------------------------------------------------------
// 5. GET MESSAGES
// ---------------------------------------------------------
router.get("/:conversationId", verify, async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      participants: req.user._id,
    });
    if (!conversation)
      return res
        .status(403)
        .json({ message: "Access denied or conversation not found." });

    const { beforeId } = req.query;
    const limit = 20;
    let query = {
      conversationId: req.params.conversationId,
      deletedFor: { $ne: req.user._id },
    };
    if (beforeId) query._id = { $lt: beforeId };

    const messages = await Message.find(query)
      .populate("replyTo", "text sender type fileUrl")
      .populate("replyTo.sender", "email")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const userIds = new Set();
    messages.forEach((m) => {
      userIds.add(m.sender.toString());
      if (m.replyTo && m.replyTo.sender)
        userIds.add(m.replyTo.sender._id.toString());
    });

    const profiles = await UserProfile.find({
      userId: { $in: Array.from(userIds) },
    }).lean();
    const profileMap = {};
    profiles.forEach((p) => (profileMap[p.userId.toString()] = p));

    const enrichedMessages = messages.map((msg) => {
      const senderProfile = profileMap[msg.sender.toString()];
      const senderName = senderProfile
        ? senderProfile.fullName
        : "Unknown User";
      const senderPic = senderProfile ? senderProfile.profilePicture : "";

      if (msg.replyTo && msg.replyTo.sender) {
        const replyProfile = profileMap[msg.replyTo.sender._id.toString()];
        msg.replyTo.sender.fullName = replyProfile
          ? replyProfile.fullName
          : "User";
      }

      return {
        ...msg,
        sender: {
          _id: msg.sender,
          fullName: senderName,
          profilePicture: senderPic,
        },
      };
    });

    res.status(200).json({ success: true, data: enrichedMessages.reverse() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 6. SEND MESSAGE
// ---------------------------------------------------------
router.post(
  "/message/send",
  verify,
  upload.single("file"),
  async (req, res) => {
    try {
      const { text, type, replyToId, pollId, conversationId, recipientId } =
        req.body;
      let fileUrl = "",
        fileName = "";
      if (req.file) {
        fileUrl = req.file.path;
        fileName = req.file.originalname;
      }

      let activeConvId = conversationId;
      let conversation = null;

      if (
        !activeConvId ||
        activeConvId === "null" ||
        activeConvId === "undefined"
      ) {
        if (!recipientId)
          return res
            .status(400)
            .json({ message: "Recipient ID required to start new chat" });

        conversation = await Conversation.findOne({
          isGroup: false,
          participants: { $all: [req.user._id, recipientId], $size: 2 },
        });

        if (!conversation) {
          conversation = new Conversation({
            participants: [req.user._id, recipientId],
            lastMessage:
              text || (type === "image" ? "Sent an image" : "Sent a file"),
            updatedAt: Date.now(),
          });
          await conversation.save();
        }
        activeConvId = conversation._id;
      } else {
        conversation = await Conversation.findById(activeConvId);
        if (!conversation)
          return res.status(404).json({ message: "Conversation not found" });
      }

      if (conversation.isGroup && conversation.groupId) {
        const group = await Group.findById(conversation.groupId);
        if (
          !group ||
          !group.members.some((m) => m.toString() === req.user._id.toString())
        ) {
          return res.status(403).json({
            message: "You are no longer a participant of this group.",
          });
        }
        if (
          group.members.length !== conversation.participants.length ||
          !conversation.groupName
        ) {
          conversation.participants = group.members;
          conversation.groupName = group.name;
          await conversation.save();
        }
      } else if (!isParticipant(conversation, req.user._id)) {
        return res
          .status(403)
          .json({ message: "You are not a participant in this conversation." });
      }

      const newMessage = new Message({
        conversationId: activeConvId,
        sender: req.user._id,
        text: text || "",
        type: type || "text",
        fileUrl: fileUrl,
        fileName: fileName,
        replyTo: replyToId || null,
        pollId: pollId || null,
        isRead: false,
      });

      const savedMessage = await newMessage.save();

      const senderProfile = await UserProfile.findOne({ userId: req.user._id });
      const senderName = senderProfile
        ? senderProfile.fullName
        : "Unknown User";
      const senderPic = senderProfile ? senderProfile.profilePicture : "";

      const messageObj = savedMessage.toObject();
      messageObj.sender = {
        _id: req.user._id,
        fullName: senderName,
        profilePicture: senderPic,
      };

      let lastMessagePreview = text;
      if (type === "image") lastMessagePreview = "📷 Sent an image";
      if (type === "audio") lastMessagePreview = "🎤 Sent a voice note";
      if (type === "file") lastMessagePreview = "📎 Sent a document";
      if (type === "poll") lastMessagePreview = "📊 Created a poll";

      await Conversation.findByIdAndUpdate(activeConvId, {
        lastMessage: lastMessagePreview,
        lastMessageSender: req.user._id,
        lastMessageAt: Date.now(),
        deletedFor: [],
      });

      if (conversation.isGroup && conversation.groupId) {
        req.io.to(conversation.groupId.toString()).emit("new_message", {
          message: messageObj,
          conversationId: conversation._id,
        });

        conversation.participants.forEach(async (participantId) => {
          if (participantId.toString() === req.user._id) return;
          try {
            await sendPersonalNotification(
              participantId.toString(),
              conversation.groupName || "Group Chat",
              `${senderName}: ${lastMessagePreview}`,
              {
                type: "chat_message",
                conversationId: conversation._id.toString(),
                senderId: req.user._id.toString(),
                isGroup: "true",
                groupId: conversation.groupId.toString(),
                groupName: conversation.groupName,
                senderName: senderName,
                profilePicture: senderPic,
                messageId: savedMessage._id.toString(), // ✅ ADDED
              },
            );
          } catch (e) {}
        });
      } else {
        conversation.participants.forEach(async (participantId) => {
          if (participantId.toString() === req.user._id) return;
          req.io.to(participantId.toString()).emit("new_message", {
            message: messageObj,
            conversationId: conversation._id,
          });
          try {
            await sendPersonalNotification(
              participantId.toString(),
              senderName,
              lastMessagePreview,
              {
                type: "chat_message",
                conversationId: conversation._id.toString(),
                senderId: req.user._id.toString(),
                isGroup: "false",
                senderName: senderName,
                profilePicture: senderPic,
                messageId: savedMessage._id.toString(), // ✅ ADDED
              },
            );
          } catch (e) {}
        });
      }

      res.status(200).json({ ...messageObj, newConversationId: activeConvId });
    } catch (err) {
      console.error("Send Message Error:", err);
      res.status(500).json({ message: err.message });
    }
  },
);

// ---------------------------------------------------------
// 7. REST API REPLY ENDPOINT (For Background Notifications)
// ---------------------------------------------------------
router.post("/reply", verify, async (req, res) => {
  try {
    const { conversationId, receiverId, message } = req.body;
    const senderId = req.user._id;

    if (!conversationId || !message) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    if (conversation.isGroup && conversation.groupId) {
      const group = await Group.findById(conversation.groupId).select(
        "members name",
      );
      if (
        !group ||
        !group.members.some((m) => m.toString() === senderId.toString())
      ) {
        return res
          .status(403)
          .json({ message: "You are no longer a participant of this group." });
      }
      if (!conversation.groupName) conversation.groupName = group.name;
    } else if (!isParticipant(conversation, senderId)) {
      return res
        .status(403)
        .json({ message: "You are not a participant in this conversation." });
    }

    const newMessage = new Message({
      conversationId,
      sender: senderId,
      text: message,
      type: "text",
      isRead: false,
    });

    const savedMessage = await newMessage.save();

    // Profile Enrichment
    const senderProfile = await UserProfile.findOne({ userId: senderId });
    const senderName = senderProfile ? senderProfile.fullName : "Unknown User";
    const senderPic = senderProfile ? senderProfile.profilePicture : "";

    const messageObj = savedMessage.toObject();
    messageObj.sender = {
      _id: senderId,
      fullName: senderName,
      profilePicture: senderPic,
    };

    // Update Conversation
    await Conversation.findByIdAndUpdate(conversationId, {
      lastMessage: message,
      lastMessageSender: senderId,
      lastMessageAt: Date.now(),
    });

    // Socket Emission and Notification
    if (conversation.isGroup && conversation.groupId) {
      req.io.to(conversation.groupId.toString()).emit("new_message", {
        message: messageObj,
        conversationId: conversation._id,
      });

      conversation.participants.forEach(async (participantId) => {
        if (participantId.toString() === senderId.toString()) return;
        try {
          await sendPersonalNotification(
            participantId.toString(),
            conversation.groupName || "Group Chat",
            `${senderName}: ${message}`,
            {
              type: "chat_message",
              conversationId: conversation._id.toString(),
              senderId: senderId.toString(),
              isGroup: "true",
              groupId: conversation.groupId.toString(),
              groupName: conversation.groupName,
              senderName: senderName,
              profilePicture: senderPic,
              messageId: savedMessage._id.toString(), // ✅ ADDED
            },
          );
        } catch (e) {}
      });
    } else {
      conversation.participants.forEach(async (participantId) => {
        if (participantId.toString() === senderId.toString()) return;
        req.io.to(participantId.toString()).emit("new_message", {
          message: messageObj,
          conversationId: conversation._id,
        });
        try {
          await sendPersonalNotification(
            participantId.toString(),
            senderName,
            message,
            {
              type: "chat_message",
              conversationId: conversation._id.toString(),
              senderId: senderId.toString(),
              isGroup: "false",
              senderName: senderName,
              profilePicture: senderPic,
              messageId: savedMessage._id.toString(), // ✅ ADDED
            },
          );
        } catch (e) {}
      });
    }

    res.status(200).json({ success: true, message: messageObj });
  } catch (err) {
    console.error("Direct Reply Error:", err);
    res.status(500).json({ message: "Failed to send reply" });
  }
});

// ---------------------------------------------------------
// 8. READ RECEIPT
// ---------------------------------------------------------
router.put("/read/:conversationId", verify, async (req, res) => {
  try {
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation) return res.status(404).json({ message: "Not found" });
    if (!isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await Message.updateMany(
      {
        conversationId: req.params.conversationId,
        sender: { $ne: req.user._id },
        isRead: false,
      },
      { $set: { isRead: true, status: "read" } },
    );

    if (req.io) {
      if (conversation.isGroup && conversation.groupId) {
        req.io.to(conversation.groupId.toString()).emit("messages_read", {
          conversationId: req.params.conversationId,
          readerId: req.user._id,
        });
      } else {
        conversation.participants.forEach((pId) => {
          if (pId.toString() !== req.user._id.toString()) {
            req.io.to(pId.toString()).emit("messages_read", {
              conversationId: req.params.conversationId,
              readerId: req.user._id,
            });
          }
        });
      }
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 9. DELETE CONVERSATION (Soft Delete Per User)
// ---------------------------------------------------------
router.delete("/conversation/:conversationId", verify, async (req, res) => {
  try {
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation)
      return res.status(404).json({ message: "Conversation not found." });

    if (!isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await Promise.all([
      Conversation.findByIdAndUpdate(req.params.conversationId, {
        $addToSet: { deletedFor: req.user._id },
      }),
      Message.updateMany(
        { conversationId: req.params.conversationId },
        { $addToSet: { deletedFor: req.user._id } },
      ),
    ]);

    res.status(200).json({ message: "Conversation removed from your list." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 10. EDIT & DELETE MESSAGE
// ---------------------------------------------------------
router.put("/message/:id", verify, async (req, res) => {
  try {
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });
    if (msg.sender.toString() !== req.user._id.toString())
      return res.status(403).json({ message: "Unauthorized" });
    if (typeof req.body.text !== "string" || !req.body.text.trim()) {
      return res.status(400).json({ message: "Message text cannot be empty." });
    }
    msg.text = req.body.text;
    msg.isEdited = true;
    await msg.save();
    res.status(200).json(msg);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.delete("/message/:id", verify, async (req, res) => {
  try {
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });

    const conversation = await Conversation.findById(msg.conversationId);
    const isSender = msg.sender.toString() === req.user._id.toString();

    let isGroupAdmin = false;
    if (conversation && conversation.groupId) {
      const group = await Group.findById(conversation.groupId).select("admins");
      if (
        group &&
        group.admins &&
        group.admins.some((id) => id.toString() === req.user._id.toString())
      ) {
        isGroupAdmin = true;
      }
    }

    if (!isSender && !isGroupAdmin) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await Message.findByIdAndDelete(req.params.id);

    _emitDeleteEvent(req, msg.conversationId, [msg._id], true, conversation);
    res.status(200).json({ message: "Deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 11. MARK MESSAGE DELIVERED (Background Push Receipt)
// ---------------------------------------------------------
router.put("/message/:id/delivered", verify, async (req, res) => {
  try {
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });

    const conversation = await Conversation.findById(msg.conversationId);
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }
    if (msg.sender.toString() === req.user._id.toString()) {
      return res.status(200).json({ success: true });
    }

    if (msg.status === "sent") {
      msg.status = "delivered";
      await msg.save();

      if (req.io) {
        const payload = {
          messageId: msg._id,
          status: "delivered",
          chatId: msg.conversationId.toString(),
        };
        req.io.to(msg.conversationId.toString()).emit(
          "message_status_update",
          payload,
        );
        req.io.to(msg.sender.toString()).emit("message_status_update", payload);
      }
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
