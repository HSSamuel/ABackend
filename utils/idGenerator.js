const Counter = require("../models/Counter");
const crypto = require("crypto");
const logger = require("./logger");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generateAlumniId(year) {
  const maxAttempts = 3;
  const currentYearNum = new Date().getFullYear();
  const parsedYear = Number(year);
  const safeYearNum =
    Number.isInteger(parsedYear) &&
    parsedYear >= 1973 &&
    parsedYear <= currentYearNum + 1
      ? parsedYear
      : currentYearNum;

  const targetYear = safeYearNum.toString();
  const counterId = `alumni_id_${targetYear}`;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const counter = await Counter.findByIdAndUpdate(
        counterId,
        { $inc: { seq: 1 } },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      );

      const paddedNum = counter.seq.toString().padStart(4, "0");
      return `ASC/${targetYear}/${paddedNum}`;
    } catch (error) {
      logger.warn(
        `Error generating Alumni ID (Attempt ${attempt + 1}): ${error.message}`,
      );
      if (attempt < maxAttempts - 1) {
        await sleep((attempt + 1) * 100);
      }
    }
  }

  const timestamp = Date.now().toString().slice(-6);
  const randomSuffix = crypto.randomBytes(4).toString("hex").toUpperCase();
  logger.error("🚨 ID Generation Failed 3 times. Using Fallback ID.");
  return `ASC/${targetYear}/FALLBACK-${timestamp}${randomSuffix}`;
}

module.exports = { generateAlumniId };
