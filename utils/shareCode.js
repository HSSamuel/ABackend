const crypto = require("crypto");

// Unambiguous lowercase alphanumeric alphabet (excludes 0, o, 1, i, l)
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const SHARE_CODE_REGEX = /^[a-z0-9](?:[a-z0-9-]{2,62}[a-z0-9])?$/;

const generateShortCode = (length = 8) => {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  }
  return out;
};

const slugify = (text, maxLength = 28) => {
  const base = String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!base) return "";
  if (base.length <= maxLength) return base;
  const cut = base.slice(0, maxLength).replace(/-+$/, "");
  return cut || base.slice(0, maxLength);
};

const generateSlugCode = (sourceText, suffixLength = 4, maxBaseLen = 28) => {
  const base = slugify(sourceText, maxBaseLen);
  if (!base) return generateShortCode(8);
  return `${base}-${generateShortCode(suffixLength)}`;
};

module.exports = {
  SHARE_CODE_REGEX,
  generateShortCode,
  generateSlugCode,
};