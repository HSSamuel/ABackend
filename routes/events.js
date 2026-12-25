const router = require("express").Router();
const mongoose = require("mongoose");
const Event = require("../models/Event");
const Joi = require("joi");
const AppError = require("../utils/AppError");
const { sanitizeBody } = require("../utils/sanitize");
const { sendBroadcastNotification } = require("../utils/notificationHandler");
const verifyToken = require("./verifyToken");
const { verifyEditor } = require("./verifyAdmin");

const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("../config/cloudinary").cloudinary;

const ALLOWED_EVENT_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "ascon_events",
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});

const parser = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_EVENT_MIMES.has((file.mimetype || "").toLowerCase())) {
      return cb(new AppError("Only JPG, PNG, and WebP images are allowed.", 400));
    }
    cb(null, true);
  },
});

const cleanupEventUploads = async (files) => {
  if (!Array.isArray(files) || files.length === 0) return;
  await Promise.allSettled(
    files
      .filter((f) => f && f.filename)
      .map((f) => cloudinary.uploader.destroy(f.filename)),
  );
};

const cleanupEventImageUrls = async (eventDoc) => {
  if (!eventDoc) return;
  const urls = new Set([
    ...(Array.isArray(eventDoc.images) ? eventDoc.images : []),
    ...(eventDoc.image ? [eventDoc.image] : []),
  ]);
  const publicIds = [];
  for (const url of urls) {
    if (typeof url !== "string") continue;
    const match = url.match(
      /\/((?:ascon_events|ascon_content)\/[^.?#]+?)(?:\.[a-zA-Z0-9]+)?(?:[?#]|$)/,
    );
    if (match) publicIds.push(decodeURIComponent(match[1]));
  }
  if (publicIds.length > 0) {
    await Promise.allSettled(
      publicIds.map((pid) => cloudinary.uploader.destroy(pid)),
    );
  }
};

// ==========================================
// 🛡️ VALIDATION SCHEMA
// ==========================================
const eventSchema = Joi.object({
  title: Joi.string().trim().min(3).max(200).required(),
  description: Joi.string().trim().max(5000).optional().allow(""),
  date: Joi.date().optional().allow("", null),
  time: Joi.string().trim().max(100).optional().allow(""),
  location: Joi.string().trim().max(250).optional().allow(""),
  type: Joi.string()
    .valid(
      "News",
      "Event",
      "Reunion",
      "Webinar",
      "Seminar",
      "Conference",
      "Workshop",
      "Symposium",
      "AGM",
      "Induction",
    )
    .default("News"),
  image: Joi.string()
    .trim()
    .uri({ scheme: ["http", "https"] })
    .max(1000)
    .optional()
    .allow(""),
});

// @route   GET /api/events
// @desc    Get all events
router.get("/", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const [events, total] = await Promise.all([
      Event.find().sort({ date: -1 }).skip(skip).limit(limit).lean(),
      Event.countDocuments(),
    ]);

    res.json({
      events: events.map((e) => ({ ...e, id: e._id })),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// @route   POST /api/events
// @desc    Create a new Event (Supports Multiple File Upload)
router.post(
  "/",
  verifyToken,
  verifyEditor,
  parser.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupEventUploads(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (value.image) {
        imageUrls = [value.image];
      }

      const cleanDesc = (value.description || "").trim();
      if (!cleanDesc && imageUrls.length === 0) {
        await cleanupEventUploads(req.files);
        return res.status(400).json({
          message: "Please add a description or attach at least one image.",
        });
      }

      const mainImage = imageUrls.length > 0 ? imageUrls[0] : "";

      const event = new Event({
        title: value.title,
        description: cleanDesc,
        date: value.date ? new Date(value.date) : new Date(),
        time: value.time || "",
        location: value.location || "",
        type: value.type,
        image: mainImage,
        images: imageUrls,
      });

      const savedEvent = await event.save();
      const notifBody = cleanDesc
        ? cleanDesc.length > 60
          ? `${cleanDesc.substring(0, 60)}...`
          : cleanDesc
        : "Tap to view details.";

      sendBroadcastNotification(
        savedEvent.title,
        notifBody,
        { route: "event_detail", id: savedEvent._id.toString(), type: "event" },
        mainImage,
      ).catch((notifyErr) => console.error("Notification failed:", notifyErr));

      res.status(201).json(savedEvent);
    } catch (err) {
      await cleanupEventUploads(req.files);
      const status = err.name === "ValidationError" ? 400 : 500;
      res.status(status).json({ message: err.message });
    }
  },
);

// @route   PUT /api/events/:id
// @desc    Update an existing Event (Supports Multiple File Upload)
router.put(
  "/:id",
  verifyToken,
  verifyEditor,
  parser.array("images", 5),
  sanitizeBody,
  async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      await cleanupEventUploads(req.files);
      return res.status(400).json({ message: "Invalid event ID" });
    }

    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupEventUploads(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    try {
      const updateData = {
        title: value.title,
        description: value.description,
        ...(value.date ? { date: new Date(value.date) } : {}),
        ...(value.time !== undefined ? { time: value.time } : {}),
        ...(value.location !== undefined ? { location: value.location } : {}),
        type: value.type,
      };

      const isReplacingImages =
        (req.files && req.files.length > 0) || Boolean(value.image);
      let previousDoc = null;
      if (isReplacingImages) {
        previousDoc = await Event.findById(req.params.id)
          .select("image images")
          .lean();
      }

      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      } else if (value.image) {
        updateData.image = value.image;
        updateData.images = [value.image];
      }

      const updatedEvent = await Event.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true, runValidators: true },
      );

      if (!updatedEvent) {
        await cleanupEventUploads(req.files);
        return res.status(404).json({ message: "Event not found" });
      }
      if (previousDoc) {
        const nextUrls = new Set(updateData.images || []);
        const staleDoc = {
          image: nextUrls.has(previousDoc.image) ? "" : previousDoc.image,
          images: (previousDoc.images || []).filter((u) => !nextUrls.has(u)),
        };
        cleanupEventImageUrls(staleDoc).catch(() => {});
      }
      res.json(updatedEvent);
    } catch (err) {
      await cleanupEventUploads(req.files);
      res.status(500).json({ message: err.message });
    }
  },
);

// @route   DELETE /api/events/:id
// @desc    Delete an event
router.delete("/:id", verifyToken, verifyEditor, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid event ID" });
    }
    const removedEvent = await Event.findByIdAndDelete(req.params.id);
    if (!removedEvent) {
      return res.status(404).json({ message: "Event not found" });
    }
    cleanupEventImageUrls(removedEvent).catch(() => {});
    res.json({ message: "Event deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// @route   GET /api/events/:id
// @desc    Get single event
router.get("/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid event ID" });
    }
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ message: "Event not found" });
    res.json({ data: event });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;
