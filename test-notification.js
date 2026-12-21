require("dotenv").config();
const mongoose = require("mongoose");
const {
  sendPersonalNotification,
  sendBroadcastNotification,
} = require("./utils/notificationHandler");

// ✅ FIX: Import the correct split models
const UserAuth = require("./models/UserAuth");
const UserProfile = require("./models/UserProfile");

const emailFlagIndex = process.argv.indexOf("--email");
const targetEmail =
  emailFlagIndex !== -1 ? process.argv[emailFlagIndex + 1]?.toLowerCase().trim() : null;
const allowBroadcast = process.argv.includes("--broadcast");

if (process.env.NODE_ENV === "production") {
  console.error("🚫 Aborted: Refusing to run test-notification.js in production.");
  process.exit(1);
}

if (!targetEmail) {
  console.error(
    "Usage: node test-notification.js --email test@example.com [--broadcast]",
  );
  process.exit(1);
}

const runTest = async () => {
  try {
    console.log("⏳ Connecting to MongoDB...");
    await mongoose.connect(process.env.DB_CONNECT);
    console.log("📦 Connected to MongoDB Successfully!");

    const authUser = await UserAuth.findOne({ email: targetEmail }).select(
      "_id email +fcmTokens",
    );

    if (!authUser) {
      console.error(`❌ No user found with email: ${targetEmail}`);
      await mongoose.connection.close();
      process.exit(1);
    }

    if (!authUser.fcmTokens || authUser.fcmTokens.length === 0) {
      console.log(`⚠️ User ${targetEmail} has no active FCM tokens.`);
    } else {
      const profile = await UserProfile.findOne({ userId: authUser._id }).lean();
      const name = profile ? profile.fullName : "Unknown User";

      console.log(`🚀 Sending personal test to: ${name} (${authUser.email})...`);
      await sendPersonalNotification(
        authUser._id,
        "Test Internal Alert 🔔",
        `Hello ${name}, your ASCON Notification is working!`,
        { route: "profile", status: "testing" },
      );
    }

    if (allowBroadcast) {
      console.log("\n📢 Sending Broadcast test (--broadcast flag detected)...");
      await sendBroadcastNotification(
        "Public Announcement 🏛️",
        "This is a broadcast test from the ASCON Backend.",
      );
    }

    console.log("\n✅ Test sequence complete.");
    await mongoose.connection.close();
    process.exit(0);
  } catch (error) {
    console.error("💥 Test Script Crashed:", error);
    process.exit(1);
  }
};

runTest();
