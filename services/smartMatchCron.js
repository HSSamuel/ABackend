const cron = require("node-cron");
const UserProfile = require("../models/UserProfile");
const UserAuth = require("../models/UserAuth");
const logger = require("../utils/logger");
const { sendPersonalNotification } = require("../utils/notificationHandler");

const runWeeklySmartMatch = () => {
  // Runs every Tuesday at 9:00 AM WAT (Africa/Lagos)
  cron.schedule(
    "0 9 * * 2",
    async () => {
      logger.info("🤖 Starting Weekly Smart Match Engine...");

      try {
        const activeUsers = await UserAuth.find({
          fcmTokens: { $exists: true, $not: { $size: 0 } },
          isVerified: true,
        })
          .select("_id")
          .lean();

        let pushCount = 0;

        for (const authUser of activeUsers) {
          const currentUserProfile = await UserProfile.findOne({
            userId: authUser._id,
          })
            .select("programmeTitle yearOfAttendance skills organization")
            .lean();
          if (!currentUserProfile) continue;

          const userProgramme = (currentUserProfile.programmeTitle || "").trim();
          const userYear = currentUserProfile.yearOfAttendance || null;
          const userSkills = Array.isArray(currentUserProfile.skills)
            ? currentUserProfile.skills.filter(Boolean)
            : [];

          if (!userProgramme && !userYear && userSkills.length === 0) continue;

          const matchPipeline = [
            { $match: { userId: { $ne: authUser._id } } },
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
                programmeScore: userProgramme
                  ? {
                      $cond: [{ $eq: ["$programmeTitle", userProgramme] }, 5, 0],
                    }
                  : 0,
                yearScore: userYear
                  ? {
                      $cond: [{ $eq: ["$yearOfAttendance", userYear] }, 3, 0],
                    }
                  : 0,
                skillScore:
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
                totalScore: {
                  $add: ["$programmeScore", "$yearScore", "$skillScore"],
                },
              },
            },
            { $match: { totalScore: { $gt: 0 } } },
            { $sort: { totalScore: -1 } },
            { $limit: 1 },
          ];

          const topMatchResult = await UserProfile.aggregate(matchPipeline);

          if (topMatchResult.length > 0) {
            const match = topMatchResult[0];
            const title = "New Alumni Match";
            const body = `You share an ASCON background with ${match.fullName}. Tap to connect!`;

            await sendPersonalNotification(
              authUser._id.toString(),
              title,
              body,
              {
                type: "new_match",
                route: "alumni_detail",
                profileId: match._id.toString(),
                userId: match.userId.toString(),
                id: match.userId.toString(),
                fullName: match.fullName || "Alumni Member",
                image: match.profilePicture || "",
                profilePicture: match.profilePicture || "",
              },
            );
            pushCount++;
          }
        }

        logger.info(
          `✅ Smart Match Engine Complete. Sent ${pushCount} personalized pushes.`,
        );
      } catch (error) {
        logger.error("❌ Smart Match Engine Failed:", error);
      }
    },
    { timezone: "Africa/Lagos" },
  );
};

module.exports = runWeeklySmartMatch;