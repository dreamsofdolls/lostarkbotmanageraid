/**
 * services/raid/schedulers/weekly-reset.js
 * Weekly reset service: fires every Wed 17:00 VN (10:00 UTC) · marks
 * every stale User doc with the new week key, clears raid progress
 * and per-character side tasks, then posts the per-guild reset-
 * announcement (the 30-min self-deleting marker). Catch-up safe · if
 * the bot is offline across the boundary, the next tick rolls every
 * stale user forward.
 */

const User = require("../../../models/user");
const { saveWithRetry } = require("../../../models/user");
const GuildConfig = require("../../../models/guildConfig");
const { t, getGuildLanguage } = require("../../i18n");
const { RAID_ORDER } = require("../../../domain/raid-catalog");
const {
  getGateKeys,
  getRequirementFor,
  normalizeRaidModeKey,
  setAssignedRaidMode,
  toPlainAssignedRaid,
} = require("../../../utils/raid/common/character/assigned-raids");
const { getGoldOverride } = require("../../../utils/raid/common/character/gold-policy");
const { resolveGuildChannel } = require("../../discord/resolve-guild-channel");
const { isDuringArtistSleep } = require("../../../utils/raid/schedule/artist-clock");
const {
  createNonOverlappingIntervalRunner,
} = require("./scheduler-runner");
const {
  claimGuildState,
  releaseGuildClaim,
} = require("./guild-state-claim");
const {
  weeklyResetStartMs,
} = require("../../../utils/raid/schedule/reset-windows");
const { mapWithConcurrency } = require("../../../utils/async/bounded-concurrency");

const WEEKLY_RESET_CONCURRENCY = 8;

const WEEKLY_ANNOUNCEMENT_TTL_MS = 30 * 60 * 1000; // marker sits 30 min before self-delete
const WEEKLY_RESET_TICK_MS = 30 * 60 * 1000;
let weeklyResetSchedulerStartedAtMs = null;

/**
 * ISO-week string for a given moment, computed in UTC.
 * Used both as the reset cursor ("has this week been processed?") and as the
 * trigger comparison ("is the stored cursor behind the current target week?").
 */
function getWeekKey(date = new Date()) {
  const utcDate = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNumber);

  const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1));
  const weekNumber = Math.ceil((((utcDate - yearStart) / 86400000) + 1) / 7);
  return `${utcDate.getUTCFullYear()}-W${String(weekNumber).padStart(2, "0")}`;
}

/**
 * Target week key for reset purposes: the ISO week of the current reset
 * window's start (Wednesday 10:00 UTC = Wednesday 17:00 Vietnam time). Before
 * that moment in a given ISO week, the target is the PREVIOUS ISO week (so
 * users stay on last week's key). At or after that moment, the target is the
 * current ISO week. This lets catch-up runs on non-Wednesdays still pick up
 * any users whose cursor lags the current target - the window missing bug.
 */
function getTargetResetKey(now = new Date()) {
  return getWeekKey(new Date(weeklyResetStartMs(now)));
}

function getCurrentResetStartMs(now = new Date()) {
  return weeklyResetStartMs(now);
}

function shouldPreserveCurrentWeekCompletion(timestamp, preserveSinceMs) {
  if (!(Number(preserveSinceMs) > 0)) return false;
  return Number(timestamp) >= preserveSinceMs;
}

function applyPendingModeAfterGateClear(character, assignedRaids, raidKey) {
  const raid = assignedRaids?.[raidKey];
  const pendingModeKey = normalizeRaidModeKey(raidKey, raid?.pendingModeKey);
  if (!raid?.pendingModeKey) return;

  const plain = toPlainAssignedRaid(raid);
  const requirement = pendingModeKey ? getRequirementFor(raidKey, pendingModeKey) : null;
  const itemLevel = Number(character?.itemLevel) || 0;
  const hasPreservedClear = getGateKeys(plain).some((gate) => (
    Number(plain[gate]?.completedDate) > 0
  ));

  if (!requirement || itemLevel < requirement.minItemLevel || hasPreservedClear) {
    delete plain.pendingModeKey;
    delete plain.pendingModeAuto;
    assignedRaids[raidKey] = plain;
    return;
  }

  assignedRaids[raidKey] = setAssignedRaidMode(plain, raidKey, pendingModeKey);
}

function clearCharacterProgress(character, { preserveSinceMs = null } = {}) {
  const assignedRaids = character.assignedRaids || {};
  for (const raidKey of RAID_ORDER) {
    if (!assignedRaids[raidKey]) continue;
    // assignedRaids is a strict:false subdoc: copy to a plain object before
    // updating so gate resets and legacy gold-flag cleanup reach save().
    // Canonical `goldOverride` persists across weekly resets (like `modeKey`
    // and `hidden`); users clear it explicitly with the Gold view Reset button.
    const raid = toPlainAssignedRaid(assignedRaids[raidKey]);
    const goldOverride = getGoldOverride(raid);
    delete raid.goldDisabled;
    delete raid.goldForced;
    if (goldOverride) raid.goldOverride = goldOverride;
    else delete raid.goldOverride;
    const gateKeys = getGateKeys(raid);
    for (const gate of gateKeys) {
      if (!raid[gate]) continue;
      if (shouldPreserveCurrentWeekCompletion(raid[gate].completedDate, preserveSinceMs)) {
        continue;
      }
      raid[gate].completedDate = null;
    }
    assignedRaids[raidKey] = raid;
    applyPendingModeAfterGateClear(character, assignedRaids, raidKey);
  }

  const tasks = Array.isArray(character.tasks) ? character.tasks : [];
  for (const task of tasks) {
    if (shouldPreserveCurrentWeekCompletion(task.completionDate, preserveSinceMs)) {
      continue;
    }
    task.completions = 0;
    task.completionDate = null;
  }

  character.assignedRaids = assignedRaids;
  character.tasks = tasks;
}

/**
 * Roll every stale User doc forward to the current week and post the
 * per-guild reset-announcement. Idempotent · users already on the
 * current week are skipped, and the announcement marker self-deletes
 * after WEEKLY_ANNOUNCEMENT_TTL_MS so a missed tick doesn't double-post.
 * @param {Date} [now=new Date()] - timestamp override for tests
 * @returns {Promise<{skipped: boolean, resetKey: string, matchedCount: number, modifiedCount: number}>}
 *   the target week key, how many stale users were found and how many were saved
 */
async function resetWeekly(now = new Date()) {
  const targetKey = getTargetResetKey(now);

  const staleUsers = await User.find({ weeklyResetKey: { $ne: targetKey } }).select("_id discordId").lean();
  const outcomes = await mapWithConcurrency(
    staleUsers,
    WEEKLY_RESET_CONCURRENCY,
    async ({ discordId }) => {
      try {
        return await saveWithRetry(async () => {
          const user = await User.findOne({ discordId });
          if (!ensureFreshWeek(user, now)) return false;
          await user.save();
          return true;
        });
      } catch (error) {
        console.error(
          `[weekly-reset] Failed to reset discordId=${discordId}: ${error.message}`
        );
        return false;
      }
    }
  );
  const modifiedCount = outcomes.filter(Boolean).length;

  return {
    skipped: false,
    resetKey: targetKey,
    matchedCount: staleUsers.length,
    modifiedCount,
  };
}

/**
 * True if `now` falls within 24h after the most recent Wed 10:00 UTC
 * reset moment (= Wed 17:00 Vietnam time). Window covers Wed 17:00 VN
 * through Thu 17:00 VN. Used to gate the weekly-reset announcement so
 * that mid-week onboarding events (new user joining on Friday gets
 * weeklyResetKey stamped, which would otherwise trigger a stale
 * "new week" announcement) are filtered out.
 *
 * Why stateless over module-level lastKnownTargetKey tracking: a bot
 * restart loses module state and would misclassify the first post-restart
 * tick as either "always fresh" (spurious announcements on every deploy)
 * or "always seen" (miss announcement after a Wed-17 reboot). UTC wall-
 * clock derived is stable across restarts.
 *
 * Trade-off: if the bot is offline for > 24h straddling Wed 17 VN, this
 * week's announcement is missed. Users still observe progress reset via
 * /raid-status; only the celebratory channel post is skipped. Acceptable
 * for rare long outages.
 */
function isWithinWeeklyResetWindow(now = new Date()) {
  return now.getTime() - weeklyResetStartMs(now) < 24 * 60 * 60 * 1000;
}

/**
 * For each guild with either a configured monitor channel OR an explicit
 * weekly-reset override channel, post a weekly-reset announcement tagged
 * with the current target week key and self-delete after
 * WEEKLY_ANNOUNCEMENT_TTL_MS. Dedup per guild via
 * `GuildConfig.lastWeeklyAnnouncementKey` so a catch-up tick in the same
 * ISO week doesn't re-announce. Silent failure path - bot without
 * Send Messages perm or deleted channel just skips without throwing. A guild
 * where Artist is asleep on its clock is skipped unclaimed; only the tick that
 * resets users calls this, so that post is dropped, like one missed in an
 * outage.
 * @param {object} client - Discord client
 * @param {string} targetKey - reset key the announcement belongs to
 * @param {object} [deps] - test seams, `nowDate` included
 * @returns {Promise<void>}
 */
async function postWeeklyResetAnnouncements(client, targetKey, {
  GuildConfigModel = GuildConfig,
  getGuildLanguageFn = getGuildLanguage,
  resolveGuildChannelFn = resolveGuildChannel,
  scheduleMessageDeleteFn = null,
  setTimeoutFn = setTimeout,
  nowDate = () => new Date(),
} = {}) {
  if (!client || !targetKey) return;
  let configs;
  try {
    configs = await GuildConfigModel.find({
      $and: [
        {
          $or: [
            { raidChannelId: { $ne: null } },
            { "announcements.weeklyReset.channelId": { $ne: null } },
          ],
        },
        {
          $or: [
            { lastWeeklyAnnouncementKey: null },
            { lastWeeklyAnnouncementKey: { $ne: targetKey } },
          ],
        },
      ],
    }).lean();
  } catch (err) {
    console.warn("[weekly-reset] announcement config load failed:", err?.message || err);
    return;
  }
  if (!configs.length) return;

  for (const cfg of configs) {
    // /raid-announce per-guild enable + channel override. `.lean()` skips
    // schema defaults so legacy guilds without `announcements` subdoc get
    // the intended default (enabled=true, no override).
    const weeklyCfg = cfg.announcements?.weeklyReset || {};
    const weeklyEnabled = weeklyCfg.enabled !== false;
    if (!weeklyEnabled) continue;
    const targetChannelId = weeklyCfg.channelId || cfg.raidChannelId;
    const channel = await resolveGuildChannelFn(client, cfg.guildId, targetChannelId);
    if (!channel) continue;

    const claimedState = { lastWeeklyAnnouncementKey: targetKey };
    let claimPrevious = null;
    let sentSuccessfully = false;
    try {
      // Per-guild broadcast language - resolved once per guild per tick. JP/
      // EN guilds opt their weekly-reset announcement into their voice via
      // /raid-channel config action:set-language; legacy guilds without the
      // field land on default "vi" through getGuildLanguage's fallback. It is
      // read before the claim because Artist's sleep follows that clock.
      const guildLang = await getGuildLanguageFn(cfg.guildId, { GuildConfigModel });
      if (isDuringArtistSleep(nowDate(), guildLang)) continue;

      claimPrevious = await claimGuildState({
        GuildConfig: GuildConfigModel,
        guildId: cfg.guildId,
        guard: {
          lastWeeklyAnnouncementKey: { $ne: targetKey },
          "announcements.weeklyReset.enabled": { $ne: false },
          raidChannelId: cfg.raidChannelId ?? null,
          "announcements.weeklyReset.channelId": weeklyCfg.channelId ?? null,
        },
        claimedState,
      });
      if (!claimPrevious) continue;

      const sent = await channel.send({
        content: t("announcements.weekly-reset.body", guildLang),
      });
      sentSuccessfully = true;
      if (typeof scheduleMessageDeleteFn === "function") {
        await scheduleMessageDeleteFn({
          sent,
          channel,
          ttlMs: WEEKLY_ANNOUNCEMENT_TTL_MS,
          logTag: "weekly-reset",
        });
      } else {
        setTimeoutFn(() => sent.delete().catch(() => {}), WEEKLY_ANNOUNCEMENT_TTL_MS);
      }
    } catch (err) {
      if (claimPrevious && !sentSuccessfully) {
        await releaseGuildClaim({
          GuildConfig: GuildConfigModel,
          guildId: cfg.guildId,
          claimedState,
          previousState: claimPrevious,
        }, (rollbackError) => console.warn(
          `[weekly-reset] announcement claim rollback failed guild=${cfg.guildId}:`,
          rollbackError?.message || rollbackError
        ));
      }
      console.warn(
        `[weekly-reset] announcement post failed guild=${cfg.guildId}:`,
        err?.message || err
      );
    }
  }
}

/**
 * Start the weekly-reset scheduler · runs `resetWeekly` every
 * WEEKLY_RESET_TICK_MS (30 min) so a bot restart catches up at the
 * next aligned slot. Stamps the started-at time for ops visibility
 * via `getWeeklyResetSchedulerStartedAtMs`.
 * @param {import('discord.js').Client} client - Discord client (the
 *   announcement post path needs it to fetch channels).
 * @returns {NodeJS.Timeout} interval handle
 */
function startWeeklyResetJob(client, { scheduleMessageDeleteFn = null } = {}) {
  weeklyResetSchedulerStartedAtMs = Date.now();
  const run = async () => {
    try {
      const result = await resetWeekly();
      if (result.matchedCount > 0) {
        console.log(
          `[weekly-reset] resetKey=${result.resetKey} matched=${result.matchedCount} modified=${result.modifiedCount}`
        );
      }
      // Gate the announcement on BOTH a successful reset (modifiedCount > 0
      // = some user actually got reset this tick) AND the 24h post-reset
      // window (Wed 17:00 VN → Thu 17:00 VN). Together these identify a
      // "reset boundary was just crossed" event:
      //   - modifiedCount > 0 alone fires on mid-week new-user onboarding
      //     (user joined Friday, gets weeklyResetKey stamped → modified=1).
      //   - window alone fires on every tick Wed 17 → Thu 17 even when
      //     no reset actually happened (e.g. catch-up after Wed-17-VN-first
      //     tick already posted and now dedup is stamped - harmless but
      //     waste of 30-min tick wake time).
      // Per-guild dedup inside postWeeklyResetAnnouncements prevents
      // double-posts within the same window; this outer gate prevents
      // stale "Tuần mới" posts outside Wed-17-VN → Thu-17-VN entirely.
      if (result.modifiedCount > 0 && isWithinWeeklyResetWindow()) {
        await postWeeklyResetAnnouncements(client, result.resetKey, {
          scheduleMessageDeleteFn,
        });
      }
    } catch (error) {
      console.error("[weekly-reset] Failed to reset raid completion:", error.message);
    }
  };

  const runner = createNonOverlappingIntervalRunner({
    tickMs: WEEKLY_RESET_TICK_MS,
    runTick: run,
    overlapMessage: "[weekly-reset] skipped overlapping tick",
  });
  return runner.start();
}

function getWeeklyResetSchedulerStartedAtMs() {
  return weeklyResetSchedulerStartedAtMs;
}

/**
 * Freshen a User-shaped document (hydrated or plain snapshot) to the current
 * target reset key.
 * If the user's weeklyResetKey lags the current target (i.e. last-passed
 * Wed 10:00 UTC = Wed 17:00 Vietnam time), clear every character's
 * gate-completedDate and task counters and bump the key. Idempotent:
 * when the key already matches the target, this is a no-op and returns false.
 *
 * Call this at the start of every write path (/raid-set, /raid-add-roster)
 * so a command cannot silently set data that the weekly reset job is
 * about to wipe on its next 30-minute tick.
 */
function ensureFreshWeek(user, now = new Date()) {
  if (!user) return false;
  const targetKey = getTargetResetKey(now);
  if (user.weeklyResetKey === targetKey) return false;
  const resetStartMs = getCurrentResetStartMs(now);

  for (const account of user.accounts || []) {
    for (const character of account.characters || []) {
      clearCharacterProgress(character, { preserveSinceMs: resetStartMs });
    }
  }
  user.weeklyResetKey = targetKey;
  return true;
}

module.exports = {
  startWeeklyResetJob,
  getWeeklyResetSchedulerStartedAtMs,
  WEEKLY_RESET_TICK_MS,
  getTargetResetKey,
  getCurrentResetStartMs,
  ensureFreshWeek,
  clearCharacterProgress,
  postWeeklyResetAnnouncements,
  resetWeekly,
};
