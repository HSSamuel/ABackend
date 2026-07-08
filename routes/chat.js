// backend/routes/chat.js
const router = require("express").Router();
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

    const nameWithoutExt = file.originalname
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9]/g, "_");
    const extension = file.originalname.split(".").pop();

    let publicId = `${nameWithoutExt}-${Date.now()}`;
    if (resourceType === "raw" && extension) {
      publicId += `.${extension}`;
    }

    return {
      folder: "chat_uploads",
      resource_type: resourceType,
      public_id: publicId,
    };
  },
});
const upload = multer({ storage: storage });

// ---------------------------------------------------------
// 1. GET MY CONVERSATIONS (Updated to hide Soft-Deleted chats)
// ---------------------------------------------------------
router.get("/", verify, async (req, res) => {
  try {
    const userId = req.user._id;

    // ✅ FIX: Only find conversations where deletedFor does NOT contain the current user
    const conversations = await Conversation.find({
      participants: userId,
      deletedFor: { $ne: userId }
    })
      .sort({ lastMessageAt: -1 })
      .populate("participants", "email") // Populate basic auth info
      .populate("lastMessageSender", "email")
      .lean();

    // Enrich with full profiles
    const enrichedConversations = await Promise.all(
      conversations.map(async (conv) => {
        // Find the unread count for this specific user
        const unreadCount = await Message.countDocuments({
          conversationId: conv._id,
          sender: { $ne: userId },
          isRead: false,
          deletedFor: { $ne: userId } // Don't count deleted messages
        });

        // Get the latest message status
        const lastMsgObj = await Message.findOne({
          conversationId: conv._id,
          deletedFor: { $ne: userId }
        })
          .sort({ createdAt: -1 })
          .select("status isRead")
          .lean();

        // Enrich Participants
        const enrichedParticipants = await Promise.all(
          conv.participants.map(async (participant) => {
            const profile = await UserProfile.findOne({
              userId: participant._id,
            }).select("fullName profilePicture").lean();
            
            const authDoc = await UserAuth.findById(participant._id).select("isOnline").lean();

            return {
              _id: participant._id,
              email: participant.email,
              fullName: profile ? profile.fullName : "Unknown User",
              profilePicture: profile ? profile.profilePicture : "",
              isOnline: authDoc ? authDoc.isOnline : false
            };
          })
        );

        return {
          ...conv,
          participants: enrichedParticipants,
          unreadCount: unreadCount,
          lastMessageStatus: lastMsgObj ? lastMsgObj.status : "sent",
          lastMessageIsRead: lastMsgObj ? lastMsgObj.isRead : false
        };
      })
    );

    res.json({ success: true, data: enrichedConversations });
  } catch (err) {
    console.error("Fetch Conversations Error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch conversations" });
  }
});

// ---------------------------------------------------------
// 2. DELETE CONVERSATION (Soft Delete)
// ---------------------------------------------------------
router.delete("/conversation/:conversationId", verify, async (req, res) => {
  try {
    // ✅ FIX: Use Soft Deletion via $addToSet
    const conversation = await Conversation.findOneAndUpdate(
      { _id: req.params.conversationId },
      { $addToSet: { deletedFor: req.user._id } },
      { new: true }
    );

    if (conversation) {
       // Also soft delete all messages within this conversation for this user
       await Message.updateMany(
         { conversationId: req.params.conversationId },
         { $addToSet: { deletedFor: req.user._id } }
       );

       // Optional: Hard delete cleanup. If ALL participants have deleted it, erase it permanently to save space.
       if (!conversation.isGroup && conversation.deletedFor.length >= conversation.participants.length) {
          await Conversation.findByIdAndDelete(req.params.conversationId);
          await Message.deleteMany({ conversationId: req.params.conversationId });
       }
    }

    res.status(200).json({ success: true, message: "Deleted." });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ---------------------------------------------------------
// 3. EDIT & DELETE MESSAGE
// ---------------------------------------------------------
router.put("/message/:id", verify, async (req, res) => {
  try {
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });
    if (msg.sender.toString() !== req.user._id)
      return res.status(403).json({ message: "Unauthorized" });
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

    const { deleteForEveryone } = req.body;

    // Hard Delete if explicitly requested by sender, otherwise Soft Delete
    if (deleteForEveryone && msg.sender.toString() === req.user._id) {
       await Message.findByIdAndDelete(req.params.id);
       const conversation = await Conversation.findById(msg.conversationId);
       _emitDeleteEvent(req, msg.conversationId, [msg._id], true, conversation);
    } else {
       await Message.findByIdAndUpdate(req.params.id, { $addToSet: { deletedFor: req.user._id } });
       const conversation = await Conversation.findById(msg.conversationId);
       _emitDeleteEvent(req, msg.conversationId, [msg._id], false, conversation);
    }
    
    res.status(200).json({ success: true, message: "Deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 4. BULK DELETE MESSAGES
// ---------------------------------------------------------
router.post("/delete-multiple", verify, async (req, res) => {
  try {
    const { messageIds, deleteForEveryone } = req.body;
    const firstMsg = await Message.findById(messageIds[0]);
    if (!firstMsg)
      return res.status(404).json({ message: "Message not found" });

    const conversation = await Conversation.findById(firstMsg.conversationId);
    let isAdmin = false;

    if (conversation && conversation.groupId) {
      const group = await Group.findById(conversation.groupId);
      if (group && group.admins.includes(req.user._id)) {
        isAdmin = true;
      }
    }

    if (deleteForEveryone) {
      const query = { _id: { $in: messageIds } };
      if (!isAdmin) query.sender = req.user._id;

      await Message.deleteMany(query);

      const latestMsg = await Message.findOne({
        conversationId: firstMsg.conversationId,
        deletedFor: { $ne: req.user._id }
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
        { _id: { $in: messageIds } },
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
  if (!conversation) return;
  if (conversation.isGroup && conversation.groupId) {
    req.io.to(conversation.groupId.toString()).emit("messages_deleted_bulk", {
      conversationId,
      messageIds,
      isHardDelete,
    });
  } else {
    conversation.participants.forEach((userId) => {
      if (isHardDelete || userId.toString() === req.user._id) {
        req.io.to(userId.toString()).emit("messages_deleted_bulk", {
          conversationId,
          messageIds,
          isHardDelete,
        });
      }
    });
  }
}

// ---------------------------------------------------------
// 5. START OR GET CONVERSATION (LAZY CREATION FIX)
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

        let initialParticipants = group.members || [];
        if (!initialParticipants.some((id) => id.toString() === req.user._id))
          initialParticipants.push(req.user._id);

        chat = new Conversation({
          isGroup: true,
          groupId: groupId,
          participants: initialParticipants,
        });
        await chat.save();
      } else {
        if (!chat.participants.includes(req.user._id)) {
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
      } else {
        // ✅ If the chat was soft-deleted, revive it!
        if (chat.deletedFor.includes(req.user._id)) {
           await Conversation.findByIdAndUpdate(chat._id, { $pull: { deletedFor: req.user._id } });
        }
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
// 6. GET MESSAGES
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
    
    // ✅ FIX: Hide messages that this user soft-deleted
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
// 7. SEND MESSAGE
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
        } else {
           // Revive chat if it was deleted
           if (conversation.deletedFor.length > 0) {
               await Conversation.findByIdAndUpdate(conversation._id, { $set: { deletedFor: [] } });
           }
        }
        activeConvId = conversation._id;
      } else {
        conversation = await Conversation.findById(activeConvId);
        if (!conversation)
          return res.status(404).json({ message: "Conversation not found" });
          
        // ✅ FIX: Revive the conversation for the other user if they had deleted it
        if (conversation.deletedFor.length > 0) {
            await Conversation.findByIdAndUpdate(activeConvId, { $set: { deletedFor: [] } });
        }
      }

      if (conversation.isGroup && conversation.groupId) {
        if (!chat.participants.includes(req.user._id)) {
           return res.status(403).json({ message: "You are no longer a participant of this group." });
        }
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
      });

      if (conversation.isGroup && conversation.groupId) {
        req.io.to(conversation.groupId.toString()).emit("new_message", {
          message: messageObj,
          conversationId: conversation._id,
        });

        conversation.participants.forEach(async (participantId) => {
          if (participantId.toString() === req.user._id.toString()) return;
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
                messageId: savedMessage._id.toString(),
              },
            );
          } catch (e) {}
        });
      } else {
        conversation.participants.forEach(async (participantId) => {
          if (participantId.toString() === req.user._id.toString()) return;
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
                messageId: savedMessage._id.toString(),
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
// 8. REST API REPLY ENDPOINT (For Background Notifications)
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

    // ✅ Revive chat if it was deleted
    if (conversation.deletedFor.length > 0) {
        await Conversation.findByIdAndUpdate(conversationId, { $set: { deletedFor: [] } });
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
              messageId: savedMessage._id.toString(),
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
              messageId: savedMessage._id.toString(),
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
// 9. READ RECEIPT
// ---------------------------------------------------------
router.put("/read/:conversationId", verify, async (req, res) => {
  try {
    await Message.updateMany(
      {
        conversationId: req.params.conversationId,
        sender: { $ne: req.user._id },
        isRead: false,
      },
      { $set: { status: "read", isRead: true } },
    );
    
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation) return res.status(200).json({ success: true });

    if (conversation.isGroup && conversation.groupId) {
      req.io.to(conversation.groupId.toString()).emit("messages_read", {
        conversationId: req.params.conversationId,
        readerId: req.user._id,
      });
    } else {
      conversation.participants.forEach((pId) => {
        if (pId.toString() !== req.user._id.toString())
          req.io.to(pId.toString()).emit("messages_read", {
            conversationId: req.params.conversationId,
            readerId: req.user._id,
          });
      });
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---------------------------------------------------------
// 10. MARK MESSAGE DELIVERED
// ---------------------------------------------------------
router.put("/message/:id/delivered", verify, async (req, res) => {
  try {
    const msg = await Message.findById(req.params.id);
    if (!msg) return res.status(404).json({ message: "Not found" });

    if (msg.status === "sent" || msg.status === "sending") {
      msg.status = "delivered";
      await msg.save();

      if (req.io) {
        req.io.to(msg.conversationId.toString()).emit("message_status_update", {
          messageId: msg._id,
          status: "delivered",
          chatId: msg.conversationId,
        });
      }
    }
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;