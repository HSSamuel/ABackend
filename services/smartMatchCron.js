const cron = require("node-cron");
const mongoose = require("mongoose");
const UserProfile = require("../models/UserProfile");
const UserAuth = require("../models/UserAuth");
const logger = require("../utils/logger");
const { sendPersonalNotification } = require("../utils/notificationHandler");

const cronLockSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 12 }, // 12h TTL
});
const CronLock =
  mongoose.models.CronLock || mongoose.model("CronLock", cronLockSchema);

const yieldToEventLoop = () =>
  new Promise((resolve) => setImmediate(resolve));

const runWeeklySmartMatch = () => {
  // Runs every Tuesday at 9:00 AM WAT (Africa/Lagos)
  return cron.schedule(
    "0 9 * * 2",
    async () => {
      const runDateKey = new Date().toISOString().slice(0, 10);
      const lockId = `smart_match_${runDateKey}`;
      try {
        await CronLock.create({ _id: lockId });
      } catch (lockErr) {
        if (lockErr.code === 11000) {
          logger.info(
            `⏭️ Smart Match Engine already acquired by another instance (${lockId}).`,
          );
          return;
        }
        logger.error(`❌ Smart Match lock error: ${lockErr.message}`);
        return;
      }

      logger.info("🤖 Starting Weekly Smart Match Engine...");

      try {
        // 1. Fetch all verified users (and identify which have active FCM tokens) in 2 bulk reads
        const [verifiedUsers, allProfiles] = await Promise.all([
          UserAuth.find({ isVerified: true })
            .select("_id +fcmTokens")
            .lean(),
          UserProfile.find({})
            .select("_id userId fullName profilePicture programmeTitle yearOfAttendance skills")
            .lean(),
        ]);

        const verifiedIdSet = new Set(
          verifiedUsers.map((u) => u._id.toString()),
        );
        const pushableIdSet = new Set(
          verifiedUsers
            .filter((u) => Array.isArray(u.fcmTokens) && u.fcmTokens.length > 0)
            .map((u) => u._id.toString()),
        );

        const verifiedProfiles = allProfiles
          .filter((p) => p.userId && verifiedIdSet.has(p.userId.toString()))
          .map((p) => {
            const rawProg = (p.programmeTitle || "").trim().toLowerCase();
            return {
              ...p,
              uidStr: p.userId.toString(),
              cleanProg: rawProg && rawProg !== "other" ? rawProg : "",
              skillSet: new Set(
              Array.isArray(p.skills)
                ? p.skills
                    .map((s) => (typeof s === "string" ? s.trim().toLowerCase() : ""))
                    .filter(Boolean)
                : [],
              ),
            };
          });

        // Pre-build inverted indexes (including normalized skills) for near-linear candidate lookup
        const byYear = new Map();
        const byProg = new Map();
        const bySkill = new Map();
        for (const p of verifiedProfiles) {
          if (p.yearOfAttendance) {
            if (!byYear.has(p.yearOfAttendance)) byYear.set(p.yearOfAttendance, []);
            byYear.get(p.yearOfAttendance).push(p);
          }
          if (p.cleanProg) {
            if (!byProg.has(p.cleanProg)) byProg.set(p.cleanProg, []);
            byProg.get(p.cleanProg).push(p);
          }
          for (const skill of p.skillSet) {
            if (!bySkill.has(skill)) bySkill.set(skill, []);
            bySkill.get(skill).push(p);
          }
        }

        const notificationsToSend = [];
        let processedUsers = 0;

        for (const user of verifiedProfiles) {
          processedUsers++;
          if (processedUsers % 100 === 0) {
            await yieldToEventLoop();
          }
          if (!pushableIdSet.has(user.uidStr)) continue;
          if (!user.cleanProg && !user.yearOfAttendance && user.skillSet.size === 0) {
            continue;
          }

          const candidateSet = new Set();
          if (user.yearOfAttendance && byYear.has(user.yearOfAttendance)) {
            byYear.get(user.yearOfAttendance).forEach((c) => candidateSet.add(c));
          }
          if (user.cleanProg && byProg.has(user.cleanProg)) {
            byProg.get(user.cleanProg).forEach((c) => candidateSet.add(c));
          }
          for (const skill of user.skillSet) {
            if (bySkill.has(skill)) {
              bySkill.get(skill).forEach((c) => candidateSet.add(c));
            }
          }

          let bestScore = 0;
          let topMatches = [];

          for (const candidate of candidateSet) {
            if (candidate.uidStr === user.uidStr) continue;
            let score = 0;
            if (user.cleanProg && candidate.cleanProg === user.cleanProg) score += 5;
            if (user.yearOfAttendance && candidate.yearOfAttendance === user.yearOfAttendance) {
              score += 3;
            }
            if (user.skillSet.size > 0 && candidate.skillSet.size > 0) {
              for (const s of user.skillSet) {
                if (candidate.skillSet.has(s)) score += 2;
              }
            }

            if (score > bestScore) {
              bestScore = score;
              topMatches = [candidate];
            } else if (score > 0 && score === bestScore) {
              topMatches.push(candidate);
            }
          }

          if (topMatches.length > 0) {
            // Randomly pick among equal top matches so users discover new peers each week
            const match =
              topMatches[Math.floor(Math.random() * topMatches.length)];
            notificationsToSend.push({
              targetUid: user.uidStr,
              match,
            });
          }
        }

        let pushCount = 0;
        const BATCH_SIZE = 25;
        for (let i = 0; i < notificationsToSend.length; i += BATCH_SIZE) {
          const batch = notificationsToSend.slice(i, i + BATCH_SIZE);
          const results = await Promise.allSettled(
            batch.map(({ targetUid, match }) =>
              sendPersonalNotification(
                targetUid,
                "New Alumni Match",
                `You share an ASCON background with ${match.fullName || "an alumnus"}. Tap to connect!`,
                {
                  type: "new_match",
                  route: "alumni_detail",
                  profileId: match._id.toString(),
                  userId: match.uidStr,
                  id: match.uidStr,
                  fullName: match.fullName || "Alumni Member",
                  image: match.profilePicture || "",
                  profilePicture: match.profilePicture || "",
                },
              ),
            ),
          );
          pushCount += results.filter(
            (r) => r.status === "fulfilled" && r.value?.delivered,
          ).length;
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