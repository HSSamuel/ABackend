const router = require("express").Router();
const mongoose = require("mongoose");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
require("../config/cloudinary");
const cloudinary = require("cloudinary").v2;
const UpdatePost = require("../models/UpdatePost");
const UserProfile = require("../models/UserProfile");
const UserAuth = require("../models/UserAuth");
const AppError = require("../utils/AppError");
const { sanitizeBody } = require("../utils/sanitize");
const verifyToken = require("./verifyToken");
const {
  sendPersonalNotification,
  sendBroadcastNotification,
} = require("../utils/notificationHandler");

const ALLOWED_UPDATE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const updatesStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "ascon_updates",
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});

const upload = multer({
  storage: updatesStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB per image
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_UPDATE_MIMES.has((file.mimetype || "").toLowerCase())) {
      return cb(new AppError("Only JPG, PNG, and WebP images are allowed.", 400));
    }
    cb(null, true);
  },
});

const cleanupUpdateUploads = async (files) => {
  if (!Array.isArray(files) || files.length === 0) return;
  await Promise.allSettled(
    files
      .filter((f) => f && f.filename)
      .map((f) => cloudinary.uploader.destroy(f.filename)),
  );
};

const cleanupUpdatePostImages = async (postDoc) => {
  if (!postDoc) return;
  const urls = new Set([
    ...(Array.isArray(postDoc.mediaUrls) ? postDoc.mediaUrls : []),
    ...(postDoc.mediaUrl ? [postDoc.mediaUrl] : []),
  ]);
  const publicIds = [];
  for (const url of urls) {
    if (typeof url !== "string") continue;
    const match = url.match(
      /\/(ascon_updates\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
    );
    if (match) publicIds.push(decodeURIComponent(match[1]));
  }
  if (publicIds.length > 0) {
    await Promise.allSettled(
      publicIds.map((pid) => cloudinary.uploader.destroy(pid)),
    );
  }
};

const isGlobalEditor = (user) => Boolean(user && user.isAdmin && user.canEdit);

const postCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { message: "You are posting too quickly. Please wait a moment." },
  standardHeaders: true,
  legacyHeaders: false,
});

const interactionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { message: "Too many actions. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

// =========================================================
// 1. CREATE A NEW UPDATE (Text + Multiple Images)
// =========================================================
router.post(
  "/",
  verifyToken,
  postCreateLimiter,
  upload.array("media", 5),
  sanitizeBody,
  async (req, res) => {
  let postPersisted = false;
  try {
    const { text } = req.body;
    let mediaUrls = [];
    let mediaUrl = "";
    let mediaType = "none";

    // ✅ Map multiple uploaded files
    if (req.files && req.files.length > 0) {
      mediaUrls = req.files.map((file) => file.path);
      mediaUrl = mediaUrls[0]; // Fallback for older app versions
      mediaType = "image";
    }

    const cleanText = typeof text === "string" ? text.trim() : "";
    if (!cleanText && mediaUrls.length === 0) {
      await cleanupUpdateUploads(req.files);
      return res.status(400).json({ message: "Post cannot be empty." });
    }
    if (cleanText.length > 1000) {
      await cleanupUpdateUploads(req.files);
      return res
        .status(400)
        .json({ message: "Post cannot exceed 1000 characters." });
    }

    const newPost = new UpdatePost({
      authorId: req.user._id,
      text: cleanText,
      mediaUrl,
      mediaUrls,
      mediaType,
    });

    const savedPost = await newPost.save();
    postPersisted = true;
    const authorProfile = await UserProfile.findOne({ userId: req.user._id });
    const authorName = authorProfile?.fullName || "A member";

    // Only broadcast globally for editor-privileged admin announcements
    if (isGlobalEditor(req.user)) {
      let previewText = "shared a new update.";
      if (cleanText) {
        previewText =
          cleanText.length > 40
            ? `"${cleanText.substring(0, 40)}..."`
            : `"${cleanText}"`;
      } else if (mediaUrls.length > 0) {
        previewText = "shared a new photo.";
      }

      sendBroadcastNotification(
        "New Update",
        `${authorName} ${previewText}`,
        {
          type: "new_update",
          route: "updates",
          id: savedPost._id.toString(),
        },
        authorProfile?.profilePicture || "",
      ).catch((notifyError) =>
        console.error(
          "Failed to broadcast new update notification:",
          notifyError.message,
        ),
      );
    }

    res.status(201).json({
      success: true,
      data: {
        ...savedPost.toObject(),
        author: {
          _id: req.user._id,
          fullName: authorName,
          profilePicture: authorProfile?.profilePicture || "",
          jobTitle: authorProfile?.jobTitle || "Member",
        },
      },
    });
  } catch (err) {
    if (!postPersisted) {
      await cleanupUpdateUploads(req.files);
    }
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 2. GET FEED (Optimized)
// =========================================================
router.get("/", verifyToken, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const rawPosts = await UpdatePost.find({ isBlocked: false })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit + 1)
      .lean();

    const hasMore = rawPosts.length > limit;
    const posts = hasMore ? rawPosts.slice(0, limit) : rawPosts;

    const authorIds = posts.map((post) => post.authorId);
    const profiles = await UserProfile.find({
      userId: { $in: authorIds },
    })
      .select("userId fullName profilePicture jobTitle")
      .lean();

    const profileMap = {};
    profiles.forEach((p) => {
      profileMap[p.userId.toString()] = p;
    });

    const feed = posts.map((post) => {
      const author = profileMap[post.authorId.toString()] || {};
      return {
        ...post,
        authorId: post.authorId.toString(),
        comments: post.comments || [],
        likesCount: Array.isArray(post.likes) ? post.likes.length : 0,
        commentsCount: Array.isArray(post.comments) ? post.comments.length : 0,
        author: {
          _id: author.userId || post.authorId,
          fullName: author.fullName || "Unknown Alumni",
          profilePicture: author.profilePicture || "",
          jobTitle: author.jobTitle || "Alumni",
        },
        isLikedByMe: post.likes
          ? post.likes.some((id) => id.toString() === req.user._id.toString())
          : false,
      };
    });

    res.status(200).json({ success: true, data: feed, page, limit, hasMore });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 3. GET SINGLE POST (Detailed with Online Status)
// =========================================================
router.get("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }
    const post = await UpdatePost.findOne({
      _id: req.params.id,
      isBlocked: false,
    }).lean();
    if (!post) return res.status(404).json({ message: "Post not found" });

    // 1. Fetch Post Author
    const postAuthor = await UserProfile.findOne({
      userId: post.authorId,
    }).lean();

    // 2. Fetch Comment Authors & Online Status
    const commentsList = post.comments || [];
    const commentUserIds = commentsList.map((c) => c.userId).filter((id) => id);

    // Run fetches in parallel for speed
    const [commentProfiles, commentAuths] = await Promise.all([
      UserProfile.find({ userId: { $in: commentUserIds } }).lean(),
      UserAuth.find({ _id: { $in: commentUserIds } })
        .select("isOnline")
        .lean(),
    ]);

    const commentProfileMap = {};
    commentProfiles.forEach((p) => {
      commentProfileMap[p.userId.toString()] = p;
    });

    const commentAuthMap = {};
    commentAuths.forEach((a) => {
      commentAuthMap[a._id.toString()] = a;
    });

    // 3. Construct Response
    const detailedPost = {
      ...post,
      author: {
        _id: post.authorId,
        fullName: postAuthor?.fullName || "Unknown",
        profilePicture: postAuthor?.profilePicture || "",
        jobTitle: postAuthor?.jobTitle || "Member",
      },
      isLikedByMe: post.likes
        ? post.likes.some((id) => id.toString() === req.user._id.toString())
        : false,
      comments: commentsList.map((c) => {
        if (!c.userId) return c;
        const uidStr = c.userId.toString();
        const cAuth = commentProfileMap[uidStr] || {};
        const cStatus = commentAuthMap[uidStr] || {};

        return {
          ...c,
          author: {
            _id: c.userId, // Important for navigation
            fullName: cAuth.fullName || "Unknown",
            profilePicture: cAuth.profilePicture || "",
            jobTitle: cAuth.jobTitle || "",
            isOnline: cStatus.isOnline || false, // ✅ Added Online Status
          },
        };
      }),
    };

    res.json({ success: true, data: detailedPost });
  } catch (err) {
    console.error("Single Post Error:", err);
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 4. LIKE / UNLIKE
// =========================================================
router.put("/:id/like", verifyToken, interactionLimiter, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }

    const userId = req.user._id;
    // Atomic like attempt first: only matches if not already liked
    let updatedPost = await UpdatePost.findOneAndUpdate(
      { _id: req.params.id, isBlocked: false, likes: { $ne: userId } },
      { $addToSet: { likes: userId } },
      { new: true },
    ).select("authorId likes");

    let isNowLiked = true;

    if (!updatedPost) {
      // Already liked -> atomically unlike
      updatedPost = await UpdatePost.findOneAndUpdate(
        { _id: req.params.id, isBlocked: false, likes: userId },
        { $pull: { likes: userId } },
        { new: true },
      ).select("authorId likes");
      isNowLiked = false;
    }

    if (!updatedPost) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (isNowLiked && updatedPost.authorId.toString() !== userId.toString()) {
      UserProfile.findOne({ userId })
        .select("fullName")
        .lean()
        .then((likerProfile) =>
          sendPersonalNotification(
            updatedPost.authorId.toString(),
            "New Like ❤️",
            `${likerProfile?.fullName || "Someone"} liked your post.`,
            { type: "post_like", postId: updatedPost._id.toString() },
          ),
        )
        .catch((e) => console.error("Like notification failed", e));
    }

    res.status(200).json({
      success: true,
      likesCount: updatedPost.likes.length,
      isLikedByMe: isNowLiked,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// GET POST LIKERS (With Online Status)
// =========================================================
router.get("/:id/likes", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }
    const post = await UpdatePost.findOne({
      _id: req.params.id,
      isBlocked: false,
    });
    if (!post) return res.status(404).json({ message: "Post not found" });

    // Fetch Profiles and Auth Status in parallel
    const [profiles, auths] = await Promise.all([
      UserProfile.find({ userId: { $in: post.likes } })
        .select("userId fullName profilePicture jobTitle")
        .lean(),
      UserAuth.find({ _id: { $in: post.likes } })
        .select("isOnline")
        .lean(),
    ]);

    // Map Auth Status
    const authMap = {};
    auths.forEach((a) => {
      authMap[a._id.toString()] = a;
    });

    // Merge Data
    const enrichedLikers = profiles.map((p) => {
      const uidStr = p.userId.toString();
      return {
        ...p,
        _id: p.userId, // Ensure ID is accessible at root
        isOnline: authMap[uidStr]?.isOnline || false, // ✅ Added Online Status
      };
    });

    res.json({ success: true, data: enrichedLikers });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 5. ADD COMMENT
// =========================================================
router.post("/:id/comment", verifyToken, interactionLimiter, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }

    const cleanText = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!cleanText) {
      return res.status(400).json({ message: "Comment cannot be empty" });
    }
    if (cleanText.length > 500) {
      return res
        .status(400)
        .json({ message: "Comment cannot exceed 500 characters" });
    }

    const commentId = new mongoose.Types.ObjectId();
    const newComment = {
      _id: commentId,
      userId: req.user._id,
      text: cleanText,
      createdAt: new Date(),
    };

    const post = await UpdatePost.findOneAndUpdate(
      { _id: req.params.id, isBlocked: false },
      { $push: { comments: newComment } },
      { new: true },
    ).select("authorId comments");
    if (!post) return res.status(404).json({ message: "Post not found" });

    const [profile, auth] = await Promise.all([
      UserProfile.findOne({ userId: req.user._id }),
      UserAuth.findById(req.user._id).select("isOnline"),
    ]);

    if (post.authorId.toString() !== req.user._id.toString()) {
      const commenterName = profile ? profile.fullName : "Someone";
      const commentPreview =
        cleanText.length > 50 ? cleanText.substring(0, 50) + "..." : cleanText;

      sendPersonalNotification(
        post.authorId.toString(),
        "New Comment 💬",
        `${commenterName} commented on your post: "${commentPreview}"`,
        {
          type: "post_comment",
          postId: post._id.toString(),
          commentId: commentId.toString(),
        },
      ).catch((notifyError) =>
        console.error(
          "Failed to send comment notification:",
          notifyError.message,
        ),
      );
    }

    res.status(201).json({
      success: true,
      comment: {
        ...newComment,
        _id: commentId,
        author: {
          _id: req.user._id,
          fullName: profile?.fullName || "Me",
          profilePicture: profile?.profilePicture || "",
          isOnline: Boolean(auth?.isOnline),
        },
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 6. DELETE COMMENT
// =========================================================
router.delete("/:id/comments/:commentId", verifyToken, async (req, res) => {
  try {
    const { id, commentId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(id) ||
      !mongoose.Types.ObjectId.isValid(commentId)
    ) {
      return res.status(400).json({ message: "Invalid ID" });
    }

    const post = await UpdatePost.findOne({ _id: id, isBlocked: false });
    if (!post) return res.status(404).json({ message: "Post not found" });

    const comment = post.comments.id(commentId);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    if (
      comment.userId.toString() !== req.user._id.toString() &&
      post.authorId.toString() !== req.user._id.toString() &&
      !isGlobalEditor(req.user)
    ) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await UpdatePost.updateOne(
      { _id: id },
      { $pull: { comments: { _id: commentId } } },
    );

    res.json({ success: true, message: "Comment deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 7. EDIT COMMENT
// =========================================================
router.put("/:id/comments/:commentId", verifyToken, async (req, res) => {
  try {
    const { id, commentId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(id) ||
      !mongoose.Types.ObjectId.isValid(commentId)
    ) {
      return res.status(400).json({ message: "Invalid ID" });
    }

    const cleanText =
      typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!cleanText) {
      return res.status(400).json({ message: "Comment cannot be empty" });
    }
    if (cleanText.length > 500) {
      return res
        .status(400)
        .json({ message: "Comment cannot exceed 500 characters" });
    }

    const post = await UpdatePost.findOne({ _id: id, isBlocked: false });
    if (!post) return res.status(404).json({ message: "Post not found" });

    const comment = post.comments.id(commentId);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    if (comment.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await UpdatePost.updateOne(
      { _id: id, "comments._id": commentId },
      {
        $set: {
          "comments.$.text": cleanText,
          "comments.$.isEdited": true,
          "comments.$.updatedAt": new Date(),
        },
      },
    );

    res.json({ success: true, message: "Comment updated" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 8. EDIT POST
// =========================================================
router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }
    const cleanText =
      typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (cleanText.length > 1000) {
      return res
        .status(400)
        .json({ message: "Post cannot exceed 1000 characters." });
    }

    const post = await UpdatePost.findOne({
      _id: req.params.id,
      isBlocked: false,
    });
    if (!post) return res.status(404).json({ message: "Post not found" });

    if (post.authorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const hasMedia =
      (Array.isArray(post.mediaUrls) && post.mediaUrls.length > 0) ||
      Boolean(post.mediaUrl);
    if (!cleanText && !hasMedia) {
      return res.status(400).json({ message: "Post text cannot be empty." });
    }

    post.text = cleanText;
    await post.save();

    res.json({ success: true, message: "Post updated", post });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 9. DELETE POST
// =========================================================
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid post ID" });
    }
    const post = await UpdatePost.findById(req.params.id);
    if (!post) return res.status(404).json({ message: "Post not found" });

    if (
      post.authorId.toString() !== req.user._id.toString() &&
      !isGlobalEditor(req.user)
    ) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    await UpdatePost.findByIdAndDelete(req.params.id);
    cleanupUpdatePostImages(post).catch(() => {});
    res.status(200).json({ success: true, message: "Deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
