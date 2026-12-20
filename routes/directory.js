const router = require("express").Router();
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");

const verifyIdLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { message: "Too many verification requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const UserSettings = require("../models/UserSettings");
const verifyToken = require("./verifyToken");

// =========================================================
// 🔒 HELPER: REGEX SANITIZER (PREVENTS ReDoS ATTACKS)
// =========================================================
const escapeRegex = (string) => {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

// =========================================================
// 1. DIRECTORY SEARCH (PROTECTED)
// =========================================================
router.get("/", verifyToken, async (req, res) => {
  try {
    const { search, mentorship, classmates } = req.query;

    let profileMatch = {};
    let settingsMatch = {};

    const currentUserId = new mongoose.Types.ObjectId(req.user._id);

    // Fetch current user details to calculate dynamic mutual connections
    const currentUser = await UserProfile.findOne({
      userId: currentUserId,
    }).select("yearOfAttendance industry");

    const currentYear = currentUser?.yearOfAttendance || -1;
    const currentInd = currentUser?.industry || "UNKNOWN_INDUSTRY_XYZ";

    // Filter by Mentorship Status
    if (mentorship === "true") {
      settingsMatch["settings.isOpenToMentorship"] = true;
    }

    // Filter by Classmates (Same Year)
    if (classmates === "true") {
      if (currentYear !== -1) {
        profileMatch.yearOfAttendance = currentYear;
      } else {
        profileMatch.yearOfAttendance = -1;
      }
    }

    // Search Logic (Profile Text Search)
    const trimmedSearch = typeof search === "string" ? search.trim() : "";
    if (trimmedSearch) {
      const isYear = /^\d{4}$/.test(trimmedSearch);
      if (isYear) {
        profileMatch.yearOfAttendance = Number(trimmedSearch);
      } else {
        profileMatch.$text = { $search: trimmedSearch };
      }
    }

    // Aggregation Pipeline
    const alumniList = await UserProfile.aggregate([
      { $match: profileMatch },

      // Exclude the currently logged-in user
      { $match: { userId: { $ne: currentUserId } } },

      // Join with Auth table to check verification & online status
      {
        $lookup: {
          from: "userauths",
          localField: "userId",
          foreignField: "_id",
          as: "auth",
        },
      },
      { $unwind: "$auth" },
      { $match: { "auth.isVerified": true } },

      // Join with Settings table
      {
        $lookup: {
          from: "usersettings",
          localField: "userId",
          foreignField: "userId",
          as: "settings",
        },
      },
      { $unwind: "$settings" },
      { $match: settingsMatch },

      // Sorting: Online first, then Mentors, then Year
      {
        $sort: {
          "auth.isOnline": -1,
          "settings.isOpenToMentorship": -1,
          yearOfAttendance: -1,
        },
      },

      // Limits the payload size sent over the network
      { $limit: 50 },

      // ✅ REAL-TIME MUTUAL CONNECTIONS LOGIC
      {
        $lookup: {
          from: "userprofiles",
          let: {
            targetUserId: "$userId",
            targetYear: "$yearOfAttendance",
            targetIndustry: "$industry",
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ["$userId", currentUserId] }, // Not the current user
                    { $ne: ["$userId", "$$targetUserId"] }, // Not the target user
                    // Condition 1: Connected to Current User (Shares year or industry)
                    {
                      $or: [
                        { $eq: ["$yearOfAttendance", currentYear] },
                        {
                          $and: [
                            { $eq: ["$industry", currentInd] },
                            { $ne: ["$industry", null] },
                            { $ne: ["$industry", ""] },
                          ],
                        },
                      ],
                    },
                    // Condition 2: Connected to Target User (Shares year or industry)
                    {
                      $or: [
                        { $eq: ["$yearOfAttendance", "$$targetYear"] },
                        {
                          $and: [
                            { $eq: ["$industry", "$$targetIndustry"] },
                            { $ne: ["$$targetIndustry", null] },
                            { $ne: ["$$targetIndustry", ""] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { $limit: 5 }, // Only pull up to 5 to populate UI ("Name and 4 others")
            // ✅ FIX: Included `userId` and `_id` so clicking works perfectly
            {
              $project: {
                _id: "$userId",
                userId: 1,
                fullName: 1,
                profilePicture: 1,
                jobTitle: 1,
                organization: 1,
              },
            },
          ],
          as: "mutualConnections",
        },
      },

      // Project final fields
      {
        $project: {
          _id: "$userId",
          fullName: 1,
          profilePicture: 1,
          programmeTitle: 1,
          yearOfAttendance: 1,
          alumniId: 1,
          jobTitle: 1,
          organization: 1,
          bio: 1,
          linkedin: 1,
          phoneNumber: 1,
          industry: 1,
          city: 1,
          email: "$auth.email",
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
          isOpenToMentorship: "$settings.isOpenToMentorship",
          mutualConnections: 1,
        },
      },
    ]);

    res.json({ success: true, data: alumniList });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 2. SMART CAREER MATCH (AI-LITE)
// =========================================================
router.get("/smart-matches", verifyToken, async (req, res) => {
  try {
    const currentUserId = new mongoose.Types.ObjectId(req.user._id);

    const currentProfile = await UserProfile.findOne({ userId: currentUserId });
    if (!currentProfile)
      return res.status(404).json({ message: "User not found" });

    const userSkills = currentProfile.skills || [];
    const userIndustry = currentProfile.industry
      ? currentProfile.industry.toLowerCase()
      : "";

    // Variables for mutual connection lookup
    const currentYear = currentProfile.yearOfAttendance || -1;
    const currentInd = currentProfile.industry || "UNKNOWN_INDUSTRY_XYZ";

    const topMatches = await UserProfile.aggregate([
      { $match: { userId: { $ne: currentUserId } } },
      {
        $lookup: {
          from: "userauths",
          localField: "userId",
          foreignField: "_id",
          as: "auth",
        },
      },
      { $unwind: "$auth" },
      { $match: { "auth.isVerified": true } },
      {
        $lookup: {
          from: "usersettings",
          localField: "userId",
          foreignField: "userId",
          as: "settings",
        },
      },
      { $unwind: "$settings" },

      // Calculate scores (guarded against null/empty fields)
      {
        $addFields: {
          industryMatch: userIndustry
            ? {
                $cond: [
                  {
                    $eq: [
                      { $toLower: { $ifNull: ["$industry", ""] } },
                      userIndustry,
                    ],
                  },
                  10,
                  0,
                ],
              }
            : 0,
          programmeMatch:
            currentProfile.programmeTitle &&
            currentProfile.programmeTitle.trim() !== ""
              ? {
                  $cond: [
                    { $eq: ["$programmeTitle", currentProfile.programmeTitle] },
                    3,
                    0,
                  ],
                }
              : 0,
          yearMatch: currentProfile.yearOfAttendance
            ? {
                $cond: [
                  {
                    $eq: [
                      "$yearOfAttendance",
                      currentProfile.yearOfAttendance,
                    ],
                  },
                  2,
                  0,
                ],
              }
            : 0,
          skillMatch:
            userSkills.length > 0
              ? {
                  $multiply: [
                    {
                      $size: {
                        $setIntersection: [
                          { $ifNull: ["$skills", []] },
                          userSkills,
                        ],
                      },
                    },
                    2,
                  ],
                }
              : 0,
        },
      },
      {
        $addFields: {
          matchScore: {
            $add: [
              "$industryMatch",
              "$programmeMatch",
              "$yearMatch",
              "$skillMatch",
            ],
          },
        },
      },
      { $match: { matchScore: { $gt: 0 } } },
      { $sort: { matchScore: -1 } },
      { $limit: 15 },

      // ✅ REAL-TIME MUTUAL CONNECTIONS LOGIC (For Highlights)
      {
        $lookup: {
          from: "userprofiles",
          let: {
            targetUserId: "$userId",
            targetYear: "$yearOfAttendance",
            targetIndustry: "$industry",
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ["$userId", currentUserId] },
                    { $ne: ["$userId", "$$targetUserId"] },
                    {
                      $or: [
                        { $eq: ["$yearOfAttendance", currentYear] },
                        {
                          $and: [
                            { $eq: ["$industry", currentInd] },
                            { $ne: ["$industry", null] },
                            { $ne: ["$industry", ""] },
                          ],
                        },
                      ],
                    },
                    {
                      $or: [
                        { $eq: ["$yearOfAttendance", "$$targetYear"] },
                        {
                          $and: [
                            { $eq: ["$industry", "$$targetIndustry"] },
                            { $ne: ["$$targetIndustry", null] },
                            { $ne: ["$$targetIndustry", ""] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { $limit: 5 },
            // ✅ FIX: Included `userId` and `_id` here as well
            {
              $project: {
                _id: "$userId",
                userId: 1,
                fullName: 1,
                profilePicture: 1,
                jobTitle: 1,
                organization: 1,
              },
            },
          ],
          as: "mutualConnections",
        },
      },

      {
        $project: {
          _id: "$userId",
          fullName: 1,
          jobTitle: 1,
          organization: 1,
          profilePicture: 1,
          industry: 1,
          skills: 1,
          city: 1,
          programmeTitle: 1,
          yearOfAttendance: 1,
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
          isOpenToMentorship: "$settings.isOpenToMentorship",
          matchScore: 1,
          mutualConnections: 1,
        },
      },
    ]);

    res.json({ success: true, data: topMatches });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 3. ALUMNI NEAR ME (GEOLOCATION)
// =========================================================
router.get("/near-me", verifyToken, async (req, res) => {
  try {
    const currentUserId = new mongoose.Types.ObjectId(req.user._id);
    const { city } = req.query;

    const currentProfile = await UserProfile.findOne({ userId: currentUserId });
    const targetLocation =
      city || currentProfile?.city || currentProfile?.state;

    if (!targetLocation) {
      return res.json({
        success: true,
        data: [],
        message: "No location set in your profile.",
      });
    }

    const safeLocation = escapeRegex(targetLocation);

    const nearbyUsers = await UserProfile.aggregate([
      {
        $match: {
          userId: { $ne: currentUserId },
          $or: [
            { city: { $regex: new RegExp(safeLocation, "i") } },
            { state: { $regex: new RegExp(safeLocation, "i") } },
          ],
        },
      },
      {
        $lookup: {
          from: "userauths",
          localField: "userId",
          foreignField: "_id",
          as: "auth",
        },
      },
      { $unwind: "$auth" },
      { $match: { "auth.isVerified": true } },
      {
        $lookup: {
          from: "usersettings",
          localField: "userId",
          foreignField: "userId",
          as: "settings",
        },
      },
      { $unwind: "$settings" },
      { $match: { "settings.isLocationVisible": true } },
      { $limit: 30 },
      {
        $project: {
          _id: "$userId",
          fullName: 1,
          jobTitle: 1,
          organization: 1,
          profilePicture: 1,
          city: 1,
          state: 1,
          phoneNumber: 1,
          email: "$auth.email",
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
          isOpenToMentorship: "$settings.isOpenToMentorship",
        },
      },
    ]);

    res.json({ success: true, data: nearbyUsers, location: targetLocation });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 4. RECOMMENDATIONS (FOR CAROUSEL)
// =========================================================
router.get("/recommendations", verifyToken, async (req, res) => {
  try {
    const currentUserId = new mongoose.Types.ObjectId(req.user._id);

    const currentProfile = await UserProfile.findOne({ userId: currentUserId });
    if (!currentProfile)
      return res.status(404).json({ message: "Profile not found" });

    const { yearOfAttendance, programmeTitle } = currentProfile;
    const orConditions = [];
    if (yearOfAttendance) orConditions.push({ yearOfAttendance });
    if (programmeTitle && programmeTitle.trim() !== "") {
      orConditions.push({ programmeTitle });
    }

    const recMatch = { userId: { $ne: currentUserId } };
    if (orConditions.length > 0) recMatch.$or = orConditions;

    const matches = await UserProfile.aggregate([
      { $match: recMatch },
      {
        $lookup: {
          from: "userauths",
          localField: "userId",
          foreignField: "_id",
          as: "auth",
        },
      },
      { $unwind: "$auth" },
      { $match: { "auth.isVerified": true } },
      {
        $lookup: {
          from: "usersettings",
          localField: "userId",
          foreignField: "userId",
          as: "settings",
        },
      },
      { $unwind: "$settings" },
      { $limit: 10 },
      {
        $project: {
          _id: "$userId",
          fullName: 1,
          profilePicture: 1,
          jobTitle: 1,
          organization: 1,
          yearOfAttendance: 1,
          bio: 1,
          programmeTitle: 1,
          phoneNumber: 1,
          linkedin: 1,
          email: "$auth.email",
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
          isOpenToMentorship: "$settings.isOpenToMentorship",
          isPhoneVisible: "$settings.isPhoneVisible",
        },
      },
    ]);

    res.json({ success: true, matches });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 5. BIRTHDAY & ANNIVERSARY CELEBRATIONS
// =========================================================
router.get("/celebrations", verifyToken, async (req, res) => {
  try {
    const today = new Date();
    const day = today.getDate();
    const month = today.getMonth() + 1;
    const currentYear = today.getFullYear();

    const birthdays = await UserProfile.aggregate([
      {
        $match: {
          dateOfBirth: { $exists: true, $ne: null },
        },
      },
      {
        $lookup: {
          from: "usersettings",
          localField: "userId",
          foreignField: "userId",
          as: "settings",
        },
      },
      {
        $unwind: {
          path: "$settings",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $project: {
          _id: "$userId",
          userId: 1,
          fullName: 1,
          profilePicture: 1,
          jobTitle: 1,
          dobDay: { $dayOfMonth: "$dateOfBirth" },
          dobMonth: { $month: "$dateOfBirth" },
          isVisible: { $ifNull: ["$settings.isBirthdayVisible", true] },
        },
      },
      {
        $match: {
          dobDay: day,
          dobMonth: month,
          isVisible: true,
        },
      },
    ]);

    const milestoneYears = [];
    for (let i = 5; i <= 60; i += 5) {
      milestoneYears.push(currentYear - i);
    }

    const anniversaries = await UserProfile.aggregate([
      {
        $match: {
          yearOfAttendance: { $in: milestoneYears },
        },
      },
      {
        $group: {
          _id: "$yearOfAttendance",
          count: { $sum: 1 },
          representativeImages: { $push: "$profilePicture" },
        },
      },
      {
        $project: {
          year: "$_id",
          yearsAgo: { $subtract: [currentYear, "$_id"] },
          count: 1,
          images: { $slice: ["$representativeImages", 3] },
        },
      },
      { $sort: { year: -1 } },
    ]);

    res.json({
      success: true,
      data: {
        birthdays,
        anniversaries,
      },
    });
  } catch (err) {
    console.error("Celebration Error:", err);
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 6. SINGLE ALUMNI DETAILS
// =========================================================
router.get("/:userId", verifyToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const [auth, profile, settings] = await Promise.all([
      UserAuth.findById(req.params.userId).select(
        "email isOnline lastSeen isVerified",
      ),
      UserProfile.findOne({ userId: req.params.userId }),
      UserSettings.findOne({ userId: req.params.userId }),
    ]);

    if (!profile || !auth)
      return res.status(404).json({ message: "User not found" });

    const profileObj = profile.toObject();
    const settingsObj = settings ? settings.toObject() : {};
    delete profileObj._id;
    delete settingsObj._id;

    const fullDetails = {
      ...profileObj,
      ...settingsObj,
      _id: auth._id,
      userId: auth._id,
      email: auth.email,
      isOnline: auth.isOnline,
      lastSeen: auth.lastSeen,
      isVerified: auth.isVerified,
    };

    res.json({ success: true, data: fullDetails });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 7. VERIFICATION ENDPOINT (PUBLIC)
// =========================================================
router.get("/verify/:id", verifyIdLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    // Only convert the first two hyphens (ASC-YYYY-XXXX) so fallback suffixes like FB-1234 stay intact
    const formattedId = decodeURIComponent(id)
      .trim()
      .replace(/^([^-]+)-([^-]+)-/, "$1/$2/");

    const profile = await UserProfile.findOne({ alumniId: formattedId });
    if (!profile) return res.status(404).json({ message: "ID not found" });

    const auth = await UserAuth.findById(profile.userId);

    const publicProfile = {
      fullName: profile.fullName,
      profilePicture: profile.profilePicture,
      programmeTitle: profile.programmeTitle,
      yearOfAttendance: profile.yearOfAttendance,
      alumniId: profile.alumniId,
      status: auth?.isVerified ? "Active" : "Pending",
      jobTitle: profile.jobTitle,
      organization: profile.organization,
    };

    res.json(publicProfile);
  } catch (err) {
    res.status(500).json({ message: "Server Error" });
  }
});

module.exports = router;
