const router = require("express").Router();
const { sanitizeBody } = require("../utils/sanitize");
const verifyToken = require("./verifyToken");
const { verifyEditor } = require("./verifyAdmin");
const {
  eventUpload,
  getEvents,
  getEventById,
  createEventHandler,
  updateEventHandler,
  deleteEventHandler,
} = require("../controllers/eventController");

router.get("/", getEvents);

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