const asyncHandler = require("../utils/asyncHandler");

// @desc    Get public app configuration (e.g., minimum forced version)
// @route   GET /api/config/version
// @access  Public
exports.getAppVersionConfig = asyncHandler(async (req, res) => {
  const minVersion = process.env.MIN_APP_VERSION || "2.1.0";
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    success: true,
    min_version: minVersion,
  });
});
