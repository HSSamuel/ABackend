const crypto = require("crypto");

// Unambiguous Crockford-style alphabet (excludes 0, O, 1, I) -> 32^8 (~1.1T) IDs/year
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;

const randomCode = (length = CODE_LENGTH) => {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  }
  return out;
};

async function generateAlumniId(year) {
  const currentYearNum = new Date().getFullYear();
  const parsedYear = Number(year);
  const safeYearNum =
    Number.isInteger(parsedYear) &&
    parsedYear >= 1973 &&
    parsedYear <= currentYearNum + 1
      ? parsedYear
      : currentYearNum;

  return `ASC/${safeYearNum}/${randomCode()}`;
}

module.exports = { generateAlumniId };