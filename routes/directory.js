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
// ⚡ HELPER: BATCHED MUTUAL CONNECTIONS (1 indexed query vs N correlated $lookups)
// =========================================================
const isSpecificProgramme = (prog) => {
  const clean = (prog || "").trim();
  return clean.length > 0 && clean.toLowerCase() !== "other";
};

const attachMutualConnections = async (
  alumniList,
  currentUserId,
  currentYear,
  currentProg,
) => {
  if (!Array.isArray(alumniList) || alumniList.length === 0) return alumniList;

  const validProg = isSpecificProgramme(currentProg) ? currentProg.trim() : "";
  const myOr = [];
  if (currentYear > 0) myOr.push({ yearOfAttendance: currentYear });
  if (validProg) myOr.push({ programmeTitle: validProg });
  if (myOr.length === 0) {
    return alumniList.map((a) => ({ ...a, mutualConnections: [] }));
  }

  const rawPeers = await UserProfile.find({
    userId: { $ne: currentUserId },
    $or: myOr,
  })
    .select(
      "userId fullName profilePicture jobTitle organization yearOfAttendance programmeTitle",
    )
    .limit(500)
    .lean();

  const verifiedAuths =
    rawPeers.length > 0
      ? await UserAuth.find({
          _id: { $in: rawPeers.map((p) => p.userId) },
          isVerified: true,
        })
          .select("_id")
          .lean()
      : [];
  const verifiedSet = new Set(verifiedAuths.map((a) => a._id.toString()));
  const myPeers = rawPeers.filter((p) => verifiedSet.has(p.userId.toString()));

  const peersByYear = new Map();
  const peersByProg = new Map();

  for (const peer of myPeers) {
    const uidStr = peer.userId.toString();
    const summary = {
      _id: peer.userId,
      userId: peer.userId,
      fullName: peer.fullName,
      profilePicture: peer.profilePicture,
      jobTitle: peer.jobTitle,
      organization: peer.organization,
    };

    if (peer.yearOfAttendance != null) {
      if (!peersByYear.has(peer.yearOfAttendance)) {
        peersByYear.set(peer.yearOfAttendance, []);
      }
      peersByYear.get(peer.yearOfAttendance).push({ uidStr, summary });
    }
    const pProg = (peer.programmeTitle || "").trim();
    if (isSpecificProgramme(pProg)) {
      if (!peersByProg.has(pProg)) {
        peersByProg.set(pProg, []);
      }
      peersByProg.get(pProg).push({ uidStr, summary });
    }
  }

  return alumniList.map((alumnus) => {
    const targetUidStr = (alumnus.userId || alumnus._id).toString();
    const seen = new Set([targetUidStr]);
    const mutuals = [];

    const addFromList = (list) => {
      if (!list) return;
      for (const item of list) {
        if (mutuals.length >= 5) break;
        if (!seen.has(item.uidStr)) {
          seen.add(item.uidStr);
          mutuals.push(item.summary);
        }
      }
    };

    if (alumnus.yearOfAttendance != null) {
      addFromList(peersByYear.get(alumnus.yearOfAttendance));
    }
    const targetProg = (alumnus.programmeTitle || "").trim();
    if (mutuals.length < 5 && targetProg) {
      addFromList(peersByProg.get(targetProg));
    }

    return { ...alumnus, mutualConnections: mutuals };
  });
};

// =========================================================
// 1. DIRECTORY SEARCH (PROTECTED)
// =========================================================
router.get("/", verifyToken, async (req, res) => {
  try {
    const { search, classmates } = req.query;
    const limit = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit, 10) || 50),
    );
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    const currentUserId = new mongoose.Types.ObjectId(req.user._id);
    const currentUser = await UserProfile.findOne({ userId: currentUserId })
      .select("yearOfAttendance programmeTitle")
      .lean();

    const currentYear = currentUser?.yearOfAttendance || -1;
    const currentProg = (currentUser?.programmeTitle || "").trim();

    const andConditions = [{ userId: { $ne: currentUserId } }];

    if (classmates === "true") {
      andConditions.push({ yearOfAttendance: currentYear });
    }

    const trimmedSearch = typeof search === "string" ? search.trim() : "";
    if (trimmedSearch) {
      if (/^\d{4}$/.test(trimmedSearch)) {
        andConditions.push({ yearOfAttendance: Number(trimmedSearch) });
      } else {
        const safeRegex = new RegExp(escapeRegex(trimmedSearch), "i");
        andConditions.push({
          $or: [
            { fullName: safeRegex },
            { jobTitle: safeRegex },
            { organization: safeRegex },
            { programmeTitle: safeRegex },
            { alumniId: safeRegex },
          ],
        });
      }
    }

    const rawRows = await UserProfile.aggregate([
      { $match: { $and: andConditions } },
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
        $sort: {
          "auth.isOnline": -1,
          yearOfAttendance: -1,
          fullName: 1,
        },
      },
      { $skip: skip },
      { $limit: limit + 1 },
      {
        $project: {
          _id: "$userId",
          userId: 1,
          fullName: 1,
          profilePicture: 1,
          programmeTitle: 1,
          customProgramme: 1,
          yearOfAttendance: 1,
          alumniId: 1,
          jobTitle: 1,
          organization: 1,
          skills: 1,
          bio: 1,
          email: "$auth.email",
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
        },
      },
    ]);

    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const alumniList = await attachMutualConnections(
      pageRows,
      currentUserId,
      currentYear,
      currentProg,
    );

    res.json({ success: true, data: alumniList, page, limit, hasMore });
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

    const userSkills = Array.isArray(currentProfile.skills)
      ? currentProfile.skills.filter(Boolean)
      : [];
    const currentYear = currentProfile.yearOfAttendance || -1;
    const rawProg = (currentProfile.programmeTitle || "").trim();
    const currentProg = isSpecificProgramme(rawProg) ? rawProg : "";

    const orFilters = [];
    if (currentYear > 0) orFilters.push({ yearOfAttendance: currentYear });
    if (currentProg) orFilters.push({ programmeTitle: currentProg });
    if (userSkills.length > 0) orFilters.push({ skills: { $in: userSkills } });

    if (orFilters.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const topMatches = await UserProfile.aggregate([
      {
        $match: {
          userId: { $ne: currentUserId },
          $or: orFilters,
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
        $addFields: {
          programmeMatch: currentProg
            ? { $cond: [{ $eq: ["$programmeTitle", currentProg] }, 5, 0] }
            : 0,
          yearMatch:
            currentYear > 0
              ? { $cond: [{ $eq: ["$yearOfAttendance", currentYear] }, 3, 0] }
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
            $add: ["$programmeMatch", "$yearMatch", "$skillMatch"],
          },
        },
      },
      { $match: { matchScore: { $gt: 0 } } },
      { $sort: { matchScore: -1, "auth.isOnline": -1 } },
      { $limit: 15 },
      {
        $project: {
          _id: "$userId",
          userId: 1,
          fullName: 1,
          jobTitle: 1,
          organization: 1,
          profilePicture: 1,
          skills: 1,
          programmeTitle: 1,
          customProgramme: 1,
          yearOfAttendance: 1,
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
          matchScore: 1,
        },
      },
    ]);

    const enrichedMatches = await attachMutualConnections(
      topMatches,
      currentUserId,
      currentYear,
      currentProg,
    );

    res.json({ success: true, data: enrichedMatches });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 3. ALUMNI NEAR ME (Location fields not collected in current schema)
// =========================================================
router.get("/near-me", verifyToken, async (req, res) => {
  const rawCity = typeof req.query.city === "string" ? req.query.city.trim() : "";
  res.json({
    success: true,
    data: [],
    location: rawCity || null,
    message: "Location directory is not currently enabled.",
  });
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
    if (isSpecificProgramme(programmeTitle)) {
      orConditions.push({ programmeTitle: programmeTitle.trim() });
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
      { $limit: 10 },
      {
        $project: {
          _id: "$userId",
          userId: 1,
          fullName: 1,
          profilePicture: 1,
          jobTitle: 1,
          organization: 1,
          yearOfAttendance: 1,
          bio: 1,
          programmeTitle: 1,
          customProgramme: 1,
          email: "$auth.email",
          isOnline: "$auth.isOnline",
          lastSeen: "$auth.lastSeen",
        },
      },
    ]);

    res.json({ success: true, matches });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 5. ANNIVERSARY CELEBRATIONS
// =========================================================
router.get("/celebrations", verifyToken, async (req, res) => {
  try {
    const currentYear = new Date().getFullYear();
    // Birthdays are not stored in UserProfile; return empty array without scanning the collection
    const birthdays = [];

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
          images: {
            $slice: [
              {
                $filter: {
                  input: "$representativeImages",
                  as: "img",
                  cond: {
                    $and: [
                      { $ne: ["$$img", null] },
                      { $ne: ["$$img", ""] },
                    ],
                  },
                },
              },
              3,
            ],
          },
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

    if (!profile || !auth || auth.isVerified === false)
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
    let decoded;
    try {
      decoded = decodeURIComponent(id);
    } catch {
      return res.status(400).json({ message: "Malformed ID" });
    }
    // Only convert the first two hyphens (ASC-YYYY-XXXX) so fallback suffixes like FALLBACK-... stay intact
    const formattedId = decoded
      .trim()
      .replace(/^([^-]+)-([^-]+)-/, "$1/$2/");

    const profile = await UserProfile.findOne({ alumniId: formattedId });
    if (!profile) return res.status(404).json({ message: "ID not found" });

    const auth = await UserAuth.findById(profile.userId)
      .select("isVerified")
      .lean();
    const isActive = Boolean(auth?.isVerified);

    const publicProfile = isActive
      ? {
          fullName: profile.fullName,
          profilePicture: profile.profilePicture,
          programmeTitle: profile.programmeTitle,
          yearOfAttendance: profile.yearOfAttendance,
          alumniId: profile.alumniId,
          status: "Active",
          jobTitle: profile.jobTitle,
          organization: profile.organization,
        }
      : {
          fullName: "Verification Pending",
          profilePicture: "",
          programmeTitle: profile.programmeTitle || "",
          yearOfAttendance: profile.yearOfAttendance || null,
          alumniId: profile.alumniId,
          status: "Pending",
          jobTitle: "",
          organization: "",
        };

    res.json(publicProfile);
  } catch (err) {
    res.status(500).json({ message: "Server Error" });
  }
});

module.exports = router;
