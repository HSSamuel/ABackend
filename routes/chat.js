const router = require("express").Router();
const crypto = require("crypto");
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
const { sendToUsers } = require("../utils/notificationHandler");
const AppError = require("../utils/AppError");
const { sanitizeBody } = require("../utils/sanitize");

const SAFE_IMAGE_FORMATS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);

// ---------------------------------------------------------
// 🛠️ SETUP FILE UPLOAD
// ---------------------------------------------------------
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req, file) => {
    const isImage =
      file.mimetype.startsWith("image/") &&
      /\.(jpg|jpeg|png|webp|gif)$/i.test(file.originalname);
    const resourceType = isImage ? "image" : "raw";

    const hasExtension = file.originalname.includes(".");
    const nameWithoutExt = file.originalname
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9]/g, "_");
    const extension = hasExtension
      ? file.originalname.split(".").pop().toLowerCase()
      : "";

    let publicId = `${nameWithoutExt}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    if (resourceType === "raw" && extension) {
      publicId += `.${extension}`;
    }

    const rawSubType = (file.mimetype.split("/")[1] || "").toLowerCase();
    const safeFormat =
      resourceType === "image" && SAFE_IMAGE_FORMATS.has(rawSubType)
        ? rawSubType
        : undefined;

    return {
      folder: "ascon_chat_files",
      resource_type: resourceType,
      public_id: publicId,
      format: safeFormat,
    };
  },
});

const ALLOWED_CHAT_EXTENSIONS =
  /\.(jpg|jpeg|png|webp|gif|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip|m4a|mp3|wav|aac|ogg)$/i;

const upload = multer({
  storage: storage,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB max
  fileFilter: (req, file, cb) => {
    const hasAllowedExt = ALLOWED_CHAT_EXTENSIONS.test(file.originalname || "");
    const blockedUnsafe =
      /\.(html|htm|svg|xml|xhtml|js|mjs|cjs|exe|bat|cmd|sh|ps1|vbs|jar|php|apk)$/i.test(
        file.originalname || "",
      ) ||
      file.mimetype === "image/svg+xml" ||
      file.mimetype === "text/html" ||
      file.mimetype === "application/javascript";

    if (blockedUnsafe || !hasAllowedExt) {
      return cb(new AppError("Unsupported or unsafe file type.", 400));
    }
    cb(null, true);
  },
});

const VALID_MESSAGE_TYPES = new Set(["text", "image", "audio", "file"]);

const buildDmKey = (idA, idB) =>
  [idA.toString(), idB.toString()].sort().join("_");

const getLastReadDate = (lastReadBy, userIdStr) => {
  if (!lastReadBy) return null;
  const raw =
    typeof lastReadBy.get === "function"
      ? lastReadBy.get(userIdStr)
      : lastReadBy[userIdStr];
  if (!raw) return null;
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? null : dt;
};

const refreshConversationPreview = async (conversationId, fallbackTime) => {
  const latestMsg = await Message.findOne({
    conversationId: conversationId.toString(),
  }).sort({ _id: -1 });

  let newPreview = "";
  let newSender = null;
  let newTime = fallbackTime || new Date();

  if (latestMsg) {
    if (latestMsg.type === "image") newPreview = "Sent an image";
    else if (latestMsg.type === "audio") newPreview = "Sent a voice note";
    else if (latestMsg.type === "file") newPreview = "Sent a document";
    else newPreview = latestMsg.text;

    newSender = latestMsg.sender;
    newTime = latestMsg.createdAt;
  }

  await Conversation.findByIdAndUpdate(conversationId, {
    lastMessage: newPreview,
    lastMessageSender: newSender,
    lastMessageAt: newTime,
  });
};

const cleanupChatUpload = async (file) => {
  if (!file || !file.filename) return;
  const isImage =
    Boolean(file.mimetype && file.mimetype.startsWith("image/")) &&
    /\.(jpg|jpeg|png|webp|gif)$/i.test(file.originalname || "");
  const resourceType = isImage ? "image" : "raw";
  try {
    await cloudinary.uploader.destroy(file.filename, {
      resource_type: resourceType,
    });
  } catch (err) {
    console.error("Failed to cleanup chat upload:", err.message);
  }
};

const cleanupChatMessageFiles = async (messages) => {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const tasks = [];
  for (const m of messages) {
    if (!m || typeof m.fileUrl !== "string" || !m.fileUrl) continue;
    const isImage = m.type === "image";
    const pattern = isImage
      ? /\/(ascon_chat_files\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/
      : /\/(ascon_chat_files\/[^?#]+)(?:[?#]|$)/;
    const match = m.fileUrl.match(pattern);
    if (match) {
      tasks.push(
        cloudinary.uploader.destroy(decodeURIComponent(match[1]), {
          resource_type: isImage ? "image" : "raw",
        }),
      );
    }
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
};

const haveSameMembers = (listA = [], listB = []) => {
  if (listA.length !== listB.length) return false;
  const setA = new Set(listA.map((id) => id.toString()));
  return listB.every((id) => setA.has(id.toString()));
};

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
    const userIdStr = req.user._id.toString();
    const [conversations, currentAuth] = await Promise.all([
      Conversation.find({
        participants: req.user._id,
        deletedFor: { $ne: req.user._id },
      })
        .select(`_id isGroup lastReadBy.${userIdStr}`)
        .lean(),
      UserAuth.findById(req.user._id).select("createdAt").lean(),
    ]);

    if (conversations.length === 0) {
      return res.status(200).json({ hasUnread: false, unreadCount: 0 });
    }

    const accountCreatedAt = currentAuth?.createdAt
      ? new Date(currentAuth.createdAt)
      : null;
    const dmIds = [];
    const orBranches = [];

    for (const conv of conversations) {
      const cid = conv._id.toString();
      if (conv.isGroup) {
        const lastRead =
          getLastReadDate(conv.lastReadBy, userIdStr) || accountCreatedAt;
        orBranches.push(
          lastRead
            ? { conversationId: cid, createdAt: { $gt: lastRead } }
            : { conversationId: cid },
        );
      } else {
        dmIds.push(cid);
      }
    }

    if (dmIds.length > 0) {
      orBranches.push({ conversationId: { $in: dmIds }, isRead: false });
    }

    const unreadCount =
      orBranches.length === 0
        ? 0
        : await Message.countDocuments({
            sender: { $ne: req.user._id },
            deletedFor: { $ne: req.user._id },
            $or: orBranches,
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
    const userIdStr = req.user._id.toString();
    const [rawChats, currentAuth] = await Promise.all([
      Conversation.find({
        participants: { $in: [req.user._id] },
        deletedFor: { $ne: req.user._id },
        lastMessage: { $nin: [null, ""] },
      })
        .select(
          `participants lastMessage lastMessageSender lastMessageAt isGroup groupName groupAdmin groupId createdAt updatedAt lastReadBy.${userIdStr}`,
        )
        .populate("groupId", "name icon")
        .sort({ lastMessageAt: -1 })
        .lean(),
      UserAuth.findById(req.user._id).select("createdAt").lean(),
    ]);

    // Deduplicate legacy 1-on-1 DMs by peer ID (keeping newest) and exclude self-only chats
    const seenDmPeers = new Set();
    const chats = [];
    for (const chat of rawChats) {
      if (chat.isGroup) {
        chats.push(chat);
        continue;
      }
      const participantIds = (chat.participants || []).map((p) => p.toString());
      const otherIds = participantIds.filter((id) => id !== userIdStr);
      if (participantIds.length >= 2 && otherIds.length === 0) {
        continue;
      }
      if (otherIds.length === 1) {
        if (seenDmPeers.has(otherIds[0])) continue;
        seenDmPeers.add(otherIds[0]);
      }
      chats.push(chat);
    }

    const accountCreatedAt = currentAuth?.createdAt
      ? new Date(currentAuth.createdAt)
      : null;

    // Only hydrate participant profiles/presence for 1-on-1 DMs (avoids serializing hundreds of group members)
    const dmParticipantIds = new Set();
    const dmChatIds = [];
    const groupUnreadOrBranches = [];

    for (const chat of chats) {
      const cid = chat._id.toString();
      if (chat.isGroup) {
        const lastRead =
          getLastReadDate(chat.lastReadBy, userIdStr) || accountCreatedAt;
        groupUnreadOrBranches.push(
          lastRead
            ? { conversationId: cid, createdAt: { $gt: lastRead } }
            : { conversationId: cid },
        );
      } else {
        dmChatIds.push(cid);
        (chat.participants || []).forEach((pId) =>
          dmParticipantIds.add(pId.toString()),
        );
      }
    }

    const dmIdArray = Array.from(dmParticipantIds);
    const currentUserObjId = new mongoose.Types.ObjectId(req.user._id);

    const unreadOrBranches = [...groupUnreadOrBranches];
    if (dmChatIds.length > 0) {
      unreadOrBranches.push({
        conversationId: { $in: dmChatIds },
        isRead: false,
      });
    }

    // Index-backed O(1) lookup per DM using { conversationId: 1, _id: -1 } (avoids full-history sort)
    const fetchDmLastStatuses = async () => {
      const results = [];
      const BATCH = 25;
      for (let i = 0; i < dmChatIds.length; i += BATCH) {
        const chunk = dmChatIds.slice(i, i + BATCH);
        const docs = await Promise.all(
          chunk.map((cid) =>
            Message.findOne({
              conversationId: cid,
              deletedFor: { $ne: currentUserObjId },
            })
              .sort({ _id: -1 })
              .select("conversationId status isRead")
              .lean(),
          ),
        );
        results.push(...docs.filter(Boolean));
      }
      return results;
    };

    const [profiles, auths, unreadAgg, lastMsgDocs] = await Promise.all([
      dmIdArray.length > 0
        ? UserProfile.find({ userId: { $in: dmIdArray } })
            .select("userId fullName profilePicture jobTitle")
            .lean()
        : Promise.resolve([]),
      dmIdArray.length > 0
        ? UserAuth.find({ _id: { $in: dmIdArray } })
            .select("email isOnline lastSeen")
            .lean()
        : Promise.resolve([]),
      unreadOrBranches.length > 0
        ? Message.aggregate([
            {
              $match: {
                sender: { $ne: currentUserObjId },
                deletedFor: { $ne: currentUserObjId },
                $or: unreadOrBranches,
              },
            },
            { $group: { _id: "$conversationId", count: { $sum: 1 } } },
          ])
        : Promise.resolve([]),
      dmChatIds.length > 0 ? fetchDmLastStatuses() : Promise.resolve([]),
    ]);

    const profileMap = {};
    const authMap = {};
    profiles.forEach((p) => (profileMap[p.userId.toString()] = p));
    auths.forEach((a) => (authMap[a._id.toString()] = a));

    const unreadMap = {};
    unreadAgg.forEach((u) => {
      unreadMap[u._id.toString()] = u.count;
    });

    const lastMsgMap = {};
    lastMsgDocs.forEach((m) => {
      lastMsgMap[m.conversationId.toString()] = m;
    });

    const enrichedChats = chats.map((chat) => {
      const { lastReadBy, ...cleanChat } = chat;
      if (cleanChat.isGroup && cleanChat.groupId) {
        cleanChat.groupName = cleanChat.groupId.name;
        cleanChat.groupIcon = cleanChat.groupId.icon;
      }

      const enrichedParticipants = cleanChat.isGroup
        ? []
        : (cleanChat.participants || []).map((pId) => {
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

      const cid = cleanChat._id.toString();
      const lastMsgDoc = lastMsgMap[cid];

      return {
        ...cleanChat,
        participantCount: (chat.participants || []).length,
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
  const { receiverId, groupId } = req.body || {};

  if (!receiverId && !groupId) {
    return res.status(400).json({ message: "Missing receiverId or groupId" });
  }

  try {
    let chat;
    if (groupId) {
      if (!mongoose.Types.ObjectId.isValid(groupId)) {
        return res.status(400).json({ message: "Invalid groupId" });
      }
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

        try {
          chat = new Conversation({
            isGroup: true,
            groupId: groupId,
            groupName: group.name,
            participants: group.members,
          });
          await chat.save();
        } catch (saveErr) {
          if (saveErr.code === 11000) {
            chat = await Conversation.findOne({ groupId: groupId });
          } else {
            throw saveErr;
          }
        }
      } else {
        if (!isParticipant(chat, req.user._id)) {
          const group = await Group.findById(groupId).select("members");
          if (
            group &&
            group.members.some((m) => m.toString() === req.user._id.toString())
          ) {
            await Conversation.updateOne(
              { _id: chat._id },
              {
                $addToSet: { participants: req.user._id },
                $set: { [`lastReadBy.${req.user._id}`]: new Date() },
              },
            );
            chat.participants.push(req.user._id);
          } else {
            return res
              .status(403)
              .json({ message: "You are no longer a member of this group." });
          }
        }
      }
    } else {
      if (!mongoose.Types.ObjectId.isValid(receiverId)) {
        return res.status(400).json({ message: "Invalid receiverId" });
      }
      const dmKey = buildDmKey(req.user._id, receiverId);
      chat = await Conversation.findOne({
        $or: [
          { dmKey },
          {
            isGroup: false,
            participants: { $all: [req.user._id, receiverId], $size: 2 },
          },
        ],
      }).sort({ lastMessageAt: -1 });

      if (!chat) {
        return res.status(200).json({ success: true, data: null });
      }

      if (!chat.dmKey) {
        Conversation.updateOne(
          { _id: chat._id, dmKey: { $exists: false } },
          { $set: { dmKey } },
        ).catch(() => {});
      }
    }

    const chatObj = chat.toObject ? chat.toObject() : { ...chat };
    delete chatObj.lastReadBy;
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
    const { messageIds, deleteForEveryone } = req.body || {};
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return res.status(400).json({ message: "messageIds array is required." });
    }

    const validIds = messageIds
      .filter(
        (id) => typeof id === "string" && mongoose.Types.ObjectId.isValid(id),
      )
      .slice(0, 100);
    if (validIds.length === 0) {
      return res.status(400).json({ message: "No valid messageIds provided." });
    }

    const firstMsg = await Message.findById(validIds[0]);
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
        _id: { $in: validIds },
        conversationId: firstMsg.conversationId,
      };
      if (!isAdmin) query.sender = req.user._id;

      // Resolve exact IDs authorized for deletion before broadcasting
      const deletableDocs = await Message.find(query)
        .select("_id fileUrl type")
        .lean();
      const deletedIds = deletableDocs.map((d) => d._id.toString());

      if (deletedIds.length === 0) {
        return res
          .status(403)
          .json({ message: "No messages authorized for global deletion." });
      }

      await Message.deleteMany({ _id: { $in: deletedIds } });
      cleanupChatMessageFiles(deletableDocs).catch(() => {});
      await refreshConversationPreview(
        firstMsg.conversationId,
        conversation.createdAt,
      );

      _emitDeleteEvent(
        req,
        firstMsg.conversationId,
        deletedIds,
        true,
        conversation,
      );
    } else {
      const matchedDocs = await Message.find({
        _id: { $in: validIds },
        conversationId: firstMsg.conversationId,
      })
        .select("_id")
        .lean();
      const matchedIds = matchedDocs.map((d) => d._id.toString());

      if (matchedIds.length > 0) {
        await Message.updateMany(
          { _id: { $in: matchedIds } },
          { $addToSet: { deletedFor: req.user._id } },
        );
        _emitDeleteEvent(
          req,
          firstMsg.conversationId,
          matchedIds,
          false,
          conversation,
        );
      }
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
    if (!mongoose.Types.ObjectId.isValid(req.params.conversationId)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }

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
    if (beforeId) {
      if (
        typeof beforeId !== "string" ||
        !mongoose.Types.ObjectId.isValid(beforeId)
      ) {
        return res.status(400).json({ message: "Invalid beforeId." });
      }
      query._id = { $lt: beforeId };
    }

    const messages = await Message.find(query)
      .populate("replyTo", "text sender type fileUrl")
      .sort({ _id: -1 })
      .limit(limit)
      .lean();

    const userIds = new Set();
    messages.forEach((m) => {
      if (m.sender) userIds.add(m.sender.toString());
      if (m.replyTo?.sender) {
        const rSenderId = m.replyTo.sender._id || m.replyTo.sender;
        userIds.add(rSenderId.toString());
      }
    });

    const profiles = await UserProfile.find({
      userId: { $in: Array.from(userIds) },
    })
      .select("userId fullName profilePicture")
      .lean();
    const profileMap = {};
    profiles.forEach((p) => (profileMap[p.userId.toString()] = p));

    const enrichedMessages = messages.map((msg) => {
      const senderProfile = msg.sender
        ? profileMap[msg.sender.toString()]
        : null;
      const senderName = senderProfile
        ? senderProfile.fullName
        : "Unknown User";
      const senderPic = senderProfile ? senderProfile.profilePicture : "";

      if (msg.replyTo?.sender) {
        const rSenderId = (
          msg.replyTo.sender._id || msg.replyTo.sender
        ).toString();
        const replyProfile = profileMap[rSenderId];
        msg.replyTo.sender = {
          _id: rSenderId,
          fullName: replyProfile ? replyProfile.fullName : "User",
        };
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
  sanitizeBody,
  async (req, res) => {
    try {
      const { text, type, replyToId, conversationId, recipientId } =
        req.body || {};
      const cleanText = typeof text === "string" ? text.trim() : "";

      let fileUrl = "",
        fileName = "";
      if (req.file) {
        fileUrl = req.file.path;
        fileName = req.file.originalname;
      }

      if (!cleanText && !fileUrl) {
        await cleanupChatUpload(req.file);
        return res
          .status(400)
          .json({ message: "Message content or attachment is required." });
      }

      if (cleanText.length > 5000) {
        await cleanupChatUpload(req.file);
        return res
          .status(400)
          .json({ message: "Message cannot exceed 5000 characters." });
      }

      let activeConvId = conversationId;
      let conversation = null;

      if (
        !activeConvId ||
        activeConvId === "null" ||
        activeConvId === "undefined"
      ) {
        if (!recipientId || !mongoose.Types.ObjectId.isValid(recipientId)) {
          await cleanupChatUpload(req.file);
          return res
            .status(400)
            .json({ message: "Valid recipient ID required to start new chat" });
        }
        if (recipientId.toString() === req.user._id.toString()) {
          await cleanupChatUpload(req.file);
          return res
            .status(400)
            .json({ message: "Cannot start a chat with yourself." });
        }

        const recipientExists = await UserAuth.exists({ _id: recipientId });
        if (!recipientExists) {
          await cleanupChatUpload(req.file);
          return res.status(404).json({ message: "Recipient not found." });
        }

        const dmKey = buildDmKey(req.user._id, recipientId);
        conversation = await Conversation.findOne({
          $or: [
            { dmKey },
            {
              isGroup: false,
              participants: { $all: [req.user._id, recipientId], $size: 2 },
            },
          ],
        }).sort({ lastMessageAt: -1 });

        if (conversation && !conversation.dmKey) {
          Conversation.updateOne(
            { _id: conversation._id, dmKey: { $exists: false } },
            { $set: { dmKey } },
          ).catch(() => {});
        }

        if (!conversation) {
          try {
            conversation = new Conversation({
              participants: [req.user._id, recipientId],
              dmKey,
              lastMessage:
                cleanText ||
                (type === "image" ? "Sent an image" : "Sent a file"),
              lastMessageAt: Date.now(),
            });
            await conversation.save();
          } catch (saveErr) {
            if (saveErr.code === 11000) {
              conversation = await Conversation.findOne({ dmKey });
            } else {
              throw saveErr;
            }
          }
        }
        activeConvId = conversation._id;
      } else {
        if (!mongoose.Types.ObjectId.isValid(activeConvId)) {
          await cleanupChatUpload(req.file);
          return res.status(400).json({ message: "Invalid conversationId" });
        }
        conversation = await Conversation.findById(activeConvId);
        if (!conversation) {
          await cleanupChatUpload(req.file);
          return res.status(404).json({ message: "Conversation not found" });
        }
      }

      if (conversation.isGroup && conversation.groupId) {
        const group = await Group.findById(conversation.groupId);
        if (
          !group ||
          !group.members.some((m) => m.toString() === req.user._id.toString())
        ) {
          await cleanupChatUpload(req.file);
          return res.status(403).json({
            message: "You are no longer a participant of this group.",
          });
        }
        if (
          !haveSameMembers(group.members, conversation.participants) ||
          conversation.groupName !== group.name
        ) {
          conversation.participants = group.members;
          conversation.groupName = group.name;
          await conversation.save();
        }
      } else if (!isParticipant(conversation, req.user._id)) {
        await cleanupChatUpload(req.file);
        return res
          .status(403)
          .json({ message: "You are not a participant in this conversation." });
      }

      // Prevent cross-conversation replyToId IDOR
      let safeReplyTo = null;
      if (replyToId && replyToId !== "null" && replyToId !== "undefined") {
        if (!mongoose.Types.ObjectId.isValid(replyToId)) {
          await cleanupChatUpload(req.file);
          return res.status(400).json({ message: "Invalid replyToId" });
        }
        const belongsToConv = await Message.exists({
          _id: replyToId,
          conversationId: activeConvId.toString(),
        });
        if (!belongsToConv) {
          await cleanupChatUpload(req.file);
          return res.status(403).json({
            message: "Cannot reply to a message outside this conversation.",
          });
        }
        safeReplyTo = replyToId;
      }

      let safeType;
      if (req.file) {
        const mime = (req.file.mimetype || "").toLowerCase();
        const origName = req.file.originalname || "";
        const isStoredAsImage =
          mime.startsWith("image/") &&
          /\.(jpg|jpeg|png|webp|gif)$/i.test(origName);
        const isAudio =
          mime.startsWith("audio/") ||
          /\.(m4a|mp3|wav|aac|ogg)$/i.test(origName);
        if (isStoredAsImage) safeType = "image";
        else if (isAudio) safeType = "audio";
        else safeType = "file";
      } else {
        const requestedType = VALID_MESSAGE_TYPES.has(type) ? type : "text";
        if (requestedType !== "text") {
          return res
            .status(400)
            .json({ message: "Attachment is required for media messages." });
        }
        safeType = "text";
      }

      const newMessage = new Message({
        conversationId: activeConvId.toString(),
        sender: req.user._id,
        text: cleanText,
        type: safeType,
        fileUrl: fileUrl,
        fileName: fileName,
        replyTo: safeReplyTo,
        isRead: false,
      });

      const savedMessage = await newMessage.save();

      const senderProfile = await UserProfile.findOne({
        userId: req.user._id,
      }).lean();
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

      let lastMessagePreview = cleanText;
      if (safeType === "image") lastMessagePreview = "Sent an image";
      else if (safeType === "audio") lastMessagePreview = "Sent a voice note";
      else if (safeType === "file") lastMessagePreview = "Sent a document";
      else if (!lastMessagePreview && fileUrl) {
        lastMessagePreview = "Sent an attachment";
      }

      await Conversation.findByIdAndUpdate(activeConvId, {
        lastMessage: lastMessagePreview,
        lastMessageSender: req.user._id,
        lastMessageAt: Date.now(),
        deletedFor: [],
      });

      const recipientIds = conversation.participants
        .map((id) => id.toString())
        .filter((id) => id !== req.user._id.toString());

      if (conversation.isGroup && conversation.groupId) {
        if (req.io) {
          req.io.to(conversation.groupId.toString()).emit("new_message", {
            message: messageObj,
            conversationId: conversation._id,
            isGroup: true,
            groupId: conversation.groupId.toString(),
            groupName: conversation.groupName || "Group Chat",
          });
        }

        sendToUsers(
          recipientIds,
          conversation.groupName || "Group Chat",
          `${senderName}: ${lastMessagePreview}`,
          {
            type: "chat_message",
            conversationId: conversation._id.toString(),
            senderId: req.user._id.toString(),
            isGroup: "true",
            groupId: conversation.groupId.toString(),
            groupName: conversation.groupName || "Group Chat",
            senderName: senderName,
            profilePicture: senderPic,
            messageId: savedMessage._id.toString(),
          },
        ).catch(() => {});
      } else {
        if (req.io) {
          recipientIds.forEach((pid) => {
            req.io.to(pid).emit("new_message", {
              message: messageObj,
              conversationId: conversation._id,
            });
          });
        }

        sendToUsers(recipientIds, senderName, lastMessagePreview, {
          type: "chat_message",
          conversationId: conversation._id.toString(),
          senderId: req.user._id.toString(),
          isGroup: "false",
          senderName: senderName,
          profilePicture: senderPic,
          messageId: savedMessage._id.toString(),
        }).catch(() => {});
      }

      res.status(200).json({ ...messageObj, newConversationId: activeConvId });
    } catch (err) {
      await cleanupChatUpload(req.file);
      console.error("Send Message Error:", err);
      res.status(500).json({ message: err.message });
    }
  },
);

// ---------------------------------------------------------
// 7. REST API REPLY ENDPOINT (For Background Notifications)
// ---------------------------------------------------------
router.post("/reply", verify, sanitizeBody, async (req, res) => {
  try {
    const { conversationId, message } = req.body || {};
    const senderId = req.user._id;
    const cleanMessage = typeof message === "string" ? message.trim() : "";

    if (
      !conversationId ||
      !mongoose.Types.ObjectId.isValid(conversationId) ||
      !cleanMessage
    ) {
      return res.status(400).json({ message: "Missing or invalid fields" });
    }
    if (cleanMessage.length > 5000) {
      return res
        .status(400)
        .json({ message: "Message cannot exceed 5000 characters." });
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
      if (
        !haveSameMembers(group.members, conversation.participants) ||
        conversation.groupName !== group.name
      ) {
        conversation.participants = group.members;
        conversation.groupName = group.name;
        await conversation.save();
      }
    } else if (!isParticipant(conversation, senderId)) {
      return res
        .status(403)
        .json({ message: "You are not a participant in this conversation." });
    }

    const newMessage = new Message({
      conversationId: conversationId.toString(),
      sender: senderId,
      text: cleanMessage,
      type: "text",
      isRead: false,
    });

    const savedMessage = await newMessage.save();

    const senderProfile = await UserProfile.findOne({ userId: senderId }).lean();
    const senderName = senderProfile ? senderProfile.fullName : "Unknown User";
    const senderPic = senderProfile ? senderProfile.profilePicture : "";

    const messageObj = savedMessage.toObject();
    messageObj.sender = {
      _id: senderId,
      fullName: senderName,
      profilePicture: senderPic,
    };

    await Conversation.findByIdAndUpdate(conversationId, {
      lastMessage: cleanMessage,
      lastMessageSender: senderId,
      lastMessageAt: Date.now(),
      deletedFor: [],
    });

    const recipientIds = conversation.participants
      .map((id) => id.toString())
      .filter((id) => id !== senderId.toString());

    if (conversation.isGroup && conversation.groupId) {
      if (req.io) {
        req.io.to(conversation.groupId.toString()).emit("new_message", {
          message: messageObj,
          conversationId: conversation._id,
          isGroup: true,
          groupId: conversation.groupId.toString(),
          groupName: conversation.groupName || "Group Chat",
        });
      }

      sendToUsers(
        recipientIds,
        conversation.groupName || "Group Chat",
        `${senderName}: ${cleanMessage}`,
        {
          type: "chat_message",
          conversationId: conversation._id.toString(),
          senderId: senderId.toString(),
          isGroup: "true",
          groupId: conversation.groupId.toString(),
          groupName: conversation.groupName || "Group Chat",
          senderName: senderName,
          profilePicture: senderPic,
          messageId: savedMessage._id.toString(),
        },
      ).catch(() => {});
    } else {
      if (req.io) {
        recipientIds.forEach((pid) => {
          req.io.to(pid).emit("new_message", {
            message: messageObj,
            conversationId: conversation._id,
          });
        });
      }

      sendToUsers(recipientIds, senderName, cleanMessage, {
        type: "chat_message",
        conversationId: conversation._id.toString(),
        senderId: senderId.toString(),
        isGroup: "false",
        senderName: senderName,
        profilePicture: senderPic,
        messageId: savedMessage._id.toString(),
      }).catch(() => {});
    }

    res.status(200).json({ success: true, message: messageObj });
  } catch (err) {
    console.error("Direct Reply Error:", err);
    res.status(500).json({ message: "Failed to send reply" });
  }
});

// ---------------------------------------------------------
// 8. READ RECEIPT (Per-user watermark for groups; isRead for 1-on-1 DMs)
// ---------------------------------------------------------
router.put("/read/:conversationId", verify, async (req, res) => {
  try {
    const convId = req.params.conversationId;
    if (!mongoose.Types.ObjectId.isValid(convId)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }

    const conversation = await Conversation.findById(convId);
    if (!conversation) return res.status(404).json({ message: "Not found" });
    if (!isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const userIdStr = req.user._id.toString();

    if (conversation.isGroup) {
      await Conversation.updateOne(
        { _id: convId },
        { $set: { [`lastReadBy.${userIdStr}`]: new Date() } },
      );

      if (req.io) {
        req.io.to(userIdStr).emit("messages_read", {
          conversationId: convId,
          readerId: userIdStr,
        });
      }
    } else {
      const unreadDocs = await Message.find({
        conversationId: convId,
        sender: { $ne: req.user._id },
        isRead: false,
      })
        .select("_id")
        .lean();
      const readIds = unreadDocs.map((d) => d._id.toString());

      if (readIds.length > 0) {
        await Message.updateMany(
          { _id: { $in: readIds } },
          { $set: { isRead: true, status: "read" } },
        );
      }

      if (req.io) {
        const readPayload = {
          conversationId: convId,
          chatId: convId,
          readerId: userIdStr,
          messageIds: readIds,
        };
        conversation.participants.forEach((pId) => {
          req.io.to(pId.toString()).emit("messages_read", readPayload);
        });
        req.io.to(convId).emit("messages_read_update", readPayload);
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
    const convId = req.params.conversationId;
    if (!mongoose.Types.ObjectId.isValid(convId)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }

    const conversation = await Conversation.findById(convId);
    if (!conversation)
      return res.status(404).json({ message: "Conversation not found." });

    if (!isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await Promise.all([
      Conversation.findByIdAndUpdate(convId, {
        $addToSet: { deletedFor: req.user._id },
      }),
      Message.updateMany(
        { conversationId: convId },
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
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid message ID." });
    }

    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });
    if (msg.sender.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const conversation = await Conversation.findById(msg.conversationId);
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res
        .status(403)
        .json({ message: "You are no longer a participant in this conversation." });
    }

    if (msg.isDeleted || msg.type !== "text") {
      return res
        .status(400)
        .json({ message: "Only active text messages can be edited." });
    }

    const cleanText =
      typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!cleanText) {
      return res.status(400).json({ message: "Message text cannot be empty." });
    }
    if (cleanText.length > 5000) {
      return res
        .status(400)
        .json({ message: "Message cannot exceed 5000 characters." });
    }

    msg.text = cleanText;
    msg.isEdited = true;
    await msg.save();

    if (conversation) {
      await refreshConversationPreview(
        msg.conversationId,
        conversation.createdAt,
      );

      if (req.io) {
        const editPayload = {
          conversationId: msg.conversationId.toString(),
          messageId: msg._id.toString(),
          text: msg.text,
          isEdited: true,
        };
        req.io.to(msg.conversationId.toString()).emit("message_edited", editPayload);
        if (conversation.isGroup && conversation.groupId) {
          req.io
            .to(conversation.groupId.toString())
            .emit("message_edited", editPayload);
        } else {
          conversation.participants.forEach((pId) => {
            req.io.to(pId.toString()).emit("message_edited", editPayload);
          });
        }
      }
    }

    res.status(200).json(msg);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.delete("/message/:id", verify, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid message ID." });
    }

    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });

    const conversation = await Conversation.findById(msg.conversationId);
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }

    const isSender = msg.sender.toString() === req.user._id.toString();
    let isGroupAdmin = false;
    let isActiveMember = isParticipant(conversation, req.user._id);

    if (conversation.isGroup && conversation.groupId) {
      const group = await Group.findById(conversation.groupId).select(
        "members admins",
      );
      isActiveMember = Boolean(
        group &&
          group.members &&
          group.members.some(
            (id) => id.toString() === req.user._id.toString(),
          ),
      );
      isGroupAdmin = Boolean(
        group &&
          group.admins &&
          group.admins.some(
            (id) => id.toString() === req.user._id.toString(),
          ),
      );
    }

    if (!isActiveMember && !isGroupAdmin) {
      return res.status(403).json({
        message: "You are no longer a participant in this conversation.",
      });
    }

    if (!isSender && !isGroupAdmin) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await Message.findByIdAndDelete(req.params.id);
    cleanupChatMessageFiles([msg]).catch(() => {});

    if (conversation) {
      await refreshConversationPreview(
        msg.conversationId,
        conversation.createdAt,
      );
    }

    _emitDeleteEvent(
      req,
      msg.conversationId,
      [msg._id.toString()],
      true,
      conversation,
    );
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
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid message ID." });
    }
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });

    const conversation = await Conversation.findById(msg.conversationId);
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(403).json({ message: "Unauthorized" });
    }
    if (conversation.isGroup || msg.sender.toString() === req.user._id.toString()) {
      return res.status(200).json({ success: true });
    }

    const updated = await Message.findOneAndUpdate(
      { _id: msg._id, status: "sent" },
      { $set: { status: "delivered" } },
      { new: true },
    );

    if (updated && req.io) {
      const payload = {
        messageId: updated._id,
        status: "delivered",
        chatId: updated.conversationId.toString(),
      };
      req.io.to(updated.conversationId.toString()).emit(
        "message_status_update",
        payload,
      );
      req.io.to(updated.sender.toString()).emit("message_status_update", payload);
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
