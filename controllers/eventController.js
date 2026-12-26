const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Joi = require("joi");
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const Event = require("../models/Event");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const AppError = require("../utils/AppError");
const logger = require("../utils/logger");
const { SHARE_CODE_REGEX } = require("../utils/shareCode");
const { sendBroadcastNotification } = require("../utils/notificationHandler");
const cloudinary = require("../config/cloudinary").cloudinary;

const resolveOptionalUserId = (req) => {
  if (req.user?._id) return req.user._id.toString();
  const authHeader = req.header("Authorization");
  const bearerToken =
    authHeader && authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : null;
  const token = req.header("auth-token") || bearerToken;
  if (!token || !process.env.JWT_SECRET) return null;

  try {
    const verified = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ["HS256"],
    });
    if (
      verified?._id &&
      mongoose.Types.ObjectId.isValid(verified._id) &&
      verified.type !== "refresh"
    ) {
      return verified._id.toString();
    }
  } catch (_) {}
  return null;
};

const enrichEventsWithAttendees = async (events, currentUserId = null) => {
  if (!Array.isArray(events) || events.length === 0) return [];

  const previewIdsByEvent = new Map();
  const uniquePreviewIds = new Set();

  for (const ev of events) {
    const rawAttendees = Array.isArray(ev.attendees) ? ev.attendees : [];
    // Show the 3 most recent RSVPs first
    const recentIds = rawAttendees
      .slice(-3)
      .reverse()
      .map((id) => id.toString());
    previewIdsByEvent.set(ev._id.toString(), recentIds);
    recentIds.forEach((id) => uniquePreviewIds.add(id));
  }

  const profileMap = {};
  if (uniquePreviewIds.size > 0) {
    const profiles = await UserProfile.find({
      userId: { $in: Array.from(uniquePreviewIds) },
    })
      .select("userId fullName profilePicture")
      .lean();
    profiles.forEach((p) => {
      profileMap[p.userId.toString()] = p;
    });
  }

  return events.map((ev) => {
    const rawAttendees = Array.isArray(ev.attendees) ? ev.attendees : [];
    const { attendees: _omitRawAttendees, ...rest } = ev;
    const isAttending = Boolean(
      currentUserId &&
        rawAttendees.some((id) => id.toString() === currentUserId),
    );
    const recentIds = previewIdsByEvent.get(ev._id.toString()) || [];
    const attendeePreview = recentIds
      .map((uid) => {
        const p = profileMap[uid];
        if (!p) return null;
        return {
          _id: p.userId,
          userId: p.userId,
          fullName: p.fullName || "Alumnus",
          profilePicture: p.profilePicture || "",
        };
      })
      .filter(Boolean);

    return {
      ...rest,
      id: ev._id,
      attendeesCount: rawAttendees.length,
      isAttending,
      attendeePreview,
    };
  });
};

const ALLOWED_EVENT_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const eventStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: "ascon_events",
    allowed_formats: ["jpg", "png", "jpeg", "webp"],
  },
});

const eventUpload = multer({
  storage: eventStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_EVENT_MIMES.has((file.mimetype || "").toLowerCase())) {
      return cb(new AppError("Only JPG, PNG, and WebP images are allowed.", 400));
    }
    cb(null, true);
  },
});

const cleanupUploadedFiles = async (files) => {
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

const getEvents = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;
    const currentUserId = resolveOptionalUserId(req);

    const [events, total] = await Promise.all([
      Event.find().sort({ date: -1 }).skip(skip).limit(limit).lean(),
      Event.countDocuments(),
    ]);

    const enrichedEvents = await enrichEventsWithAttendees(
      events,
      currentUserId,
    );

    res.json({
      events: enrichedEvents,
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    logger.error(`Get Events Error: ${err.message}`);
    res.status(500).json({ message: "Failed to load events." });
  }
};

const getEventById = async (req, res) => {
  try {
    const rawId = String(req.params.id || "").trim();
    const isObjectId = mongoose.Types.ObjectId.isValid(rawId);
    const lowerId = rawId.toLowerCase();

    if (!isObjectId && !SHARE_CODE_REGEX.test(lowerId)) {
      return res.status(400).json({ message: "Invalid event ID" });
    }
    const event = await Event.findOne(
      isObjectId
        ? { $or: [{ shareCode: lowerId }, { _id: rawId }] }
        : { shareCode: lowerId },
    ).lean();
    if (!event) return res.status(404).json({ message: "Event not found" });

    const currentUserId = resolveOptionalUserId(req);
    const [enriched] = await enrichEventsWithAttendees([event], currentUserId);
    res.json({ data: enriched });
  } catch (err) {
    logger.error(`Get Event By ID Error: ${err.message}`);
    res.status(500).json({ message: "Server error" });
  }
};

const toggleEventRsvp = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid event ID" });
    }

    const userId = req.user._id;
    let updatedEvent = await Event.findOneAndUpdate(
      { _id: req.params.id, attendees: { $ne: userId } },
      { $addToSet: { attendees: userId } },
      { returnDocument: "after" },
    )
      .select("_id attendees")
      .lean();

    let isAttending = true;

    if (!updatedEvent) {
      updatedEvent = await Event.findOneAndUpdate(
        { _id: req.params.id, attendees: userId },
        { $pull: { attendees: userId } },
        { returnDocument: "after" },
      )
        .select("_id attendees")
        .lean();
      isAttending = false;
    }

    if (!updatedEvent) {
      return res.status(404).json({ message: "Event not found" });
    }

    const [enriched] = await enrichEventsWithAttendees(
      [updatedEvent],
      userId.toString(),
    );

    res.json({
      success: true,
      isAttending,
      attendeesCount: enriched.attendeesCount,
      attendeePreview: enriched.attendeePreview,
    });
  } catch (err) {
    logger.error(`Event RSVP Error: ${err.message}`);
    res.status(500).json({ message: "Failed to update RSVP." });
  }
};

const getEventAttendees = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid event ID" });
    }

    const event = await Event.findById(req.params.id)
      .select("attendees")
      .lean();
    if (!event) {
      return res.status(404).json({ message: "Event not found" });
    }

    const attendeeIds = Array.isArray(event.attendees)
      ? event.attendees.slice().reverse()
      : [];

    if (attendeeIds.length === 0) {
      return res.json({ success: true, data: [], total: 0 });
    }

    const [profiles, auths] = await Promise.all([
      UserProfile.find({ userId: { $in: attendeeIds } })
        .select(
          "userId fullName profilePicture jobTitle organization yearOfAttendance",
        )
        .lean(),
      UserAuth.find({ _id: { $in: attendeeIds } })
        .select("isOnline")
        .lean(),
    ]);

    const profileMap = {};
    profiles.forEach((p) => {
      profileMap[p.userId.toString()] = p;
    });

    const authMap = {};
    auths.forEach((a) => {
      authMap[a._id.toString()] = a;
    });

    const enriched = attendeeIds
      .map((id) => {
        const uidStr = id.toString();
        const p = profileMap[uidStr];
        if (!p) return null;
        return {
          ...p,
          _id: p.userId,
          isOnline: Boolean(authMap[uidStr]?.isOnline),
        };
      })
      .filter(Boolean);

    res.json({ success: true, data: enriched, total: enriched.length });
  } catch (err) {
    logger.error(`Event Attendees Error: ${err.message}`);
    res.status(500).json({ message: "Failed to load attendees." });
  }
};

const createEventHandler =
  ({ wrapEnvelope = false } = {}) =>
  async (req, res) => {
    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    let persisted = false;
    try {
      let imageUrls = [];
      if (req.files && req.files.length > 0) {
        imageUrls = req.files.map((file) => file.path);
      } else if (value.image) {
        imageUrls = [value.image];
      }

      const cleanDesc = (value.description || "").trim();
      if (!cleanDesc && imageUrls.length === 0) {
        await cleanupUploadedFiles(req.files);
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
        type: value.type || "News",
        image: mainImage,
        images: imageUrls,
      });

      const savedEvent = await event.save();
      persisted = true;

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
      ).catch((notifyErr) =>
        logger.error(`Event broadcast failed: ${notifyErr.message}`),
      );

      if (wrapEnvelope) {
        return res
          .status(201)
          .json({ message: "Event created!", event: savedEvent });
      }
      return res.status(201).json(savedEvent);
    } catch (err) {
      if (!persisted) {
        await cleanupUploadedFiles(req.files);
      }
      logger.error(`Event Create Error: ${err.message}`);
      const status = err.name === "ValidationError" ? 400 : 500;
      res.status(status).json({ message: err.message });
    }
  };

const updateEventHandler =
  ({ wrapEnvelope = false } = {}) =>
  async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: "Invalid event ID." });
    }

    const { error, value } = eventSchema.validate(req.body);
    if (error) {
      await cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.details[0].message });
    }

    let persisted = false;
    try {
      const existingDoc = await Event.findById(req.params.id)
        .select("image images")
        .lean();
      if (!existingDoc) {
        await cleanupUploadedFiles(req.files);
        return res.status(404).json({ message: "Event not found." });
      }

      const updateData = {
        title: value.title,
        description: (value.description || "").trim(),
        ...(value.date ? { date: new Date(value.date) } : {}),
        ...(value.time !== undefined ? { time: value.time } : {}),
        ...(value.location !== undefined ? { location: value.location } : {}),
        type: value.type,
      };

      const isReplacingImages =
        (req.files && req.files.length > 0) || Boolean(value.image);

      if (req.files && req.files.length > 0) {
        updateData.images = req.files.map((file) => file.path);
        updateData.image = updateData.images[0];
      } else if (value.image) {
        updateData.image = value.image;
        updateData.images = [value.image];
      }

      const hasResultingImages = isReplacingImages
        ? (updateData.images || []).length > 0
        : (Array.isArray(existingDoc.images) && existingDoc.images.length > 0) ||
          Boolean(existingDoc.image);

      if (!updateData.description && !hasResultingImages) {
        await cleanupUploadedFiles(req.files);
        return res.status(400).json({
          message: "Please add a description or attach at least one image.",
        });
      }

      const updatedEvent = await Event.findByIdAndUpdate(
        req.params.id,
        updateData,
        { returnDocument: "after", runValidators: true },
      );
      persisted = true;

      if (isReplacingImages) {
        const nextUrls = new Set(updateData.images || []);
        const staleDoc = {
          image: nextUrls.has(existingDoc.image) ? "" : existingDoc.image,
          images: (existingDoc.images || []).filter((u) => !nextUrls.has(u)),
        };
        cleanupEventImageUrls(staleDoc).catch(() => {});
      }

      if (wrapEnvelope) {
        return res.json({ message: "Event updated!", event: updatedEvent });
      }
      return res.json(updatedEvent);
    } catch (err) {
      if (!persisted) {
        await cleanupUploadedFiles(req.files);
      }
      logger.error(`Event Update Error: ${err.message}`);
      res.status(500).json({ message: err.message });
    }
  };

const deleteEventHandler =
  ({ message = "Event deleted successfully" } = {}) =>
  async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ message: "Invalid event ID." });
      }
      const deleted = await Event.findByIdAndDelete(req.params.id);
      if (!deleted) {
        return res.status(404).json({ message: "Event not found." });
      }
      cleanupEventImageUrls(deleted).catch(() => {});
      res.json({ message });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  };

module.exports = {
  eventUpload,
  getEvents,
  getEventById,
  toggleEventRsvp,
  getEventAttendees,
  createEventHandler,
  updateEventHandler,
  deleteEventHandler,
};