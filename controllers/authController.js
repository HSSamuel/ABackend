const mongoose = require("mongoose");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const UserSettings = require("../models/UserSettings");
const Group = require("../models/Group");
const Conversation = require("../models/Conversation");

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { OAuth2Client } = require("google-auth-library");
const Joi = require("joi");
const axios = require("axios");
const { MailerSend, EmailParams, Sender, Recipient } = require("mailersend");
const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/AppError");

// ✅ ID Generator & Notifications
const { generateAlumniId } = require("../utils/idGenerator");
const { notifyPeersOfNewUser } = require("../utils/notificationHandler");
const { cloudinary } = require("../config/cloudinary");

const escapeHtml = (str) =>
  String(str ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);

const hashToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

const signRefreshToken = (userId) =>
  jwt.sign(
    {
      _id: userId,
      type: "refresh",
      jti: crypto.randomBytes(16).toString("hex"),
    },
    process.env.REFRESH_SECRET,
    { expiresIn: "30d" },
  );

const cleanupUploadedFile = async (file) => {
  if (!file || !file.filename) return;
  try {
    await cloudinary.uploader.destroy(file.filename);
  } catch (err) {
    console.error("Failed to cleanup orphaned upload:", err.message);
  }
};

// --------------------------------------------------------------------------
// 1. AUTH & MAILER CLIENTS
// --------------------------------------------------------------------------
const authClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const mailerSend = new MailerSend({
  apiKey: process.env.MAILERSEND_API_KEY,
});

const htmlToPlainText = (html) =>
  String(html ?? "")
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi,
      (_, href, label) => {
        const cleanLabel = label.replace(/<[^>]*>?/gm, "").trim();
        return cleanLabel ? `${cleanLabel} (${href})` : href;
      },
    )
    .replace(/<[^>]*>?/gm, "")
    .replace(/&copy;/g, "(c)")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const sendEmailViaMailerSend = async (
  toEmail,
  toName,
  subject,
  htmlContent,
  textContent = null,
) => {
  if (!process.env.MAILERSEND_API_KEY) {
    console.warn(
      `⚠️ Email Service Not Configured: MAILERSEND_API_KEY is missing.`,
    );
    throw new Error("Email Service Not Configured");
  }

  try {
    const sentFrom = new Sender(
      process.env.EMAIL_FROM || "alerts@asconalumni.org",
      "ASCON Alumni",
    );
    const recipients = [new Recipient(toEmail, toName)];

    const emailParams = new EmailParams()
      .setFrom(sentFrom)
      .setTo(recipients)
      .setSubject(subject)
      .setHtml(htmlContent)
      .setText(textContent || htmlToPlainText(htmlContent));

    const response = await mailerSend.email.send(emailParams);
    return response;
  } catch (error) {
    console.error("MailerSend Error:", error);
    throw error;
  }
};

// --------------------------------------------------------------------------
// 2. VALIDATION SCHEMAS
// --------------------------------------------------------------------------
const registerSchema = Joi.object({
  fullName: Joi.string().trim().min(2).max(100).required(),
  email: Joi.string().trim().min(6).max(255).required().email(),
  password: Joi.string().min(6).max(72).required(),
  programmeTitle: Joi.string().trim().max(200).required(),
  yearOfAttendance: Joi.number()
    .integer()
    .min(1973)
    .max(new Date().getFullYear() + 1)
    .required(),
  customProgramme: Joi.string().trim().max(200).optional().allow(""),
  jobTitle: Joi.string().trim().max(150).optional().allow(""),
  organization: Joi.string().trim().max(200).optional().allow(""),
  bio: Joi.string().trim().max(1000).optional().allow(""),
  googleToken: Joi.string().optional().allow(null, ""),
  fcmToken: Joi.string().max(512).optional().allow(null, ""),
});

const loginSchema = Joi.object({
  email: Joi.string().trim().min(6).max(255).required().email(),
  password: Joi.string().min(6).max(72).required(),
  fcmToken: Joi.string().max(512).optional().allow("", null),
});

const manageFcmToken = async (userId, token) => {
  if (!token || typeof token !== "string" || token.trim() === "") return;
  const cleanToken = token.trim();
  // Remove token from any other account on a shared device and dedupe on current user
  await UserAuth.updateMany(
    { fcmTokens: cleanToken },
    { $pull: { fcmTokens: cleanToken } },
  );
  await UserAuth.findByIdAndUpdate(userId, {
    $push: { fcmTokens: { $each: [cleanToken], $position: 0, $slice: 5 } },
  });
};

// --------------------------------------------------------------------------
// 3. REGISTER
// --------------------------------------------------------------------------
exports.register = asyncHandler(async (req, res) => {
  const { error, value } = registerSchema.validate(req.body);
  if (error) {
    await cleanupUploadedFile(req.file);
    throw new AppError(error.details[0].message, 400);
  }

  const email = value.email.toLowerCase().trim();
  const {
    fullName,
    password,
    fcmToken,
    programmeTitle,
    yearOfAttendance,
    customProgramme,
    jobTitle,
    organization,
    bio,
  } = value;

  const emailExist = await UserAuth.findOne({ email }).select("_id").lean();
  if (emailExist) {
    await cleanupUploadedFile(req.file);
    throw new AppError("Email already registered. Please Login.", 400);
  }

  const generatedAlumniId = await generateAlumniId(yearOfAttendance);

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const newAuthId = new mongoose.Types.ObjectId();
    const refreshToken = signRefreshToken(newAuthId);
    const cleanFcm = fcmToken && fcmToken.trim() !== "" ? fcmToken.trim() : null;
    if (cleanFcm) {
      await UserAuth.updateMany(
        { fcmTokens: cleanFcm },
        { $pull: { fcmTokens: cleanFcm } },
        { session },
      );
    }

    const newUserAuth = new UserAuth({
      _id: newAuthId,
      email: email,
      password: hashedPassword,
      isVerified: true,
      provider: "local",
      fcmTokens: cleanFcm ? [cleanFcm] : [],
      refreshTokens: [hashToken(refreshToken)],
      isOnline: true,
    });
    const savedAuth = await newUserAuth.save({ session });

    const profilePicUrl = req.file ? req.file.path : "";

    const newUserProfile = new UserProfile({
      userId: savedAuth._id,
      fullName,
      programmeTitle,
      yearOfAttendance,
      customProgramme,
      jobTitle,
      organization,
      bio,
      profilePicture: profilePicUrl,
      alumniId: generatedAlumniId,
    });
    await newUserProfile.save({ session });

    const newUserSettings = new UserSettings({
      userId: savedAuth._id,
      hasSeenWelcome: false,
    });
    await newUserSettings.save({ session });

    await session.commitTransaction();
    session.endSession();

    const newGroupName = `Class of ${yearOfAttendance}`;
    (async () => {
      let grp;
      try {
        grp = await Group.findOneAndUpdate(
          { name: newGroupName, type: "Class" },
          {
            $addToSet: { members: savedAuth._id },
            $setOnInsert: {
              description: `Official group for the ${newGroupName}`,
            },
          },
          { upsert: true, new: true },
        );
      } catch (groupErr) {
        if (groupErr.code === 11000) {
          grp = await Group.findOneAndUpdate(
            { name: newGroupName, type: "Class" },
            { $addToSet: { members: savedAuth._id } },
            { new: true },
          );
        } else {
          throw groupErr;
        }
      }
      if (grp) {
        await Conversation.updateOne(
          { groupId: grp._id },
          { $addToSet: { participants: savedAuth._id } },
        );
      }
    })().catch((e) => console.error("Group Sync Error:", e));

    if (req.io) req.io.emit("admin_stats_update", { type: "NEW_USER" });

    const safeNameHtml = escapeHtml(fullName);
    const safeAlumniIdHtml = escapeHtml(generatedAlumniId);
    const emailHtmlContent = `
      <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 25px; border: 1px solid #eaeaea; border-radius: 12px; background-color: #ffffff;">
          <div style="text-align: center; margin-bottom: 25px;">
              <h2 style="color: #1B5E3A; margin: 0; font-size: 24px; letter-spacing: -0.5px;">ASCON Alumni Connect</h2>
          </div>
          
          <h3 style="color: #333333; font-size: 20px;">Hello ${safeNameHtml},</h3>
          
          <p style="color: #555555; line-height: 1.6; font-size: 15px;">
              Welcome to the official digital platform for the <a href="https://ascon.gov.ng" target="_blank" style="color: #1B5E3A; text-decoration: none;"><strong>Administrative Staff College of Nigeria (ASCON)</strong></a> Alumni! We are thrilled to have you join our growing network of esteemed professionals and public administrators.
          </p>

          <div style="background-color: #F4F7F6; padding: 20px; border-radius: 8px; text-align: center; margin: 25px 0; border: 1px solid #e0e6ed;">
              <p style="margin: 0; color: #666666; font-size: 13px; text-transform: uppercase; font-weight: bold; letter-spacing: 1px;">Your Official Alumni ID</p>
              <h1 style="color: #1B5E3A; margin: 10px 0 0 0; letter-spacing: 2px; font-size: 28px;">${safeAlumniIdHtml}</h1>
          </div>

          <p style="color: #555555; line-height: 1.6; font-size: 15px;">
              As a registered member, your account is now active. You have exclusive access to:
          </p>

          <ul style="color: #555555; line-height: 1.6; font-size: 15px; padding-left: 20px;">
              <li style="margin-bottom: 8px;"><strong>Smart Networking:</strong> Connect with peers based on shared skills and industries.</li>
              <li style="margin-bottom: 8px;"><strong>Real-Time Communication:</strong> Engage in seamless chat and voice calls with other alumni.</li>
              <li style="margin-bottom: 8px;"><strong>Community Groups:</strong> Join your class group, share files, and engage with fellow alumni.</li>
              <li style="margin-bottom: 8px;"><strong>Exclusive Updates:</strong> Stay informed about upcoming events and programme highlights.</li>
          </ul>

          <p style="color: #888888; font-size: 12px; border-top: 1px solid #eaeaea; padding-top: 20px; text-align: center; line-height: 1.5; margin-top: 35px;">
              If you have any questions or need assistance, please contact the administrative team at <a href="mailto:info@ascon.gov.ng" style="color: #1B5E3A; text-decoration: none; font-weight: bold;">info@ascon.gov.ng</a>.<br>
              &copy; ${new Date().getFullYear()} <a href="https://ascon.gov.ng" target="_blank" style="color: #888888; text-decoration: none;">Administrative Staff College of Nigeria (ASCON)</a>.
          </p>
      </div>
      `;

    sendEmailViaMailerSend(
      email,
      fullName,
      "Welcome to ASCON Alumni Connect! 🚀",
      emailHtmlContent,
    ).catch((emailError) =>
      console.error("Non-fatal: Welcome email failed to send.", emailError),
    );

    notifyPeersOfNewUser(newUserProfile).catch((e) => console.error(e));

    const token = jwt.sign(
      {
        _id: savedAuth._id,
        isAdmin: false,
        canEdit: false,
        tv: 0,
        type: "access",
      },
      process.env.JWT_SECRET,
      { expiresIn: "1d" },
    );

    res.status(201).json({
      message: "Registration successful!",
      token: token,
      refreshToken: refreshToken,
      user: {
        id: savedAuth._id,
        fullName: newUserProfile.fullName,
        email: savedAuth.email,
        isAdmin: false,
        canEdit: false,
        hasSeenWelcome: false,
        yearOfAttendance: newUserProfile.yearOfAttendance,
        alumniId: generatedAlumniId,
        profilePicture: newUserProfile.profilePicture,
      },
    });
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    await cleanupUploadedFile(req.file);
    throw err;
  }
});

// --------------------------------------------------------------------------
// 4. LOGIN
// --------------------------------------------------------------------------
exports.login = asyncHandler(async (req, res) => {
  const { error, value } = loginSchema.validate(req.body);
  if (error) throw new AppError(error.details[0].message, 400);

  const email = value.email.toLowerCase().trim();
  const { password, fcmToken } = value;

  const userAuth = await UserAuth.findOne({ email }).select(
    "+password +refreshTokens",
  );
  if (!userAuth) throw new AppError("Invalid email or password.", 401);

  const validPass = await bcrypt.compare(password, userAuth.password);
  if (!validPass) throw new AppError("Invalid email or password.", 401);
  if (userAuth.isVerified === false)
    throw new AppError("Account pending approval.", 403);

  const [userProfile, userSettings] = await Promise.all([
    UserProfile.findOne({ userId: userAuth._id }).lean(),
    UserSettings.findOne({ userId: userAuth._id }).lean(),
  ]);

  if (fcmToken) await manageFcmToken(userAuth._id, fcmToken);

  const token = jwt.sign(
    {
      _id: userAuth._id,
      isAdmin: userAuth.isAdmin,
      canEdit: userAuth.canEdit,
      tv: userAuth.tokenVersion ?? 0,
      type: "access",
    },
    process.env.JWT_SECRET,
    { expiresIn: "1d" },
  );
  const refreshToken = signRefreshToken(userAuth._id);

  const hashedRefresh = hashToken(refreshToken);
  const lastSeen = new Date();
  await UserAuth.updateOne(
    { _id: userAuth._id },
    {
      $push: { refreshTokens: { $each: [hashedRefresh], $slice: -5 } },
      $set: { isOnline: true, lastSeen },
    },
  );

  if (req.io) {
    req.io.emit("user_status_update", {
      userId: userAuth._id,
      isOnline: true,
      lastSeen,
    });
  }

  res.json({
    token,
    refreshToken,
    user: {
      id: userAuth._id,
      fullName: userProfile?.fullName || email.split("@")[0],
      email: userAuth.email,
      isAdmin: Boolean(userAuth.isAdmin),
      canEdit: Boolean(userAuth.canEdit),
      profilePicture: userProfile?.profilePicture || "",
      hasSeenWelcome: Boolean(userSettings?.hasSeenWelcome),
      alumniId: userProfile?.alumniId || null,
      yearOfAttendance: userProfile?.yearOfAttendance || null,
    },
  });
});

// --------------------------------------------------------------------------
// 5. GOOGLE LOGIN
// --------------------------------------------------------------------------
exports.googleLogin = asyncHandler(async (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) {
    throw new AppError("Google Sign-In is not configured on the server.", 500);
  }

  const { token, fcmToken } = req.body || {};
  if (!token || typeof token !== "string") {
    throw new AppError("Valid Google token is required.", 400);
  }

  let name, rawEmail, picture;

  try {
    const isIdToken = token.split(".").length === 3;
    if (isIdToken) {
      const ticket = await authClient.verifyIdToken({
        idToken: token,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      if (!payload || !payload.email || payload.email_verified !== true) {
        throw new AppError("Google account email is not verified.", 401);
      }
      name = payload.name;
      rawEmail = payload.email;
      picture = payload.picture;
    } else {
      const tokenInfo = await axios.get(
        "https://oauth2.googleapis.com/tokeninfo",
        { params: { access_token: token }, timeout: 5000 },
      );
      if (tokenInfo.data?.aud !== process.env.GOOGLE_CLIENT_ID) {
        throw new AppError("Google token audience mismatch.", 401);
      }

      const response = await axios.get(
        "https://www.googleapis.com/oauth2/v3/userinfo",
        { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 },
      );
      if (!response.data?.email || response.data?.email_verified !== true) {
        throw new AppError("Google account email is not verified.", 401);
      }
      name = response.data.name;
      rawEmail = response.data.email;
      picture = response.data.picture;
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("Invalid or expired Google token.", 401);
  }

  const email = rawEmail.toLowerCase().trim();
  const displayName =
    typeof name === "string" && name.trim().length >= 2
      ? name.trim()
      : email.split("@")[0];

  let userAuth = await UserAuth.findOne({ email }).select("+refreshTokens");
  let userProfile, userSettings;

  if (!userAuth) {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const randomPassword = crypto.randomBytes(16).toString("hex");
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(randomPassword, salt);

      const safeFcmTokens =
        fcmToken && typeof fcmToken === "string" && fcmToken.trim() !== ""
          ? [fcmToken.trim()]
          : [];

      userAuth = new UserAuth({
        email: email,
        password: hashedPassword,
        isVerified: true,
        provider: "google",
        fcmTokens: safeFcmTokens,
        isOnline: true,
        refreshTokens: [],
      });
      await userAuth.save({ session });

      let safePicture = picture || "";
      if (
        safePicture &&
        (safePicture.includes("profile/picture") ||
          safePicture.includes("default-user"))
      ) {
        safePicture = "";
      }

      userProfile = new UserProfile({
        userId: userAuth._id,
        fullName: displayName,
        profilePicture: safePicture,
      });
      await userProfile.save({ session });

      userSettings = new UserSettings({
        userId: userAuth._id,
        hasSeenWelcome: false,
      });
      await userSettings.save({ session });

      await session.commitTransaction();
      session.endSession();
    } catch (err) {
      await session.abortTransaction();
      session.endSession();
      throw err;
    }

    if (req.io) req.io.emit("admin_stats_update", { type: "NEW_USER" });

    const safeNameHtml = escapeHtml(displayName);
    sendEmailViaMailerSend(
      email,
      displayName,
      "Welcome to ASCON Alumni Connect! 🚀",
      `<p>Welcome to the platform, ${safeNameHtml}!</p>`,
    ).catch((emailError) =>
      console.error("Non-fatal: Google welcome email failed.", emailError),
    );
  } else {
    // Prevent pre-account takeover: do not silently link Google Sign-In to an unverified local password account
    if (userAuth.provider === "local") {
      throw new AppError(
        "This email is registered with a password. Please log in with your email and password.",
        409,
      );
    }

    [userProfile, userSettings] = await Promise.all([
      UserProfile.findOne({ userId: userAuth._id }).lean(),
      UserSettings.findOne({ userId: userAuth._id }).lean(),
    ]);
  }

  if (!userAuth.isVerified)
    throw new AppError("Account pending approval.", 403);
  if (fcmToken) await manageFcmToken(userAuth._id, fcmToken);

  const authToken = jwt.sign(
    {
      _id: userAuth._id,
      isAdmin: userAuth.isAdmin,
      canEdit: userAuth.canEdit,
      tv: userAuth.tokenVersion ?? 0,
      type: "access",
    },
    process.env.JWT_SECRET,
    { expiresIn: "1d" },
  );
  const refreshToken = signRefreshToken(userAuth._id);

  const hashedRefresh = hashToken(refreshToken);
  const lastSeen = new Date();
  await UserAuth.updateOne(
    { _id: userAuth._id },
    {
      $push: { refreshTokens: { $each: [hashedRefresh], $slice: -5 } },
      $set: { isOnline: true, lastSeen },
    },
  );

  if (req.io) {
    req.io.emit("user_status_update", {
      userId: userAuth._id,
      isOnline: true,
      lastSeen,
    });
  }

  return res.json({
    token: authToken,
    refreshToken: refreshToken,
    user: {
      id: userAuth._id,
      fullName: userProfile?.fullName || displayName,
      email: userAuth.email,
      isAdmin: Boolean(userAuth.isAdmin),
      canEdit: Boolean(userAuth.canEdit),
      profilePicture: userProfile?.profilePicture || "",
      hasSeenWelcome: Boolean(userSettings?.hasSeenWelcome),
      alumniId: userProfile?.alumniId || null,
      yearOfAttendance: userProfile?.yearOfAttendance || null,
    },
  });
});

// --------------------------------------------------------------------------
// 6. REFRESH TOKEN (ATOMIC ROTATION + HASHED STORAGE)
// --------------------------------------------------------------------------
exports.refreshToken = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken || typeof refreshToken !== "string") {
    throw new AppError("Refresh Token Required", 401);
  }

  let verified;
  try {
    verified = jwt.verify(refreshToken, process.env.REFRESH_SECRET);
  } catch (err) {
    throw new AppError("Invalid Refresh Token", 403);
  }

  if (
    !verified?._id ||
    !mongoose.Types.ObjectId.isValid(verified._id) ||
    (verified.type && verified.type !== "refresh")
  ) {
    throw new AppError("Invalid Refresh Token", 403);
  }

  const incomingHash = hashToken(refreshToken);
  const newRefreshToken = signRefreshToken(verified._id);
  const newRefreshHash = hashToken(newRefreshToken);

  // Atomically remove consumed token (hashed or legacy plaintext) and append new hashed token in a single write
  const userAuth = await UserAuth.findOneAndUpdate(
    {
      _id: verified._id,
      isVerified: { $ne: false },
      refreshTokens: { $in: [incomingHash, refreshToken] },
    },
    [
      {
        $set: {
          refreshTokens: {
            $slice: [
              {
                $concatArrays: [
                  {
                    $filter: {
                      input: { $ifNull: ["$refreshTokens", []] },
                      as: "t",
                      cond: {
                        $not: { $in: ["$$t", [incomingHash, refreshToken]] },
                      },
                    },
                  },
                  [newRefreshHash],
                ],
              },
              -5,
            ],
          },
        },
      },
    ],
    { new: true, updatePipeline: true },
  );

  if (!userAuth) {
    const account = await UserAuth.findById(verified._id)
      .select("isVerified")
      .lean();
    if (account && account.isVerified === false) {
      throw new AppError("Account pending approval.", 403);
    }
    throw new AppError("Invalid or Expired Refresh Token", 403);
  }

  const newAccessToken = jwt.sign(
    {
      _id: userAuth._id,
      isAdmin: userAuth.isAdmin,
      canEdit: userAuth.canEdit,
      tv: userAuth.tokenVersion ?? 0,
      type: "access",
    },
    process.env.JWT_SECRET,
    { expiresIn: "1d" },
  );

  res.json({ token: newAccessToken, refreshToken: newRefreshToken });
});

// --------------------------------------------------------------------------
// 7. FORGOT PASSWORD (NO ACCOUNT ENUMERATION + ESCAPED HTML)
// --------------------------------------------------------------------------
exports.forgotPassword = asyncHandler(async (req, res) => {
  const { email: rawEmail } = req.body || {};
  if (!rawEmail || typeof rawEmail !== "string") {
    throw new AppError("Email is required", 400);
  }

  const email = rawEmail.toLowerCase().trim();
  const genericMsg =
    "If an account with that email exists, a password reset link has been sent.";

  const userAuth = await UserAuth.findOne({ email });
  if (!userAuth) {
    return res.json({ message: genericMsg });
  }

  const userProfile = await UserProfile.findOne({ userId: userAuth._id }).lean();
  const userName = userProfile?.fullName || "Alumni";

  const token = crypto.randomBytes(20).toString("hex");
  const hashedToken = hashToken(token);

  userAuth.resetPasswordToken = hashedToken;
  userAuth.resetPasswordExpires = Date.now() + 3600000;
  await userAuth.save();

  const clientUrl = (process.env.CLIENT_URL || "https://asconalumni.org").replace(
    /\/+$/,
    "",
  );
  const resetUrl = `${clientUrl}/reset-password?token=${token}`;
  const safeNameHtml = escapeHtml(userName);

  try {
    await sendEmailViaMailerSend(
      userAuth.email,
      userName,
      "ASCON Alumni - Password Reset",
      `<h3>Password Reset Request</h3><p>Hello ${safeNameHtml},</p><p>You requested a password reset. Click the link below:</p><p><a href="${resetUrl}">Reset Password</a></p><p style="word-break:break-all;font-size:12px;color:#666;">Or copy this link into your browser: ${resetUrl}</p>`,
      `Password Reset Request\n\nHello ${userName},\n\nYou requested a password reset. Open the link below to set a new password:\n${resetUrl}\n\nThis link expires in 1 hour.`,
    );
    res.json({ message: genericMsg });
  } catch (error) {
    userAuth.resetPasswordToken = undefined;
    userAuth.resetPasswordExpires = undefined;
    await userAuth.save();
    throw new AppError("Email could not be sent. Please try again later.", 500);
  }
});

// --------------------------------------------------------------------------
// 8. RESET PASSWORD EXECUTE
// --------------------------------------------------------------------------
exports.resetPassword = asyncHandler(async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || typeof token !== "string")
    throw new AppError("Invalid or missing reset token.", 400);
  if (
    !newPassword ||
    typeof newPassword !== "string" ||
    newPassword.length < 6 ||
    newPassword.length > 72
  ) {
    throw new AppError("Password must be between 6 and 72 characters.", 400);
  }

  const hashedToken = hashToken(token);
  const hasValidToken = await UserAuth.exists({
    resetPasswordToken: hashedToken,
    resetPasswordExpires: { $gt: Date.now() },
  });
  if (!hasValidToken) {
    throw new AppError("Invalid or expired token.", 400);
  }

  const salt = await bcrypt.genSalt(10);
  const hashedPassword = await bcrypt.hash(newPassword, salt);

  const userAuth = await UserAuth.findOneAndUpdate(
    {
      resetPasswordToken: hashedToken,
      resetPasswordExpires: { $gt: Date.now() },
    },
    {
      $set: {
        password: hashedPassword,
        refreshTokens: [],
        fcmTokens: [],
        passwordChangedAt: new Date(),
      },
      $unset: {
        resetPasswordToken: 1,
        resetPasswordExpires: 1,
      },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: "after" },
  );
  if (!userAuth) throw new AppError("Invalid or expired token.", 400);

  if (req.io) {
    req.io.in(userAuth._id.toString()).disconnectSockets(true);
  }

  res.json({ message: "Password updated successfully! Please login." });
});

// --------------------------------------------------------------------------
// 9. LOGOUT
// --------------------------------------------------------------------------
exports.logout = asyncHandler(async (req, res) => {
  const { fcmToken, refreshToken, logoutAllDevices } = req.body || {};
  let authenticatedUserId = req.user?._id?.toString() || null;

  if (!authenticatedUserId) {
    const authHeader = req.header("Authorization");
    const bearerToken =
      authHeader && authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : null;
    const accessToken = req.header("auth-token") || bearerToken;

    if (accessToken) {
      try {
        const verifiedAccess = jwt.verify(accessToken, process.env.JWT_SECRET);
        if (
          verifiedAccess?._id &&
          mongoose.Types.ObjectId.isValid(verifiedAccess._id) &&
          verifiedAccess.type !== "refresh"
        ) {
          const account = await UserAuth.findById(verifiedAccess._id)
            .select("_id tokenVersion")
            .lean();
          if (
            account &&
            (verifiedAccess.tv ?? 0) === (account.tokenVersion ?? 0)
          ) {
            authenticatedUserId = account._id.toString();
          }
        }
      } catch (_) {
        // Expired or invalid access token — fall back to refreshToken below
      }
    }

    if (
      !authenticatedUserId &&
      refreshToken &&
      typeof refreshToken === "string" &&
      refreshToken.trim() !== ""
    ) {
      const cleanRefresh = refreshToken.trim();
      try {
        const verifiedRefresh = jwt.verify(
          cleanRefresh,
          process.env.REFRESH_SECRET,
        );
        if (
          verifiedRefresh?._id &&
          mongoose.Types.ObjectId.isValid(verifiedRefresh._id) &&
          (!verifiedRefresh.type || verifiedRefresh.type === "refresh")
        ) {
          const account = await UserAuth.findOne({
            _id: verifiedRefresh._id,
            refreshTokens: { $in: [hashToken(cleanRefresh), cleanRefresh] },
          })
            .select("_id")
            .lean();
          if (account) {
            authenticatedUserId = account._id.toString();
          }
        }
      } catch (_) {}
    }
  }

  if (!authenticatedUserId) {
    throw new AppError("Authentication required.", 401);
  }

  const lastSeen = new Date();
  let shouldMarkOffline = true;

  if (logoutAllDevices === true) {
    await UserAuth.updateOne(
      { _id: authenticatedUserId },
      {
        $set: {
          fcmTokens: [],
          refreshTokens: [],
          isOnline: false,
          lastSeen,
        },
        $inc: { tokenVersion: 1 },
      },
    );

    if (req.io) {
      req.io.in(authenticatedUserId.toString()).disconnectSockets(true);
    }
  } else {
    if (req.io) {
      try {
        const activeSockets = await req.io
          .in(authenticatedUserId.toString())
          .fetchSockets();
        // If user has other active sessions on another device, keep them online
        if (activeSockets.length > 1) {
          shouldMarkOffline = false;
        }
      } catch (_) {}
    }

    const pullQuery = {};
    if (fcmToken && typeof fcmToken === "string" && fcmToken.trim() !== "") {
      pullQuery.fcmTokens = fcmToken.trim();
    }
    if (
      refreshToken &&
      typeof refreshToken === "string" &&
      refreshToken.trim() !== ""
    ) {
      const cleanRefresh = refreshToken.trim();
      pullQuery.refreshTokens = {
        $in: [hashToken(cleanRefresh), cleanRefresh],
      };
    }

    const updateOps = {};
    if (shouldMarkOffline) {
      updateOps.$set = { isOnline: false, lastSeen };
    }
    if (Object.keys(pullQuery).length > 0) {
      updateOps.$pull = pullQuery;
    }

    if (Object.keys(updateOps).length > 0) {
      await UserAuth.updateOne({ _id: authenticatedUserId }, updateOps);
    }
  }

  if (shouldMarkOffline && req.io) {
    req.io.emit("user_status_update", {
      userId: authenticatedUserId,
      isOnline: false,
      lastSeen,
    });
  }

  res.status(200).json({ message: "Logged out successfully" });
});
