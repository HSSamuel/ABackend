// backend/routes/polls.js
const router = require("express").Router();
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

// ==========================================
// 1. GET ALL RELEVANT POLLS (Dashboard)
// ==========================================
router.get("/", verifyToken, async (req, res) => {
  try {
    const userGroups = await Group.find({ members: req.user._id }).select(
      "_id",
    );
    const groupIds = userGroups.map((g) => g._id);

    const polls = await Poll.find({
      isActive: true,
      $or: [{ group: { $in: groupIds } }, { group: null }],
    })
      .sort({ createdAt: -1 })
      .limit(20);

    res.json({ success: true, data: polls });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 2. GET POLLS FOR A SPECIFIC GROUP
// ==========================================
router.get("/group/:groupId", verifyToken, async (req, res) => {
  try {
    const isMember = await Group.exists({
      _id: req.params.groupId,
      members: req.user._id,
    });
    if (!isMember && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Access denied. Group members only." });
    }

    const polls = await Poll.find({
      group: req.params.groupId,
      isActive: true,
    }).sort({ createdAt: -1 });
    res.json({ success: true, data: polls });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 3. CREATE POLL (Now generates a Chat Message)
// ==========================================
router.post("/", verifyToken, async (req, res) => {
  try {
    const { question, options, expiresAt, groupId } = req.body;

    if (!question || typeof question !== "string" || !question.trim()) {
      return res.status(400).json({ message: "Poll question is required." });
    }
    if (!Array.isArray(options) || options.length < 2) {
      return res
        .status(400)
        .json({ message: "At least 2 poll options are required." });
    }

    const cleanOptions = options
      .map((opt) => (typeof opt === "string" ? opt.trim() : ""))
      .filter((opt) => opt.length > 0);
    if (cleanOptions.length < 2) {
      return res
        .status(400)
        .json({ message: "At least 2 non-empty options are required." });
    }

    let targetGroup = null;
    if (groupId) {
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
      expiresAt,
      group: groupId || null,
      votedUsers: [],
    });
    await poll.save();

    if (groupId) {
      const conversation = await Conversation.findOne({ groupId: groupId });

      if (conversation) {
        const pollMsg = new Message({
          conversationId: conversation._id,
          sender: req.user._id,
          text: poll.question,
          type: "poll",
          pollId: poll._id,
          isRead: false,
        });

        await pollMsg.save();

        const senderProfile = await UserProfile.findOne({
          userId: req.user._id,
        }).select("fullName profilePicture");
        const pollMsgObj = pollMsg.toObject();
        pollMsgObj.sender = {
          _id: req.user._id,
          fullName: senderProfile ? senderProfile.fullName : "Unknown User",
          profilePicture: senderProfile ? senderProfile.profilePicture : "",
        };

        await Conversation.findByIdAndUpdate(conversation._id, {
          lastMessage: "📊 New Poll: " + poll.question,
          lastMessageSender: req.user._id,
          lastMessageAt: Date.now(),
        });

        if (req.io) {
          req.io.to(groupId.toString()).emit("new_message", {
            message: pollMsgObj,
            conversationId: conversation._id,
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
      await sendBroadcastNotification("New Global Poll! 🗳️", poll.question, {
        route: "polls",
      });
    }

    res.status(201).json({ success: true, data: poll });
  } catch (err) {
    console.error("Poll Create Error:", err);
    res.status(400).json({ message: err.message });
  }
});

// ==========================================
// 4. VOTE
// ==========================================
router.put("/:id/vote", verifyToken, async (req, res) => {
  try {
    const { optionId } = req.body;
    const userId = req.user._id;

    if (!optionId) {
      return res.status(400).json({ message: "optionId is required." });
    }

    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    if (!poll.isActive) {
      return res.status(400).json({ message: "This poll is no longer active." });
    }
    if (poll.expiresAt && new Date(poll.expiresAt) < new Date()) {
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

    // Atomic single-vote update prevents concurrent double-voting
    const updatedPoll = await Poll.findOneAndUpdate(
      {
        _id: req.params.id,
        isActive: true,
        votedUsers: { $ne: userId },
        "options._id": optionId,
      },
      {
        $inc: { "options.$.voteCount": 1 },
        $addToSet: { votedUsers: userId },
      },
      { new: true },
    );

    if (!updatedPoll) {
      return res.status(400).json({ message: "You have already voted." });
    }

    if (req.io) {
      if (updatedPoll.group) {
        req.io.to(updatedPoll.group.toString()).emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: updatedPoll,
        });
      } else {
        req.io.emit("poll_updated", {
          pollId: updatedPoll._id,
          updatedPoll: updatedPoll,
        });
      }
    }

    res.json({ success: true, message: "Vote recorded", data: updatedPoll });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==========================================
// 5. DELETE POLL
// ==========================================
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    if (poll.createdBy.toString() !== req.user._id && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Unauthorized to delete this poll." });
    }

    await Poll.findByIdAndDelete(req.params.id);

    // Also remove the associated chat message? (Optional, but cleaner)
    // await Message.findOneAndDelete({ pollId: req.params.id });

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
    const { question } = req.body;
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).json({ message: "Poll not found" });

    if (poll.createdBy.toString() !== req.user._id && !req.user.isAdmin) {
      return res
        .status(403)
        .json({ message: "Unauthorized to edit this poll." });
    }

    poll.question = question || poll.question;
    await poll.save();

    if (req.io) {
      if (poll.group) {
        req.io
          .to(poll.group.toString())
          .emit("poll_updated", { pollId: poll._id, updatedPoll: poll });
      } else {
        req.io.emit("poll_updated", { pollId: poll._id, updatedPoll: poll });
      }
    }

    res.json({ success: true, message: "Poll updated", data: poll });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
