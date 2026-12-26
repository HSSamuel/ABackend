require("dotenv").config();
const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");

const runMigration = async () => {
  if (!process.env.DB_CONNECT) {
    console.error("❌ Missing DB_CONNECT environment variable.");
    process.exit(1);
  }

  await mongoose.connect(process.env.DB_CONNECT);
  console.log("✅ Connected to MongoDB.");

  try {
    const settingsCollection = mongoose.connection.collection("usersettings");
    const seenDocs = await settingsCollection
      .find({ hasSeenWelcome: true }, { projection: { userId: 1 } })
      .toArray();

    if (seenDocs.length === 0) {
      console.log("ℹ️ No usersettings documents with hasSeenWelcome=true found.");
    } else {
      const userIds = seenDocs.map((d) => d.userId).filter(Boolean);
      const res = await UserAuth.updateMany(
        { _id: { $in: userIds } },
        { $set: { hasSeenWelcome: true } },
      );
      console.log(
        `✅ Migrated hasSeenWelcome=true for ${res.modifiedCount} of ${userIds.length} user(s).`,
      );
    }
  } finally {
    await mongoose.connection.close();
    console.log("🛑 MongoDB connection closed.");
  }
};

runMigration().catch((err) => {
  console.error("❌ Migration failed:", err);
  process.exit(1);
});