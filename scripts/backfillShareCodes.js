require("dotenv").config();
const mongoose = require("mongoose");
const UserProfile = require("../models/UserProfile");
const UpdatePost = require("../models/UpdatePost");
const Event = require("../models/Event");
const Programme = require("../models/Programme");
const { generateShortCode, generateSlugCode } = require("../utils/shareCode");

const assignUniqueCode = async (Model, doc, makeCode) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = makeCode();
    try {
      await Model.updateOne(
        { _id: doc._id, $or: [{ shareCode: { $exists: false } }, { shareCode: "" }] },
        { $set: { shareCode: code } },
      );
      return true;
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }
  return false;
};

const backfillModel = async (label, Model, selectField, makeCode) => {
  const missingFilter = {
    $or: [{ shareCode: { $exists: false } }, { shareCode: null }, { shareCode: "" }],
  };
  const docs = await Model.find(missingFilter).select(`_id ${selectField}`).lean();
  let updated = 0;

  for (const doc of docs) {
    const ok = await assignUniqueCode(Model, doc, () => makeCode(doc));
    if (ok) updated++;
  }
  console.log(`✅ ${label}: backfilled ${updated}/${docs.length}`);
};

(async () => {
  try {
    await mongoose.connect(process.env.DB_CONNECT);
    console.log("Connected to MongoDB. Starting shareCode backfill...");

    await backfillModel("UserProfile", UserProfile, "fullName", (d) =>
      generateSlugCode(d.fullName, 4, 24),
    );
    await backfillModel("UpdatePost", UpdatePost, "_id", () =>
      generateShortCode(8),
    );
    await backfillModel("Event", Event, "title", (d) =>
      generateSlugCode(d.title, 4, 28),
    );
    await backfillModel("Programme", Programme, "title", (d) =>
      generateSlugCode(d.title, 4, 28),
    );

    console.log("🎉 Backfill complete.");
    process.exit(0);
  } catch (err) {
    console.error("❌ Backfill failed:", err);
    process.exit(1);
  }
})();