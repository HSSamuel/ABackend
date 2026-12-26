const router = require("express").Router();
const rateLimit = require("express-rate-limit");
const Event = require("../models/Event");
const Programme = require("../models/Programme");
const UpdatePost = require("../models/UpdatePost");
const UserAuth = require("../models/UserAuth");
const UserProfile = require("../models/UserProfile");
const logger = require("../utils/logger");
const { SHARE_CODE_REGEX } = require("../utils/shareCode");

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const buildShareFilter = (rawId, idField = "_id") => {
  const lower = rawId.toLowerCase();
  return OBJECT_ID_REGEX.test(rawId)
    ? { $or: [{ shareCode: lower }, { [idField]: rawId }] }
    : { shareCode: lower };
};
const PLAY_STORE_URL =
  "https://play.google.com/store/apps/details?id=com.ascon.app";

const shareLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

const getClientUrl = () =>
  (process.env.CLIENT_URL || "https://asconalumni.org").replace(/\/+$/, "");

const escapeHtml = (str) =>
  String(str ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);

const stripMarkdown = (text) =>
  String(text ?? "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/(\*\*|\*|~~|__|`)/g, "")
    .replace(/^\s*#+\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();

const truncate = (text, maxLen = 160) => {
  const clean = stripMarkdown(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
};

const isMeaningful = (val) => {
  const lower = String(val ?? "").trim().toLowerCase();
  if (!lower) return false;
  return ![
    "nil",
    "n/a",
    "none",
    "-",
    "tba",
    "tbd",
    "check flyer",
    "see flyer",
    "not specified",
  ].includes(lower);
};

const inferImageMime = (url) => {
  const clean = String(url ?? "").split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
};

const toOgImageUrl = (rawUrl, { square = false } = {}) => {
  const fallback = `${getClientUrl()}/social-logo.png`;
  if (typeof rawUrl !== "string") {
    return { url: fallback, mimeType: "image/png", isDefault: true };
  }
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed.startsWith("https://") ||
    lower.includes("default-user") ||
    lower.includes("profile/picture")
  ) {
    return { url: fallback, mimeType: "image/png", isDefault: true };
  }

  // Optimize Cloudinary assets for WhatsApp/LinkedIn (<300 KB JPEG, exact OG aspect)
  if (
    trimmed.startsWith("https://res.cloudinary.com/") &&
    trimmed.includes("/image/upload/")
  ) {
    const transform = square
      ? "c_fill,w_400,h_400,g_face,q_auto,f_jpg"
      : "c_fill,w_1200,h_630,g_auto,q_auto,f_jpg";
    return {
      url: trimmed.replace("/image/upload/", `/image/upload/${transform}/`),
      mimeType: "image/jpeg",
      isDefault: false,
    };
  }

  return { url: trimmed, mimeType: inferImageMime(trimmed), isDefault: false };
};

const renderShareHtml = ({
  title,
  description,
  imageUrl,
  imageType = "image/jpeg",
  imageWidth,
  imageHeight,
  twitterCard,
  shareUrl,
  appPath,
  badge,
  squarePreview = false,
}) => {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(description);
  const safeImg = escapeHtml(imageUrl);
  const safeImgType = escapeHtml(imageType);
  const safeShareUrl = escapeHtml(shareUrl);
  const safeAppUrl = escapeHtml(`${getClientUrl()}${appPath}`);
  const safeBadge = escapeHtml(badge);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <meta name="theme-color" content="#1B5E3A" />

  <meta property="og:site_name" content="ASCON Alumni" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${safeShareUrl}" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${safeImg}" />
  <meta property="og:image:secure_url" content="${safeImg}" />
  <meta property="og:image:type" content="${safeImgType}" />
  <meta property="og:image:width" content="${imageWidth}" />
  <meta property="og:image:height" content="${imageHeight}" />

  <meta name="twitter:card" content="${twitterCard}" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeImg}" />

  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #F4F7F6;
      color: #0F172A;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #FFFFFF;
      border-radius: 22px;
      overflow: hidden;
      border: 1px solid #E2E8F0;
      box-shadow: 0 16px 36px rgba(15, 23, 42, 0.08);
    }
    .banner {
      background: linear-gradient(135deg, #0B3521, #1B5E3A);
      padding: 16px 20px;
      color: #FFFFFF;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .brand { font-weight: 800; font-size: 15px; letter-spacing: -0.2px; }
    .badge {
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 1px;
      text-transform: uppercase;
      color: #E6C367;
      background: rgba(255, 255, 255, 0.12);
      padding: 4px 9px;
      border-radius: 20px;
    }
    .media-wide {
      width: 100%;
      height: 220px;
      object-fit: cover;
      display: block;
      background: #E2E8F0;
    }
    .media-avatar-wrap {
      display: flex;
      justify-content: center;
      padding-top: 22px;
    }
    .media-avatar {
      width: 96px;
      height: 96px;
      border-radius: 50%;
      object-fit: cover;
      border: 3px solid #E6C367;
      background: #E2E8F0;
    }
    .body { padding: 20px; text-align: ${squarePreview ? "center" : "left"}; }
    h1 { font-size: 19px; line-height: 1.3; margin-bottom: 8px; color: #0F172A; }
    p { font-size: 14px; line-height: 1.55; color: #475569; margin-bottom: 20px; }
    .actions { display: flex; flex-direction: column; gap: 10px; }
    .btn {
      display: block;
      width: 100%;
      text-align: center;
      text-decoration: none;
      font-weight: 700;
      font-size: 14px;
      padding: 13px 16px;
      border-radius: 12px;
    }
    .btn-primary { background: #1B5E3A; color: #FFFFFF; }
    .btn-secondary {
      background: #F1F5F9;
      color: #0F172A;
      border: 1px solid #E2E8F0;
    }
  </style>
</head>
<body>
  <main class="card">
    <header class="banner">
      <span class="brand">ASCON Alumni</span>
      <span class="badge">${safeBadge}</span>
    </header>
    ${
      squarePreview
        ? `<div class="media-avatar-wrap"><img class="media-avatar" src="${safeImg}" alt="${safeTitle}" /></div>`
        : `<img class="media-wide" src="${safeImg}" alt="${safeTitle}" />`
    }
    <section class="body">
      <h1>${safeTitle}</h1>
      <p>${safeDesc}</p>
      <div class="actions">
        <a class="btn btn-primary" href="${safeAppUrl}">Open in ASCON Alumni</a>
        <a class="btn btn-secondary" href="${PLAY_STORE_URL}">Get Android App on Google Play</a>
      </div>
    </section>
  </main>
</body>
</html>`;
};

router.get("/:type/:id", shareLimiter, async (req, res) => {
  const type = String(req.params.type || "").toLowerCase().trim();
  const id = String(req.params.id || "").trim();
  const clientUrl = getClientUrl();
  const fallbackImg = `${clientUrl}/social-logo.png`;

  // Allow Cloudinary/HTTPS images and inline <style> on the share card while keeping scripts blocked
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );

  const sendFallback = (status = 404) => {
    res.setHeader("Cache-Control", "no-store");
    return res.status(status).type("html").send(
      renderShareHtml({
        title: "ASCON Alumni Network",
        description:
          "Connect, network, and stay updated with the Administrative Staff College of Nigeria (ASCON) Alumni community.",
        imageUrl: fallbackImg,
        imageType: "image/png",
        imageWidth: 1200,
        imageHeight: 630,
        twitterCard: "summary_large_image",
        shareUrl: clientUrl,
        appPath: "/home",
        badge: "ASCON Alumni",
      }),
    );
  };

  const isObjectId = OBJECT_ID_REGEX.test(id);
  const lowerId = id.toLowerCase();
  if (!isObjectId && !SHARE_CODE_REGEX.test(lowerId)) {
    return sendFallback(404);
  }

  try {
    if (type === "event") {
      const event = await Event.findOne(buildShareFilter(id, "_id"))
        .select(
          "title description date time location type image images shareCode",
        )
        .lean();
      if (!event) return sendFallback(404);

      const publicId = event.shareCode || event._id.toString();
      const shareUrl = `${clientUrl}/share/event/${publicId}`;
      const rawImg =
        (Array.isArray(event.images) && event.images[0]) || event.image || "";
      const { url: ogImg, mimeType: ogMime } = toOgImageUrl(rawImg, {
        square: false,
      });
      const parsedDate = event.date ? new Date(event.date) : null;
      const dateStr =
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toLocaleDateString("en-NG", {
              day: "numeric",
              month: "short",
              year: "numeric",
              timeZone: "Africa/Lagos",
            })
          : "";
      const metaPrefix = [dateStr, event.time, event.location]
        .filter(isMeaningful)
        .join(" • ");
      const descSource = [metaPrefix, event.description]
        .filter(Boolean)
        .join(" — ");

      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
      return res.status(200).type("html").send(
        renderShareHtml({
          title: `${event.title} | ASCON Alumni`,
          description:
            truncate(descSource) ||
            "View full event details on ASCON Alumni Connect.",
          imageUrl: ogImg,
          imageType: ogMime,
          imageWidth: 1200,
          imageHeight: 630,
          twitterCard: "summary_large_image",
          shareUrl,
          appPath: `/events/${publicId}`,
          badge: event.type || "Event",
        }),
      );
    }

    if (type === "programme") {
      const prog = await Programme.findOne(buildShareFilter(id, "_id"))
        .select(
          "title description duration fee location image images shareCode",
        )
        .lean();
      if (!prog) return sendFallback(404);

      const publicId = prog.shareCode || prog._id.toString();
      const shareUrl = `${clientUrl}/share/programme/${publicId}`;
      const rawImg =
        (Array.isArray(prog.images) && prog.images[0]) || prog.image || "";
      const { url: ogImg, mimeType: ogMime } = toOgImageUrl(rawImg, {
        square: false,
      });
      const metaPrefix = [prog.duration, prog.fee, prog.location]
        .filter(isMeaningful)
        .join(" • ");
      const descSource = [metaPrefix, prog.description]
        .filter(Boolean)
        .join(" — ");

      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
      return res.status(200).type("html").send(
        renderShareHtml({
          title: `${prog.title} | ASCON Programme`,
          description:
            truncate(descSource) ||
            "Explore this ASCON training programme on ASCON Alumni Connect.",
          imageUrl: ogImg,
          imageType: ogMime,
          imageWidth: 1200,
          imageHeight: 630,
          twitterCard: "summary_large_image",
          shareUrl,
          appPath: `/programmes/${publicId}`,
          badge: "Programme",
        }),
      );
    }

    if (type === "post") {
      const post = await UpdatePost.findOne({
        ...buildShareFilter(id, "_id"),
        isBlocked: false,
      })
        .select("authorId text mediaUrl mediaUrls shareCode")
        .lean();
      if (!post) return sendFallback(404);

      const publicId = post.shareCode || post._id.toString();
      const shareUrl = `${clientUrl}/share/post/${publicId}`;

      const author = await UserProfile.findOne({ userId: post.authorId })
        .select("fullName jobTitle organization profilePicture")
        .lean();

      const authorName = author?.fullName || "ASCON Alumnus";
      const authorRole = [author?.jobTitle, author?.organization]
        .filter(Boolean)
        .join(" • ");
      const postImg =
        (Array.isArray(post.mediaUrls) && post.mediaUrls[0]) ||
        post.mediaUrl ||
        "";
      const hasPostImage = Boolean(postImg && postImg.startsWith("https://"));
      const { url: ogImg, mimeType: ogMime, isDefault } = toOgImageUrl(
        hasPostImage ? postImg : author?.profilePicture || "",
        { square: !hasPostImage },
      );
      const useSquare = !hasPostImage && !isDefault;

      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
      return res.status(200).type("html").send(
        renderShareHtml({
          title: authorRole
            ? `${authorName} | ${authorRole}`
            : `${authorName} on ASCON Alumni`,
          description:
            truncate(post.text) ||
            `${authorName} shared an update on ASCON Alumni Connect.`,
          imageUrl: ogImg,
          imageType: ogMime,
          imageWidth: useSquare ? 400 : 1200,
          imageHeight: useSquare ? 400 : 630,
          twitterCard: useSquare ? "summary" : "summary_large_image",
          shareUrl,
          appPath: "/updates",
          badge: "Community Update",
          squarePreview: useSquare,
        }),
      );
    }

    if (type === "alumni") {
      const profile = await UserProfile.findOne(buildShareFilter(id, "userId"))
        .select(
          "userId shareCode fullName jobTitle organization programmeTitle customProgramme yearOfAttendance bio profilePicture",
        )
        .lean();

      if (!profile) {
        return sendFallback(404);
      }

      const auth = await UserAuth.findById(profile.userId)
        .select("isVerified")
        .lean();

      if (!auth || auth.isVerified === false) {
        return sendFallback(404);
      }

      const publicId = profile.shareCode || profile.userId.toString();
      const shareUrl = `${clientUrl}/share/alumni/${publicId}`;

      const fullName = profile.fullName || "ASCON Alumnus";
      const org = (profile.organization || "").trim();
      const job = (profile.jobTitle || "").trim();
      const rawProg = (profile.programmeTitle || "").trim();
      const customProg = (profile.customProgramme || "").trim();
      const prog = rawProg === "Other" && customProg ? customProg : rawProg;
      const cohort = profile.yearOfAttendance
        ? `Class of ${profile.yearOfAttendance}`
        : "";

      const headline = [job, org].filter(Boolean).join(" at ");
      const summaryParts = [headline, prog, cohort, profile.bio].filter(Boolean);

      const { url: ogImg, mimeType: ogMime, isDefault } = toOgImageUrl(
        profile.profilePicture || "",
        { square: true },
      );

      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
      return res.status(200).type("html").send(
        renderShareHtml({
          title: org
            ? `${fullName} - ${org} | ASCON Alumni`
            : `${fullName} | ASCON Alumni`,
          description:
            truncate(summaryParts.join(" • ")) ||
            `Connect with ${fullName} on ASCON Alumni Connect.`,
          imageUrl: ogImg,
          imageType: ogMime,
          imageWidth: isDefault ? 1200 : 400,
          imageHeight: isDefault ? 630 : 400,
          twitterCard: isDefault ? "summary_large_image" : "summary",
          shareUrl,
          appPath: `/alumni/${publicId}`,
          badge: cohort || "Alumni Profile",
          squarePreview: !isDefault,
        }),
      );
    }

    return sendFallback(404);
  } catch (err) {
    logger.error(`Share Route Error (${type}/${id}): ${err.message}`);
    return sendFallback(500);
  }
});

module.exports = router;