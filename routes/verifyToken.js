const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");
const logger = require("../utils/logger");

module.exports = async function (req, res, next) {
  const authHeader = req.header("Authorization");
  const bearerToken =
    authHeader && authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : null;
  const token = req.header("auth-token") || bearerToken;

  if (!token) return res.status(401).json({ message: "Access Denied" });

  let verified;
  try {
    verified = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ["HS256"],
    });
  } catch (err) {
    return res.status(401).json({ message: "Invalid or Expired Token" });
  }

  if (
    !verified?._id ||
    !mongoose.Types.ObjectId.isValid(verified._id) ||
    verified.type === "refresh"
  ) {
    return res.status(401).json({ message: "Invalid or Expired Token" });
  }

  try {
    const user = await UserAuth.findById(verified._id)
      .select("_id email isAdmin canEdit isVerified tokenVersion")
      .lean();

    if (!user) {
      return res.status(401).json({ message: "Account no longer exists." });
    }

    if (user.isVerified === false) {
      return res.status(403).json({ message: "Account pending approval." });
    }

    if ((verified.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res
        .status(401)
        .json({ message: "Session revoked. Please log in again." });
    }

    req.user = {
      _id: user._id.toString(),
      email: user.email,
      isAdmin: Boolean(user.isAdmin),
      canEdit: Boolean(user.canEdit),
      isVerified: Boolean(user.isVerified),
    };

    next();
  } catch (dbErr) {
    logger.error(`verifyToken DB Error: ${dbErr.message}`);
    return res
      .status(500)
      .json({ message: "Authentication service temporarily unavailable." });
  }
};