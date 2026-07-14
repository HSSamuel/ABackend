const express = require("express");
const { getAppVersionConfig } = require("../controllers/configController");

const router = express.Router();

// Public route that anyone opening the app can hit
router.get("/version", getAppVersionConfig);

module.exports = router;
