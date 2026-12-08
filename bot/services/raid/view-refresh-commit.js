"use strict";

const {
  stampAutoManageAttemptFromReport,
  toPlainUserDoc,
} = require("../auto-manage/reports/utils");
const {
  publishRaidProgressUpdated: defaultPublishRaidProgressUpdated,
} = require("../local-sync/core/apply-events");

/**
 * Persist one collected raid-view refresh through the shared retry boundary.
 *
 * Both /raid-status and /raid-check collect stale roster data and optional
 * auto-manage results before entering this phase. Keeping the mutations here
 * guarantees that weekly reset, roster refresh, attempt stamps, and save rules
 * stay identical while each caller retains its own gather/timeout policy.
 */
async function commitCollectedRaidViewRefresh({
  User,
  saveWithRetry,
  discordId,
  ensureFreshWeek,
  applyStaleAccountRefreshes,
  refreshCollected,
  applyAutoManageCollected,
  autoManageCollected,
  autoManageWeekResetStart,
  autoManageBibleHit,
  onAutoManageReport = null,
  onAutoManageCollected = null,
  publishRaidProgressUpdated = defaultPublishRaidProgressUpdated,
}) {
  const committed = await saveWithRetry(async () => {
    const doc = await User.findOne({ discordId });
    if (!doc) return { snapshot: null, shouldPublish: false, didAutoManageProgress: false };

    const didFreshenWeek = ensureFreshWeek(doc);
    const didRefresh = applyStaleAccountRefreshes(doc, refreshCollected);

    let didAutoManage = false;
    let didAutoManageProgress = false;
    if (autoManageCollected && doc.autoManageEnabled) {
      const autoReport = applyAutoManageCollected(
        doc,
        autoManageWeekResetStart,
        autoManageCollected
      );
      stampAutoManageAttemptFromReport(doc, autoReport, Date.now());
      onAutoManageReport?.(autoReport);
      didAutoManage = true;
      didAutoManageProgress = true;
    } else if (autoManageBibleHit) {
      doc.lastAutoManageAttemptAt = Date.now();
      didAutoManage = true;
    }

    if (didFreshenWeek || didRefresh || didAutoManage) await doc.save();
    return {
      snapshot: toPlainUserDoc(doc),
      shouldPublish: didFreshenWeek || didRefresh || didAutoManageProgress,
      didAutoManageProgress,
    };
  });
  if (committed.shouldPublish && committed.snapshot) {
    publishRaidProgressUpdated({ discordId });
  }
  if (
    committed.didAutoManageProgress
    && committed.snapshot
    && typeof onAutoManageCollected === "function"
    && Array.isArray(autoManageCollected)
    && autoManageCollected.length > 0
  ) {
    void Promise.resolve(onAutoManageCollected({
      discordId,
      weekResetStart: autoManageWeekResetStart,
      collected: autoManageCollected,
    })).catch((err) => {
      console.warn("[support-whitelist-public] post-sync hook failed:", err?.message || err);
    });
  }
  return committed.snapshot;
}

module.exports = {
  commitCollectedRaidViewRefresh,
};
