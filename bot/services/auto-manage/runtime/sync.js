"use strict";

const {
  hasAppliedAutoManageDelta,
  stampAutoManageAttemptFromReport,
  toPlainUserDoc,
} = require("../reports/utils");
const { hasRosterAccounts } = require("../../../utils/user-doc");
const {
  publishRaidProgressUpdated: defaultPublishRaidProgressUpdated,
} = require("../../local-sync/core/apply-events");

function createAutoManageSyncService(deps) {
  const {
    User,
    saveWithRetry,
    ensureFreshWeek,
    applyAutoManageCollected,
    onAutoManageCollected = null,
    publishRaidProgressUpdated = defaultPublishRaidProgressUpdated,
  } = deps;

  async function commitAutoManageCollected(
    discordId,
    weekResetStart,
    collected,
    options = {}
  ) {
    const committed = await saveWithRetry(async () => {
      const doc = await User.findOne({ discordId });
      if (!doc) {
        return { status: "missing-user", report: null, snapshot: null };
      }
      if (doc.localSyncEnabled) {
        return { status: "local-sync-active", report: null, snapshot: toPlainUserDoc(doc) };
      }
      if (options.requireRoster === true && !hasRosterAccounts(doc)) {
        return { status: "missing-roster", report: null, snapshot: null };
      }

      ensureFreshWeek(doc);
      let report = null;
      let status = "attempt-stamped";
      const now = Date.now();

      if (collected && doc.autoManageEnabled) {
        report = applyAutoManageCollected(doc, weekResetStart, collected);
        if (stampAutoManageAttemptFromReport(doc, report, now)) {
          status = hasAppliedAutoManageDelta(report)
            ? "synced-with-delta"
            : "synced-no-delta";
        } else {
          status = "all-chars-failed";
        }
      } else {
        doc.lastAutoManageAttemptAt = now;
      }

      await doc.save();
      return {
        status,
        report,
        snapshot: toPlainUserDoc(doc),
      };
    });

    const didCommitProgress =
      committed?.status === "synced-with-delta" || committed?.status === "synced-no-delta";
    if (didCommitProgress) {
      publishRaidProgressUpdated({ discordId });
    }

    if (
      typeof onAutoManageCollected === "function"
      && Array.isArray(collected)
      && collected.length > 0
      && didCommitProgress
    ) {
      void Promise.resolve(onAutoManageCollected({
        discordId,
        weekResetStart,
        collected,
      })).catch((err) => {
        console.warn("[support-whitelist-public] post-sync hook failed:", err?.message || err);
      });
    }

    return committed;
  }

  async function applyAutoManageCollectedForStatus(
    discordId,
    weekResetStart,
    collected,
    logLabel
  ) {
    const result = await commitAutoManageCollected(
      discordId,
      weekResetStart,
      collected
    );
    if (!result || result.status === "missing-user") return null;
    console.log(
      `[raid-status] ${logLabel} auto-manage finished for user=${discordId} outcome=${result.status}`
    );
    return result.snapshot;
  }

  return {
    commitAutoManageCollected,
    applyAutoManageCollectedForStatus,
  };
}

module.exports = {
  createAutoManageSyncService,
};
