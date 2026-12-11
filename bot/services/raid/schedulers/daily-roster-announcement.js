"use strict";

const { resolveGuildChannel } = require("../../discord/resolve-guild-channel");
const { isDuringArtistSleep } = require("../../../utils/raid/schedule/artist-clock");
const {
  getAutoManageDailyContext,
} = require("../../auto-manage/runtime/support/daily-backfill");
const {
  claimGuildState,
  releaseGuildClaim,
  sendClaimedPost,
} = require("./guild-state-claim");

const ANNOUNCEMENT_SUBDOC_KEY = "dailyRosterSync";
const DEDUP_FIELD = "lastDailyRosterSyncKey";
const MESSAGE_KEY = "announcements.daily-roster-sync.body";
const EN_SHORT_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
// ICU writes a year-less vi-VN date as "02-10", so vi and jp are built from the key.
const DAY_KEY_FORMATS = {
  vi: (dayKey) => `${dayKey.slice(8, 10)}/${dayKey.slice(5, 7)}`,
  jp: (dayKey) => `${dayKey.slice(5, 7)}/${dayKey.slice(8, 10)}`,
  en: (dayKey) => EN_SHORT_DATE.format(new Date(`${dayKey}T00:00:00Z`)),
};

/**
 * @param {string} dayKey - VN calendar key, YYYY-MM-DD
 * @param {string} lang - guild language
 * @returns {string} the day as the guild language writes a short date
 */
function formatDayKey(dayKey, lang) {
  return (DAY_KEY_FORMATS[lang] || DAY_KEY_FORMATS.en)(dayKey);
}

/**
 * Whether the report rides the guild's raid-channel cleanup notice instead
 * of posting alone: cleanup runs there and the report has no channel of its own.
 * @param {object} cfg - guild config with autoCleanupEnabled and raidChannelId
 * @param {{channelId: string|null}} conf - normalized dailyRosterSync setting
 * @returns {boolean}
 */
function ridesCleanupNotice(cfg, conf) {
  return cfg.autoCleanupEnabled === true
    && Boolean(cfg.raidChannelId)
    && (!conf.channelId || conf.channelId === cfg.raidChannelId);
}

/**
 * @param {string} targetDayKey VN calendar key being completed.
 * @returns {object} Mongo query matching any registered user still unfinished.
 */
function buildUnfinishedRosterQuery(targetDayKey) {
  return {
    "accounts.0": { $exists: true },
    lastAutoManageDailyFinishedDayKey: { $ne: targetDayKey },
  };
}

/**
 * @param {string} targetDayKey VN calendar key being summarized.
 * @returns {object[]} Mongo aggregation pipeline for bounded scalar totals.
 */
function buildDailyRosterSummaryPipeline(targetDayKey) {
  const isOutcome = (outcomes) => ({
    $cond: [
      { $in: ["$lastAutoManageDailyOutcome", outcomes] },
      1,
      0,
    ],
  });

  return [
    {
      $match: {
        "accounts.0": { $exists: true },
        lastAutoManageDailyFinishedDayKey: targetDayKey,
      },
    },
    {
      $group: {
        _id: null,
        userCount: { $sum: 1 },
        rosterCount: { $sum: { $size: { $ifNull: ["$accounts", []] } } },
        syncedCount: { $sum: isOutcome(["success"]) },
        settledCount: { $sum: isOutcome(["all-private", "no-actionable"]) },
        retryExhaustedCount: { $sum: isOutcome(["retry-exhausted", "rate-limited"]) },
      },
    },
    { $project: { _id: 0 } },
  ];
}

/**
 * @param {string} targetDayKey VN calendar key being announced.
 * @returns {object} Mongo query for configured guilds not notified yet.
 */
function buildDailyRosterGuildQuery(targetDayKey) {
  return {
    [DEDUP_FIELD]: { $ne: targetDayKey },
    [`announcements.${ANNOUNCEMENT_SUBDOC_KEY}.enabled`]: { $ne: false },
    $or: [
      { raidChannelId: { $ne: null } },
      { [`announcements.${ANNOUNCEMENT_SUBDOC_KEY}.channelId`]: { $ne: null } },
    ],
  };
}

function createDailyRosterGuildCursor(GuildConfig, targetDayKey) {
  return GuildConfig.find(buildDailyRosterGuildQuery(targetDayKey))
    .select(
      `guildId raidChannelId autoCleanupEnabled ${DEDUP_FIELD} `
      + `announcements.${ANNOUNCEMENT_SUBDOC_KEY}`
    )
    .lean()
    .cursor();
}

async function claimDailyRosterAnnouncement({ GuildConfig, cfg, conf, targetDayKey }) {
  return claimGuildState({
    GuildConfig,
    guildId: cfg.guildId,
    guard: {
      [DEDUP_FIELD]: { $ne: targetDayKey },
      [`announcements.${ANNOUNCEMENT_SUBDOC_KEY}.enabled`]: { $ne: false },
      raidChannelId: cfg.raidChannelId ?? null,
      [`announcements.${ANNOUNCEMENT_SUBDOC_KEY}.channelId`]: conf.channelId ?? null,
    },
    claimedState: { [DEDUP_FIELD]: targetDayKey },
  });
}

function buildDailyRosterAnnouncementContent({ t, lang, targetDayKey, summary }) {
  return t(MESSAGE_KEY, lang, {
    date: formatDayKey(targetDayKey, lang),
    userCount: summary.userCount,
    rosterCount: summary.rosterCount,
    syncedCount: summary.syncedCount,
    settledCount: summary.settledCount,
    retryExhaustedCount: summary.retryExhaustedCount,
  });
}

/**
 * @param {object} deps persistence, Discord delivery and localization helpers,
 *   and a `nowDate` clock for Artist's sleep window.
 * @returns {{notifyDailyRosterSync: Function}} Daily aggregate announcer.
 */
function createDailyRosterAnnouncementService({
  User,
  GuildConfig,
  getAnnouncementsConfig,
  getGuildLanguage,
  postChannelAnnouncement,
  t,
  resolveGuildChannelFn = resolveGuildChannel,
  nowDate = () => new Date(),
}) {
  // Cache daily summary per cleanup-tick Date instance so multi-guild cleanup
  // ticks run User.exists + User.aggregate once instead of once per guild.
  const cleanupSummaryByTick = new WeakMap();

  async function resolveGuildDelivery(client, cfg) {
    const conf = getAnnouncementsConfig(cfg)?.[ANNOUNCEMENT_SUBDOC_KEY];
    if (!conf || conf.enabled === false || ridesCleanupNotice(cfg, conf)) return null;
    const channelId = conf.channelId || cfg.raidChannelId;
    if (!channelId) return null;

    const channel = await resolveGuildChannelFn(
      client,
      cfg.guildId,
      channelId
    );
    return channel ? { cfg, conf, channel } : null;
  }

  async function loadDailyRosterSummary(targetDayKey) {
    if (await User.exists(buildUnfinishedRosterQuery(targetDayKey))) {
      return { summary: null, reason: "unfinished" };
    }
    const [summary = null] = await User.aggregate(
      buildDailyRosterSummaryPipeline(targetDayKey)
    );
    return summary && Number(summary.userCount) > 0
      ? { summary, reason: null }
      : { summary: null, reason: "no-rosters" };
  }

  async function notifyGuild({ delivery, summary, targetDayKey }) {
    const { cfg, conf, channel } = delivery;
    if (cfg[DEDUP_FIELD] === targetDayKey) return false;

    let lang;
    let content;
    try {
      lang = await getGuildLanguage(cfg.guildId, { GuildConfigModel: GuildConfig });
      content = buildDailyRosterAnnouncementContent({
        t,
        lang,
        targetDayKey,
        summary,
      });
    } catch (err) {
      console.warn(
        `[daily-roster-sync] guild=${cfg.guildId} content build failed:`,
        err?.message || err
      );
      return false;
    }
    // The report waits unclaimed while Artist sleeps on the guild's clock;
    // every daily tick retries it, so it posts from her wake-up hour.
    if (isDuringArtistSleep(nowDate(), lang)) return false;

    let claimPrevious;
    try {
      claimPrevious = await claimDailyRosterAnnouncement({
        GuildConfig,
        cfg,
        conf,
        targetDayKey,
      });
    } catch (err) {
      console.error(
        `[daily-roster-sync] guild=${cfg.guildId} claim failed:`,
        err?.message || err
      );
      return false;
    }
    if (!claimPrevious) return false;

    return sendClaimedPost({
      send: () => postChannelAnnouncement(channel, content, 0, "daily roster sync"),
      claim: { GuildConfig, guildId: cfg.guildId, claimedState: { [DEDUP_FIELD]: targetDayKey }, previousState: claimPrevious },
      label: "[daily-roster-sync]",
      detail: `target=${targetDayKey}`,
    });
  }

  async function notifyDailyRosterSync(client, dailyContext) {
    const { targetDayKey } = dailyContext;
    let notifiedCount = 0;
    let cursor = null;
    try {
      cursor = createDailyRosterGuildCursor(GuildConfig, targetDayKey);
      const iterator = cursor[Symbol.asyncIterator]();
      let next = await iterator.next();
      if (next.done) return { notifiedCount: 0, reason: "no-target-guilds" };

      let firstDelivery = null;
      while (!next.done && !firstDelivery) {
        firstDelivery = await resolveGuildDelivery(client, next.value);
        if (!firstDelivery) next = await iterator.next();
      }
      if (!firstDelivery) {
        return { notifiedCount: 0, reason: "no-deliverable-guilds" };
      }

      const { summary, reason } = await loadDailyRosterSummary(targetDayKey);
      if (!summary) return { notifiedCount: 0, reason };

      if (await notifyGuild({ delivery: firstDelivery, summary, targetDayKey })) {
        notifiedCount += 1;
      }

      next = await iterator.next();
      while (!next.done) {
        const delivery = await resolveGuildDelivery(client, next.value);
        if (delivery && await notifyGuild({ delivery, summary, targetDayKey })) {
          notifiedCount += 1;
        }
        next = await iterator.next();
      }

      return { notifiedCount, reason: "complete", summary };
    } catch (err) {
      console.error("[daily-roster-sync] guild scan failed:", err?.message || err);
      return { notifiedCount, reason: "guild-scan-failed" };
    } finally {
      if (cursor && typeof cursor.close === "function") {
        try {
          await cursor.close();
        } catch (err) {
          console.warn("[daily-roster-sync] guild cursor close failed:", err?.message || err);
        }
      }
    }
  }

  /**
   * Claim the finished day's report for a guild whose cleanup notice carries it.
   * @param {object} options
   * @param {object} options.cfg - guild config as the cleanup tick loaded it
   * @param {string} options.lang - guild language
   * @param {Date} options.now - cleanup tick clock
   * @returns {Promise<{content: string, release: () => Promise<boolean>}|null>}
   *   the report lines and a release for a notice that failed to post, or
   *   null when there is nothing to carry or another replica claimed it
   */
  async function claimCleanupDigest({ cfg, lang, now }) {
    const conf = getAnnouncementsConfig(cfg)?.[ANNOUNCEMENT_SUBDOC_KEY];
    const { targetDayKey } = getAutoManageDailyContext(now);
    if (!conf?.enabled || !ridesCleanupNotice(cfg, conf) || cfg[DEDUP_FIELD] === targetDayKey) {
      return null;
    }
    const tickCache = now && typeof now === "object"
      ? (cleanupSummaryByTick.get(now) || (() => {
          const map = new Map();
          cleanupSummaryByTick.set(now, map);
          return map;
        })())
      : null;
    let summaryResult;
    if (tickCache && tickCache.has(targetDayKey)) {
      summaryResult = tickCache.get(targetDayKey);
    } else {
      summaryResult = await loadDailyRosterSummary(targetDayKey);
      if (tickCache) tickCache.set(targetDayKey, summaryResult);
    }
    const { summary } = summaryResult;
    if (!summary) return null;

    const claimPrevious = await claimDailyRosterAnnouncement({ GuildConfig, cfg, conf, targetDayKey });
    if (!claimPrevious) return null;
    return {
      content: buildDailyRosterAnnouncementContent({ t, lang, targetDayKey, summary }),
      release: () => releaseGuildClaim(
        { GuildConfig, guildId: cfg.guildId, claimedState: { [DEDUP_FIELD]: targetDayKey }, previousState: claimPrevious },
        (rollbackError) => console.error(
          `[daily-roster-sync] guild=${cfg.guildId} cleanup claim rollback failed:`,
          rollbackError?.message || rollbackError
        )
      ),
    };
  }

  return { notifyDailyRosterSync, claimCleanupDigest };
}

module.exports = {
  DEDUP_FIELD,
  buildDailyRosterSummaryPipeline,
  buildUnfinishedRosterQuery,
  createDailyRosterAnnouncementService,
};
