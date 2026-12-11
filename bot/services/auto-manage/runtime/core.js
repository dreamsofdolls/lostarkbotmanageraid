"use strict";

const {
  DEFAULT_AUTO_MANAGE_SYNC_COOLDOWN_MS,
  getAutoManageCooldownMs: getAutoManageCooldownMsDefault,
} = require("../../access/manager");
const { createBibleClient } = require("../bible/client");
const { isPublicLogDisabledError } = require("../bible/error-kinds");
const {
  stampAutoManageAttemptFromReport,
} = require("../reports/utils");
const { createAutoManageReportEmbeds } = require("../reports/embeds");
const {
  createAutoManageApplier,
} = require("./pipeline/apply");
const {
  createAutoManageEntryKey,
} = require("./support/entry-key");
const {
  createAutoManageGatherer,
} = require("./pipeline/gather");
const {
  createAutoManageSyncSlotManager,
} = require("./support/slot");
const {
  createAutoManageReconciler,
} = require("./pipeline/reconcile");
const { assertBibleSyncAllowed } = require("./support/sync-mode");
const { hasRosterAccounts } = require("../../../utils/user-doc");
const {
  weeklyResetStartMs: weekResetStartMs,
} = require("../../../utils/raid/schedule/reset-windows");
const {
  publishRaidProgressUpdated: defaultPublishRaidProgressUpdated,
} = require("../../local-sync/core/apply-events");

function createAutoManageCoreService({
  EmbedBuilder,
  UI,
  User,
  saveWithRetry,
  ensureFreshWeek,
  normalizeName,
  toModeLabel,
  getCharacterName,
  getCharacterClass,
  fetchRosterCharacters,
  buildFetchedRosterIndexes,
  findFetchedRosterMatchForCharacter,
  getRaidGateForBoss,
  RAID_REQUIREMENT_MAP,
  getGatesForRaid,
  normalizeAssignedRaid,
  ensureAssignedRaids,
  bibleLimiter,
  getAutoManageCooldownMs = getAutoManageCooldownMsDefault,
  onAutoManageCollected = null,
  publishRaidProgressUpdated = defaultPublishRaidProgressUpdated,
}) {
  const {
    fetchBibleCharacterMetaWithLimiter,
    fetchBibleLogsSinceWeekReset,
  } = createBibleClient({ bibleLimiter });
  const {
    AUTO_MANAGE_SYNC_COOLDOWN_MS,
    acquireAutoManageSyncSlot,
    formatAutoManageCooldownRemaining,
  } = createAutoManageSyncSlotManager({
    User,
    getAutoManageCooldownMs,
    defaultCooldownMs: DEFAULT_AUTO_MANAGE_SYNC_COOLDOWN_MS,
  });
  const {
    buildAutoManageHiddenCharsWarningEmbed,
    buildAutoManageSyncReportEmbed,
  } = createAutoManageReportEmbeds({
    EmbedBuilder,
    UI,
    getAutoManageCooldownMs,
  });
  const {
    reconcileCharacterFromLogs,
  } = createAutoManageReconciler({
    ensureAssignedRaids,
    getRaidGateForBoss,
    RAID_REQUIREMENT_MAP,
    toModeLabel,
    normalizeName,
    normalizeAssignedRaid,
    getGatesForRaid,
  });

  const autoManageEntryKey = createAutoManageEntryKey(normalizeName);
  const {
    gatherAutoManageLogsForUserDoc,
  } = createAutoManageGatherer({
    autoManageEntryKey,
    buildFetchedRosterIndexes,
    fetchBibleCharacterMetaWithLimiter,
    fetchBibleLogsSinceWeekReset,
    fetchRosterCharacters,
    findFetchedRosterMatchForCharacter,
    getCharacterClass,
    getCharacterName,
    normalizeName,
  });
  const {
    applyAutoManageCollected,
  } = createAutoManageApplier({
    autoManageEntryKey,
    getCharacterClass,
    getCharacterName,
    isPublicLogDisabledError,
    reconcileCharacterFromLogs,
  });

  async function stampAutoManageAttempt(discordId) {
    try {
      await User.updateOne(
        { discordId },
        { $set: { lastAutoManageAttemptAt: Date.now() } }
      );
    } catch (err) {
      console.warn(
        "[auto-manage] stamp attempt failed:",
        err?.message || err
      );
    }
  }

  async function gatherForCommit(discordId, weekResetStart) {
    const seedDoc = await User.findOne({ discordId }, null, { lean: true });
    if (!seedDoc) return { missingUser: true, collected: undefined };
    assertBibleSyncAllowed(seedDoc);
    if (!hasRosterAccounts(seedDoc)) {
      return { collected: [] };
    }
    ensureFreshWeek(seedDoc);
    return {
      collected: await gatherAutoManageLogsForUserDoc(seedDoc, weekResetStart),
    };
  }

  /**
   * Turn auto-manage on and apply one Bible sync in the same save.
   * @param {string} discordId
   * @param {number} weekResetStart - current week's reset time in ms
   * @param {object[]|null} [preCollected] - logs a probe already gathered
   * @returns {Promise<{report: object|undefined, userDoc: object|null}>} the
   *   report and the document as saved; `userDoc` is null when the user
   *   record is gone
   */
  async function commitAutoManageOn(discordId, weekResetStart, preCollected = null) {
    let collected = preCollected;
    if (!collected) {
      const gathered = await gatherForCommit(discordId, weekResetStart);
      if (gathered.missingUser) return { report: undefined, userDoc: null };
      collected = gathered.collected;
    }

    let finalReport;
    let savedDoc = null;
    await saveWithRetry(async () => {
      const fresh = await User.findOne({ discordId });
      if (!fresh) return;
      assertBibleSyncAllowed(fresh);
      fresh.autoManageEnabled = true;
      if (!hasRosterAccounts(fresh)) {
        fresh.lastAutoManageAttemptAt = Date.now();
        await fresh.save();
        finalReport = { appliedTotal: 0, perChar: [] };
        savedDoc = fresh;
        return;
      }
      ensureFreshWeek(fresh);
      finalReport = applyAutoManageCollected(fresh, weekResetStart, collected);
      const now = Date.now();
      stampAutoManageAttemptFromReport(fresh, finalReport, now);
      await fresh.save();
      savedDoc = fresh;
    });

    if (savedDoc) {
      publishRaidProgressUpdated({ discordId });
    }

    if (
      typeof onAutoManageCollected === "function"
      && savedDoc
      && Array.isArray(collected)
      && collected.length > 0
    ) {
      void Promise.resolve(onAutoManageCollected({
        discordId,
        weekResetStart,
        collected,
      })).catch((err) => {
        console.warn("[support-whitelist-public] post-sync hook failed:", err?.message || err);
      });
    }

    return { report: finalReport, userDoc: savedDoc };
  }

  return {
    AUTO_MANAGE_SYNC_COOLDOWN_MS,
    getAutoManageCooldownMs,
    acquireAutoManageSyncSlot,
    formatAutoManageCooldownRemaining,
    autoManageEntryKey,
    gatherAutoManageLogsForUserDoc,
    applyAutoManageCollected,
    stampAutoManageAttempt,
    isPublicLogDisabledError,
    commitAutoManageOn,
    buildAutoManageHiddenCharsWarningEmbed,
    buildAutoManageSyncReportEmbed,
    weekResetStartMs,
  };
}

module.exports = {
  createAutoManageCoreService,
};
