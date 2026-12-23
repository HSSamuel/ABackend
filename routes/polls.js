// backend/routes/polls.js
const router = require("express").Router();
const mongoose = require("mongoose");
const Poll = require("../models/Poll");
const Group = require("../models/Group");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const UserProfile = require("../models/UserProfile");
const verifyToken = require("./verifyToken");
const {
  sendBroadcastNotification,
  sendPersonalNotification,
} = require("../utils/notificationHandler");

// Protect voter anonymity: never expose other users' IDs while keeping v2.1.0 clients compatible
const sanitizePollForUser = (pollDoc, userId) => {
  const obj = pollDoc.toObject ? pollDoc.toObject() : { ...pollDoc };
  const uidStr = userId ? userId.toString() : null;
  const voters = Array.isArray(obj.votedUsers) ? obj.votedUsers : [];
  const hasVoted = Boolean(
    uidStr && voters.some((id) => id.toString() === uidStr),
  );
  return {
    ...obj,
    hasVoted,
    totalVoters: voters.length,
    votedUsers: hasVoted && uidStr ? [uidStr] : [],
  };
};

// ==========================================
// 1. GET ALL RELEVANT POLLS (Dashboard)
// ==========================================
router.get("/", verifyToken, async (req, res) => {
  try {
    const userGroups = await Group.find({ members: req.user._id })
      .select("_id")
      .lean();
    const groupIds = userGroups.map((g) => g._id);
    const now = new Date();

    const polls = await Poll.find({
      isActive: true,
      $and: [
        { $or: [{ group: { $in: groupIds } }, { group: null }] },
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.json({
      success: true,
      data: polls.map((p) => sanitizePollForUser(p, req.user._id)),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 2. GET POLLS FOR A SPECIFIC GROUP
// ==========================================
router.get("/group/:groupId", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group ID." });
    }
    const isMember = await Group.exists({
      _id: req.params.groupId,
      members: req.user._id,
    });
    if (!isMember && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Access denied. Group members only." });
    }

    const now = new Date();
    const polls = await Poll.find({
      group: req.params.groupId,
      isActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      data: polls.map((p) => sanitizePollForUser(p, req.user._id)),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 3. CREATE POLL (Now generates a Chat Message)
// ==========================================
router.post("/", verifyToken, async (req, res) => {
  try {
    const { question, options, expiresAt, groupId } = req.body || {};

    if (!question || typeof question !== "string" || !question.trim()) {
      return res.status(400).json({ message: "Poll question is required." });
    }
    if (!Array.isArray(options) || options.length < 2) {
      return res
        .status(400)
        .json({ message: "At least 2 poll options are required." });
    }

    if (question.trim().length > 300) {
      return res
        .status(400)
        .json({ message: "Poll question cannot exceed 300 characters." });
    }

    const seenOpts = new Set();
    const cleanOptions = [];
    for (const opt of options) {
      if (typeof opt !== "string") continue;
      const trimmed = opt.trim();
      if (!trimmed || trimmed.length > 120) continue;
      const key = trimmed.toLowerCase();
      if (!seenOpts.has(key)) {
        seenOpts.add(key);
        cleanOptions.push(trimmed);
      }
    }
    if (cleanOptions.length < 2 || cleanOptions.length > 10) {
      return res
        .status(400)
        .json({ message: "Between 2 and 10 unique options are required." });
    }

    let parsedExpiresAt = null;
    if (expiresAt) {
      const dt = new Date(expiresAt);
      if (Number.isNaN(dt.getTime()) || dt <= new Date()) {
        return res
          .status(400)
          .json({ message: "expiresAt must be a valid future date." });
      }
      parsedExpiresAt = dt;
    }

    let targetGroup = null;
    if (groupId) {
      if (!mongoose.Types.ObjectId.isValid(groupId)) {
        return res.status(400).json({ message: "Invalid groupId." });
      }
      targetGroup = await Group.findById(groupId);
      if (!targetGroup)
        return res.status(404).json({ message: "Group not found." });

      const isMember = targetGroup.members.some(
        (id) => id.toString() === req.user._id.toString(),
      );
      const isAdmin =
        targetGroup.admins &&
        targetGroup.admins.some(
          (id) => id.toString() === req.user._id.toString(),
        );

      if (!isMember && !isAdmin && !req.user.isAdmin) {
        return res
          .status(403)
          .json({ message: "You must be a group member to create a poll." });
      }
    } else {
      if (!req.user.isAdmin && !req.user.canCreatePolls) {
        return res
          .status(403)
          .json({ message: "Unauthorized to create global polls." });
      }
    }

    const formattedOptions = cleanOptions.map((opt) => ({
      text: opt,
      voteCount: 0,
    }));

    const poll = new Poll({
      question: question.trim(),
      options: formattedOptions,
      createdBy: req.user._id,
      expiresAt: parsedExpiresAt,
      group: groupId || null,
      votedUsers: [],
    });
    await poll.save();

    if (groupId && targetGroup) {
      let conversation = await Conversation.findOne({ groupId: groupId });
      if (!conversation) {
        try {
          conversation = new Conversation({
            isGroup: true,
            groupId: groupId,
            groupName: targetGroup.name,
            participants: targetGroup.members || [req.user._id],
          });
          await conversation.save();
        } catch (convErr) {
          if (convErr.code === 11000) {
            conversation = await Conversation.findOne({ groupId: groupId });
          } else {
            throw convErr;
          }
        }
      }

      if (conversation) {
        const pollMsg = new Message({
          conversationId: conversation._id.toString(),
          sender: req.user._id,
          text: poll.question,
          type: "poll",
          pollId: poll._id,
          isRead: false,
        });

        await pollMsg.save();

        const senderProfile = await UserProfile.findOne({
          userId: req.user._id,
        })
          .select("fullName profilePicture")
          .lean();
        const pollMsgObj = pollMsg.toObject();
        pollMsgObj.sender = {
          _id: req.user._id,
          fullName: senderProfile ? senderProfile.fullName : "Unknown User",
          profilePicture: senderProfile ? senderProfile.profilePicture : "",
        };

        await Conversation.findByIdAndUpdate(conversation._id, {
          lastMessage: "New Poll: " + poll.question,
          lastMessageSender: req.user._id,
          lastMessageAt: Date.now(),
          deletedFor: [],
        });

        if (req.io) {
          req.io.to(groupId.toString()).emit("new_message", {
            message: pollMsgObj,
            conversationId: conversation._id,
            isGroup: true,
            groupId: groupId.toString(),
            groupName: targetGroup.name,
          });
        }
      }
    }

    if (req.io) {
      if (groupId) {
        req.io.to(groupId.toString()).emit("poll_created", { poll });
      } else {
        req.io.emit("poll_created", { poll });
      }
    }

    // Scoped Notifications: Group polls notify ONLY group members; global polls broadcast
    if (groupId && targetGroup) {
      const membersToNotify = (targetGroup.members || []).filter(
        (id) => id.toString() !== req.user._id.toString(),
      );
      Promise.allSettled(
        membersToNotify.map((memberId) =>
          sendPersonalNotification(
            memberId.toString(),
            `New Poll in ${targetGroup.name} 🗳️`,
            poll.question,
            {
              route: "group_chat",
              id: groupId.toString(),
              groupId: groupId.toString(),
            },
          ),
        ),
      ).catch(() => {});
    } else {
      sendBroadcastNotification("New Global Poll!", poll.question, {
        route: "polls",
      }).catch((e) => console.error("Global poll broadcast failed:", e));
    }

    res.status(201).json({ success: true, data: poll });
  } catch (err) {
    console.error("Poll Create Error:", err);
    const status = err.name === "ValidationError" ? 400 : 500;
    res.status(status).json({ message: err.message });
  }
});

// ==========================================
// 4. VOTE
// ==========================================
router.put("/:id/vote", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid poll ID." });
    }
    const { optionId } = req.body || {};
    const userId = req.user._id;

    if (!optionId || !mongoose.Types.ObjectId.isValid(optionId)) {
      return res.status(400).json({ message: "Valid optionId is required." });
    }

    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    if (!poll.isActive) {
      return res.status(400).json({ message: "This poll is no longer active." });
    }
    if (poll.expiresAt && new Date(poll.expiresAt) <= new Date()) {
      return res.status(400).json({ message: "This poll has expired." });
    }

    if (poll.group) {
      const isMember = await Group.exists({
        _id: poll.group,
        members: userId,
      });
      if (!isMember && !req.user.isAdmin) {
        return res
          .status(403)
          .json({ message: "Only group members can vote in this poll." });
      }
    }

    if (!poll.options.id(optionId)) {
      return res.status(400).json({ message: "Invalid option" });
    }

    const now = new Date();
    const updatedPoll = await Poll.findOneAndUpdate(
      {
        _id: req.params.id,
        isActive: true,
        votedUsers: { $ne: userId },
        "options._id": optionId,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      {
        $inc: { "options.$.voteCount": 1 },
        $addToSet: { votedUsers: userId },
      },
      { new: true },
    );

    if (!updatedPoll) {
      return res
        .status(400)
        .json({ message: "You have already voted or this poll has closed." });
    }

    const safeBroadcastPoll = sanitizePollForUser(updatedPoll, null);
    if (req.io) {
      if (updatedPoll.group) {
        req.io.to(updatedPoll.group.toString()).emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: safeBroadcastPoll,
        });
      } else {
        req.io.emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: safeBroadcastPoll,
        });
      }
    }

    res.json({
      success: true,
      message: "Vote recorded",
      data: sanitizePollForUser(updatedPoll, userId),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 5. DELETE POLL
// ==========================================
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid poll ID." });
    }
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    const isCreator =
      poll.createdBy && poll.createdBy.toString() === req.user._id.toString();
    let isGroupAdmin = false;
    if (poll.group) {
      isGroupAdmin = Boolean(
        await Group.exists({ _id: poll.group, admins: req.user._id }),
      );
    }

    if (!isCreator && !isGroupAdmin && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Unauthorized to delete this poll." });
    }

    const pollMsgs = await Message.find({ pollId: req.params.id })
      .select("_id conversationId")
      .lean();
    const deletedMsgIds = pollMsgs.map((m) => m._id.toString());

    await Promise.all([
      Poll.findByIdAndDelete(req.params.id),
      Message.deleteMany({ pollId: req.params.id }),
    ]);

    if (poll.group) {
      const conv = await Conversation.findOne({ groupId: poll.group }).lean();
      if (conv) {
        const latestMsg = await Message.findOne({
          conversationId: conv._id.toString(),
        }).sort({ _id: -1 });

        let newPreview = "";
        let newSender = null;
        let newTime = conv.createdAt;
        if (latestMsg) {
          if (latestMsg.type === "image") newPreview = "📷 Image";
          else if (latestMsg.type === "audio") newPreview = "🎤 Voice Note";
          else if (latestMsg.type === "file") newPreview = "📎 Document";
          else if (latestMsg.type === "poll") newPreview = "📊 Poll";
          else newPreview = latestMsg.text;
          newSender = latestMsg.sender;
          newTime = latestMsg.createdAt;
        }

        await Conversation.findByIdAndUpdate(conv._id, {
          lastMessage: newPreview,
          lastMessageSender: newSender,
          lastMessageAt: newTime,
        });

        if (req.io && deletedMsgIds.length > 0) {
          req.io.to(poll.group.toString()).emit("messages_deleted_bulk", {
            conversationId: conv._id.toString(),
            messageIds: deletedMsgIds,
            isHardDelete: true,
          });
        }
      }
    }

    if (req.io) {
      if (poll.group) {
        req.io
          .to(poll.group.toString())
          .emit("poll_deleted", { pollId: req.params.id });
      } else {
        req.io.emit("poll_deleted", { pollId: req.params.id });
      }
    }

    res.json({ success: true, message: "Poll deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 6. EDIT POLL
// ==========================================
router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid poll ID." });
    }
    const cleanQuestion =
      typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!cleanQuestion || cleanQuestion.length > 300) {
      return res.status(400).json({
        message: "Question is required and must be under 300 characters.",
      });
    }

    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    const isCreator =
      poll.createdBy && poll.createdBy.toString() === req.user._id.toString();
    let isGroupAdmin = false;
    if (poll.group) {
      isGroupAdmin = Boolean(
        await Group.exists({ _id: poll.group, admins: req.user._id }),
      );
    }

    if (!isCreator && !isGroupAdmin && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Unauthorized to edit this poll." });
    }

    const updatedPoll = await Poll.findOneAndUpdate(
      {
        _id: req.params.id,
        $or: [
          { votedUsers: { $exists: false } },
          { votedUsers: { $size: 0 } },
        ],
      },
      { $set: { question: cleanQuestion } },
      { new: true },
    );

    if (!updatedPoll) {
      return res.status(400).json({
        message: "Cannot edit poll question after votes have been cast.",
      });
    }

    await Message.updateMany(
      { pollId: updatedPoll._id },
      { $set: { text: cleanQuestion, isEdited: true } },
    );

    const safeBroadcastPoll = sanitizePollForUser(updatedPoll, null);
    if (req.io) {
      if (updatedPoll.group) {
        req.io.to(updatedPoll.group.toString()).emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: safeBroadcastPoll,
        });
      } else {
        req.io.emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: safeBroadcastPoll,
        });
      }
    }

    res.json({
      success: true,
      message: "Poll updated",
      data: sanitizePollForUser(updatedPoll, req.user._id),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
