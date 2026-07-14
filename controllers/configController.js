const asyncHandler = require("../utils/asyncHandler");

// @desc    Get public app configuration (e.g., minimum forced version)
// @route   GET /api/config/version
// @access  Public
exports.getAppVersionConfig = asyncHandler(async (req, res) => {
  // It reads from .env, but defaults to 1.0.0 as a safe fallback
  const minVersion = process.env.MIN_APP_VERSION || "2.1.0";

  res.status(200).json({
    success: true,
    min_version: minVersion,
  });
});
