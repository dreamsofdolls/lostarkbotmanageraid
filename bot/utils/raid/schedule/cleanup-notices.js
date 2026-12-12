"use strict";

const { DEFAULT_LANGUAGE } = require("../../../locales");
const { t } = require("../../../services/i18n");
const { lookupArray, pickArrayVariant: pickFromPool } = require("./locale-arrays");

const CLEANUP_NOTICE_BUCKET_KEYS = Object.freeze(["empty", "trivial", "normal", "heavy"]);

function cleanupCountBucket(deleted) {
  if (deleted <= 0) return "empty";
  if (deleted <= 5) return "trivial";
  if (deleted <= 20) return "normal";
  return "heavy";
}

function pickCleanupNoticeContent(deleted, lang = DEFAULT_LANGUAGE) {
  const bucket = cleanupCountBucket(deleted);
  const pool = lookupArray(lang, `announcements.cleanup-volume.${bucket}`);
  return pickFromPool(pool, { N: deleted });
}

function pickBedtimeNoticeContent(lang = DEFAULT_LANGUAGE) {
  const pool = lookupArray(lang, "announcements.artist-bedtime.variants");
  return pickFromPool(pool);
}

function pickWakeupNoticeContent(deleted, lang = DEFAULT_LANGUAGE) {
  const bucket = cleanupCountBucket(deleted);
  const pool = lookupArray(lang, `announcements.artist-wakeup.${bucket}`);
  return pickFromPool(pool, { N: deleted });
}

/**
 * Build a truncated preview of the cleanup-notice pools in the viewer's language.
 * @param {string} [lang=DEFAULT_LANGUAGE]
 * @returns {string}
 */
function buildCleanupNoticePreview(lang = DEFAULT_LANGUAGE) {
  const VARIANT_MAX = 60;
  const lines = [t("raid-announce.previews.cleanupHeader", lang)];
  for (const key of CLEANUP_NOTICE_BUCKET_KEYS) {
    const label = t(`raid-announce.previews.cleanupBuckets.${key}`, lang);
    const pool = lookupArray(lang, `announcements.cleanup-volume.${key}`);
    lines.push("");
    lines.push(t("raid-announce.previews.cleanupBucketLine", lang, { label, count: pool.length }));
    for (const variant of pool) {
      const shortened =
        variant.length > VARIANT_MAX ? variant.slice(0, VARIANT_MAX) + "..." : variant;
      lines.push(`• ${shortened}`);
    }
  }
  return lines.join("\n");
}

module.exports = {
  cleanupCountBucket,
  pickCleanupNoticeContent,
  pickBedtimeNoticeContent,
  pickWakeupNoticeContent,
  buildCleanupNoticePreview,
};
