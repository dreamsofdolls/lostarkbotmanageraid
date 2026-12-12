/**
 * utils/raid/schedule/announcements.js
 * Single source of truth for channel-announcement metadata.
 * Adding a new announcement type touches: the registry below, a
 * matching subdoc in GuildConfig.announcements schema, firing-site
 * code, and (optional) the /raid-announce HELP bullet. channelOverridable
 * vs channel-bound semantics decide whether /raid-announce set-channel
 * can redirect the destination.
 */

"use strict";

const { DEFAULT_LANGUAGE } = require("../../../locales");
const { t } = require("../../../services/i18n");
const {
  WORLD_EVENT_REMINDER_LEAD_MS,
  WORLD_EVENT_REMINDER_TTL_MS,
} = require("./world-events");
const {
  ARTIST_QUIET_START_HOUR_VN,
  ARTIST_QUIET_END_HOUR_VN,
  getLangTzOffsetMinutes,
} = require("./artist-clock");

// The world-event reminder text takes its minutes from the scheduler's own
// constants, so a new lead or TTL cannot leave /raid-announce show describing
// the old timing.
const WORLD_EVENT_LEAD_MINUTES = WORLD_EVENT_REMINDER_LEAD_MS / 60000;
const WORLD_EVENT_TTL_MINUTES = WORLD_EVENT_REMINDER_TTL_MS / 60000;

// Bedtime and wake-up text takes its hours from artist-clock for the same
// reason. Each hour also names its UTC equivalent relative to VN time.
const BEDTIME_HOUR = ARTIST_QUIET_START_HOUR_VN;
const WAKEUP_HOUR = ARTIST_QUIET_END_HOUR_VN;
const VN_OFFSET_HOURS = getLangTzOffsetMinutes("vi") / 60;

function formatVnHourInUtc(hour, lang) {
  const utcHour = (hour - VN_OFFSET_HOURS + 24) % 24;
  const key = hour < VN_OFFSET_HOURS ? "raid-announce.types.utcPrevDay" : "raid-announce.types.utcSameDay";
  return t(key, lang, { utcHour });
}

function buildAnnouncementCopyVars(lang) {
  return {
    bedtime: BEDTIME_HOUR,
    wakeup: WAKEUP_HOUR,
    bedtimeUtc: formatVnHourInUtc(BEDTIME_HOUR, lang),
    wakeupUtc: formatVnHourInUtc(WAKEUP_HOUR, lang),
    leadMinutes: WORLD_EVENT_LEAD_MINUTES,
    ttlMinutes: WORLD_EVENT_TTL_MINUTES,
  };
}

// ---------------------------------------------------------------------------
// Announcement registry for all automated channel messages. Adding a new
// type requires:
//   1. A new entry here (type key + subdocKey + channelOverridable + hasSleepNote)
//   2. Matching copy under `raid-announce.types.entries.<typeKey>` in en/vi/jp
//   3. A matching subdoc in GuildConfig.announcements schema
//   4. Firing-site code at wherever the announcement actually fires
//   5. (Optional) note in HELP_SECTIONS /raid-announce bullet
//
// Groups:
//   - channelOverridable: destination CAN be redirected to a non-monitor
//     channel via /raid-announce set-channel.
//   - !channelOverridable (channel-bound): destination MUST be the monitor
//     channel because the message refers to that channel.
const ANNOUNCEMENT_REGISTRY = Object.freeze({
  "daily-roster-sync": {
    subdocKey: "dailyRosterSync",
    channelOverridable: true,
    hasSleepNote: true,
  },
  "weekly-reset": {
    subdocKey: "weeklyReset",
    channelOverridable: true,
    hasSleepNote: true,
  },
  "stuck-nudge": {
    // Keep existing settings addressable; daily auto-sync no longer sends nudges.
    subdocKey: "stuckPrivateLogNudge",
    channelOverridable: true,
    hasSleepNote: false,
  },
  "set-greeting": {
    subdocKey: "setGreeting",
    channelOverridable: false,
    hasSleepNote: false,
  },
  "hourly-cleanup": {
    subdocKey: "hourlyCleanupNotice",
    channelOverridable: false,
    hasSleepNote: false,
  },
  "artist-bedtime": {
    subdocKey: "artistBedtime",
    channelOverridable: false,
    hasSleepNote: false,
  },
  "artist-wakeup": {
    subdocKey: "artistWakeup",
    channelOverridable: false,
    hasSleepNote: false,
  },
  "whisper-ack": {
    subdocKey: "whisperAck",
    channelOverridable: false,
    hasSleepNote: false,
  },
  "maintenance-early": {
    subdocKey: "maintenanceEarly",
    channelOverridable: true,
    hasSleepNote: true,
  },
  "maintenance-countdown": {
    subdocKey: "maintenanceCountdown",
    channelOverridable: true,
    hasSleepNote: true,
  },
  "world-event-reminder": {
    subdocKey: "worldEventReminder",
    channelOverridable: true,
    // Opt-in because this reminder can fire hourly across six event days.
    defaultEnabled: false,
    hasSleepNote: true,
  },
});

// Derived accessors iterate over a small registry. Keeping
// derivations in-function (rather than top-level computed consts) makes
// the registry the only place that needs editing when adding a type.

/**
 * @returns {string[]} all registered announcement type keys (e.g. "weekly-reset")
 */
function announcementTypeKeys() {
  return Object.keys(ANNOUNCEMENT_REGISTRY);
}

/**
 * Resolve one announcement type's metadata and localized copy.
 * @param {string} typeKey - announcement type key
 * @param {string} [lang=DEFAULT_LANGUAGE] - viewer language ("vi" | "en" | "jp")
 * @returns {object|null} registry entry with localized copy, or null when unknown
 */
function announcementTypeEntry(typeKey, lang = DEFAULT_LANGUAGE) {
  const meta = Object.prototype.hasOwnProperty.call(ANNOUNCEMENT_REGISTRY, typeKey)
    ? ANNOUNCEMENT_REGISTRY[typeKey]
    : null;
  if (!meta) return null;
  const vars = buildAnnouncementCopyVars(lang);
  const keyBase = `raid-announce.types.entries.${typeKey}`;
  const rawTrigger = t(`${keyBase}.trigger`, lang, vars);
  const trigger = meta.hasSleepNote
    ? t("raid-announce.types.sleepNote", lang, { ...vars, trigger: rawTrigger })
    : rawTrigger;
  return {
    ...meta,
    label: t(`${keyBase}.label`, lang, vars),
    trigger,
    dedup: t(`${keyBase}.dedup`, lang, vars),
    messageTtl: t(`${keyBase}.messageTtl`, lang, vars),
    previewContent: t(`${keyBase}.previewContent`, lang, vars),
  };
}

/**
 * @returns {string[]} GuildConfig.announcements subdoc field names (e.g. "weeklyReset")
 */
function announcementSubdocKeys() {
  return Object.values(ANNOUNCEMENT_REGISTRY).map((r) => r.subdocKey);
}

/**
 * Resolve the legacy/missing-field default for one announcement subdoc.
 * Most historical types are on by default; high-volume opt-in types can
 * declare `defaultEnabled: false` in the registry without introducing a
 * second hard-coded defaults table.
 * @param {string} subdocKey
 * @returns {boolean}
 */
function announcementSubdocDefaultEnabled(subdocKey) {
  const entry = Object.values(ANNOUNCEMENT_REGISTRY)
    .find((candidate) => candidate.subdocKey === subdocKey);
  return entry?.defaultEnabled !== false;
}

/**
 * Type keys whose destination admins can redirect via /raid-announce
 * set-channel. Channel-bound types (greeting, cleanup, whisper-ack) are
 * excluded because their message text refers to the monitor channel.
 * @returns {string[]}
 */
function announcementOverridableTypeKeys() {
  return Object.entries(ANNOUNCEMENT_REGISTRY)
    .filter(([, entry]) => entry.channelOverridable === true)
    .map(([key]) => key);
}

module.exports = {
  announcementTypeKeys,
  announcementTypeEntry,
  announcementSubdocKeys,
  announcementSubdocDefaultEnabled,
  announcementOverridableTypeKeys,
};
