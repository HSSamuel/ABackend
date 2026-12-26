const router = require("express").Router();
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { sanitizeBody } = require("../utils/sanitize");
const verifyToken = require("./verifyToken");
const { verifyEditor } = require("./verifyAdmin");
const {
  eventUpload,
  getEvents,
  getEventById,
  toggleEventRsvp,
  getEventAttendees,
  createEventHandler,
  updateEventHandler,
  deleteEventHandler,
} = require("../controllers/eventController");

const rsvpLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { message: "Too many RSVP actions. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get("/", getEvents);
router.put("/:id/rsvp", verifyToken, rsvpLimiter, toggleEventRsvp);
router.get("/:id/attendees", verifyToken, getEventAttendees);

router.post(
  "/",
  verifyToken,
  verifyEditor,
  eventUpload.array("images", 5),
  sanitizeBody,
  createEventHandler({ wrapEnvelope: false }),
);

router.put(
  "/:id",
  verifyToken,
  verifyEditor,
  eventUpload.array("images", 5),
  sanitizeBody,
  updateEventHandler({ wrapEnvelope: false }),
);

router.delete(
  "/:id",
  verifyToken,
  verifyEditor,
  deleteEventHandler({ message: "Event deleted successfully" }),
);

router.get("/:id", getEventById);

module.exports = router;