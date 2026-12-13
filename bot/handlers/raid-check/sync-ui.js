/**
 * sync-ui.js
 *
 * The /raid-check Sync button flow.
 *
 * Two exports:
 *   - buildRaidCheckSyncDMEmbed: pure embed builder for the DM the
 *     target member receives after Sync surfaces new gates from bible.
 *   - handleRaidCheckSyncClick: the Sync button handler. Walks every
 *     opted-in pending user, runs the auto-manage gather + apply via
 *     limiter, then DMs each user whose progress changed.
 */

const {
  NoticeKind,
  buildNoticeEmbed,
  editNotice,
  getCharacterName,
  INLINE_SPACER,
} = require("../../utils/raid/common/shared");
// tPick, not t: the sync report titles are variant pools; other keys pass through.
const { tPick: t, getUserLanguage } = require("../../services/i18n");
const { hasRosterAccounts } = require("../../utils/user-doc");
const { selectLeanWhenSupported } = require("../../utils/mongo-query");
const { NO_SYNC_SLOT } = require("../../services/auto-manage/runtime/support/slot");
const {
  getAppliedAutoManageEntries,
  getAutoManageEntries,
} = require("../../services/auto-manage/reports/utils");

// The sync report's kind, title and next step by how the run went: nobody
// synced and someone failed is a failure, any failure or skip is partial.
const SYNC_REPORT_OUTCOMES = Object.freeze({
  done: {
    kind: NoticeKind.DONE,
    titleKey: "raid-check.syncFlow.reportTitle",
    tipKey: "raid-check.syncFlow.reportLineAllHint",
  },
  partial: {
    kind: NoticeKind.PARTIAL,
    titleKey: "raid-check.syncFlow.reportTitlePartial",
    tipKey: "raid-check.syncFlow.reportLineAllHint",
  },
  failure: {
    kind: NoticeKind.FAILURE,
    titleKey: "raid-check.syncFlow.reportTitleFailed",
    tipKey: "raid-check.syncFlow.reportHintAllFailed",
  },
});

function syncReportOutcome({ syncedCount, failedCount, skippedCount }) {
  if (failedCount > 0 && syncedCount === 0) return SYNC_REPORT_OUTCOMES.failure;
  if (failedCount > 0 || skippedCount > 0) return SYNC_REPORT_OUTCOMES.partial;
  return SYNC_REPORT_OUTCOMES.done;
}

/**
 * Build the /raid-check Sync UI service: the DM embed builder and the Sync
 * click handler.
 *
 * @param {object} deps - injected dependencies
 * @param {Function} deps.EmbedBuilder - discord.js builder
 * @param {object} deps.MessageFlags - discord.js flags enum
 * @param {object} deps.UI - shared color/icon palette
 * @param {object} deps.User - Mongoose User model
 * @param {Function} deps.ensureFreshWeek - week-reset advancer
 * @param {Function} deps.weekResetStartMs - current weekly reset epoch
 * @param {Function} deps.autoManageEntryKey - composite account+char key
 * @param {Function} deps.gatherAutoManageLogsForUserDoc - bible HTTP gather
 * @param {Function} deps.commitAutoManageCollected - retry-safe reconcile + stamp + save
 * @param {Function} deps.stampAutoManageAttempt - touch lastAutoManageAttemptAt
 * @param {Function} deps.acquireAutoManageSyncSlot - per-user mutex; its result carries release()
 * @param {object} deps.raidCheckSyncLimiter - per-user concurrency cap
 * @param {object} deps.discordUserLimiter - Discord REST fan-out limiter
 * @param {Function} deps.buildAutoManageSyncReportEmbed - the Bible sync report card
 * @returns {{
 *   buildRaidCheckSyncDMEmbed: Function,
 *   handleRaidCheckSyncClick: Function,
 * }}
 */
const SYNC_STATUS_BUCKET = Object.freeze({
  "synced-with-delta": "synced",
  "synced-no-delta": "synced",
  "local-sync-active": "skipped",
  "missing-roster": "skipped",
  "missing-user": "skipped",
});

function resolveCommitSyncBucket(committed, hasOnlyPrivateLogErrors) {
  const status = committed?.status;
  if (status === "all-chars-failed") {
    return hasOnlyPrivateLogErrors(committed.report) ? "skipped" : "failed";
  }
  return status && Object.hasOwn(SYNC_STATUS_BUCKET, status)
    ? SYNC_STATUS_BUCKET[status]
    : "attemptedOnly";
}

function createSyncUi({
  EmbedBuilder,
  MessageFlags,
  UI,
  User,
  ensureFreshWeek,
  weekResetStartMs,
  autoManageEntryKey,
  gatherAutoManageLogsForUserDoc,
  commitAutoManageCollected,
  isPublicLogDisabledError,
  stampAutoManageAttempt,
  acquireAutoManageSyncSlot,
  raidCheckSyncLimiter,
  discordUserLimiter,
  buildAutoManageSyncReportEmbed,
}) {

  // Private logs are a user setting that no retry fixes, so a report whose
  // characters all failed on that alone counts as skipped, not failed.
  function hasOnlyPrivateLogErrors(report) {
    const entries = getAutoManageEntries(report);
    return entries.length > 0 &&
      entries.every((entry) => isPublicLogDisabledError(entry?.error));
  }

  /**
   * The DM a member gets when a Raid Manager's Sync wrote new gates for
   * them: the /raid-auto-manage sync report card, with its own title and
   * opening line. The owner's sync-timer line is left out; it says nothing
   * about a sync someone else ran.
   * @param {{appliedTotal: number, perChar: object[]}} report - the sync report
   * @param {object} userDoc - the member's user document as the sync saved it
   * @param {string} [lang="vi"] - the member's language
   * @returns {EmbedBuilder}
   */
  function buildRaidCheckSyncDMEmbed(report, userDoc, lang = "vi") {
    return buildAutoManageSyncReportEmbed(report, lang, {
      userDoc,
      titleText: t("raid-check.syncDm.title", lang),
      intro: t("raid-check.syncDm.intro", lang, { n: report.appliedTotal }),
    });
  }

  async function loadAllRaidSyncSnapshot() {
    // The query holds the opt-in rule; each user's fresh document is checked
    // again before its sync writes.
    const users = await User.find({
      autoManageEnabled: true,
      localSyncEnabled: { $ne: true },
      "accounts.0": { $exists: true },
    }).select("discordId accounts.accountName accounts.characters.name accounts.characters.charName").lean();
    const pendingChars = [];
    for (const user of users) {
      for (const account of user.accounts || []) {
        for (const character of account.characters || []) {
          const charName = getCharacterName(character);
          if (charName) pendingChars.push({
            discordId: user.discordId,
            accountName: account.accountName,
            charName,
          });
        }
      }
    }
    return { pendingChars };
  }

  /** Sync-check all: sync every opted-in roster across all raids. */
  async function handleRaidCheckSyncClick(interaction) {
    const started = Date.now();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    // Manager (clicker) views the ephemeral report - use their lang.
    const snapshotStarted = Date.now();
    const [managerLang, snapshot] = await Promise.all([
      getUserLanguage(interaction.user.id, { UserModel: User }),
      loadAllRaidSyncSnapshot(),
    ]);
    const snapshotMs = Date.now() - snapshotStarted;

    const pendingEntryKeysByDiscordId = new Map();
    for (const pendingChar of snapshot.pendingChars) {
      if (!pendingEntryKeysByDiscordId.has(pendingChar.discordId)) {
        pendingEntryKeysByDiscordId.set(pendingChar.discordId, new Set());
      }
      pendingEntryKeysByDiscordId
        .get(pendingChar.discordId)
        .add(autoManageEntryKey(pendingChar.accountName, pendingChar.charName));
    }
    const optedInDiscordIds = [...pendingEntryKeysByDiscordId.keys()];
    const scopedCharCount = [...pendingEntryKeysByDiscordId.values()].reduce(
      (sum, entryKeys) => sum + entryKeys.size,
      0
    );
    const pendingUserCount = new Set(snapshot.pendingChars.map((c) => c.discordId)).size;
    if (optedInDiscordIds.length === 0) {
      console.log(
        `[raid-check sync] raid=all pendingUsers=${pendingUserCount} optedIn=0 snapshotMs=${snapshotMs} totalMs=${Date.now() - started}`
      );
      await editNotice(interaction, EmbedBuilder, {
        kind: NoticeKind.EMPTY,
        title: t("raid-check.syncFlow.noOptedInTitle", managerLang),
        description: t("raid-check.syncFlow.noOptedInAllDescription", managerLang),
        tip: t("raid-check.syncFlow.noOptedInTip", managerLang),
      }, { content: null });
      return;
    }

    const weekResetStart = weekResetStartMs();
    let syncedCount = 0;
    let attemptedOnlyCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const bumpSyncCounter = {
      synced: () => { syncedCount += 1; },
      skipped: () => { skippedCount += 1; },
      failed: () => { failedCount += 1; },
      attemptedOnly: () => { attemptedOnlyCount += 1; },
    };
    const reportsWithNewGates = new Map();

    const syncStarted = Date.now();
    await Promise.all(
      optedInDiscordIds.map((discordId) =>
        raidCheckSyncLimiter.run(async () => {
          let guard = NO_SYNC_SLOT;
          let bibleHit = false;
          try {
            guard = await acquireAutoManageSyncSlot(discordId, { ignoreCooldown: true });
            if (!guard.acquired) {
              skippedCount += 1;
              return;
            }
            const seedDoc = await selectLeanWhenSupported(
              User.findOne({ discordId }),
              "-sideTasks -sharedTasks -lastLocalSyncToken -lastLocalSyncTokenExpAt"
            );
            if (!hasRosterAccounts(seedDoc)) {
              skippedCount += 1;
              return;
            }
            if (!seedDoc.autoManageEnabled || seedDoc.localSyncEnabled) {
              skippedCount += 1;
              return;
            }

            ensureFreshWeek(seedDoc);
            const collected = await gatherAutoManageLogsForUserDoc(seedDoc, weekResetStart, {
              includeEntryKeys: pendingEntryKeysByDiscordId.get(discordId),
            });
            bibleHit = true;

            const committed = await commitAutoManageCollected(
              discordId,
              weekResetStart,
              collected,
              { requireRoster: true }
            );
            bumpSyncCounter[resolveCommitSyncBucket(committed, hasOnlyPrivateLogErrors)]();

            if (getAppliedAutoManageEntries(committed?.report).length > 0) {
              reportsWithNewGates.set(discordId, { report: committed.report, userDoc: committed.snapshot });
            }
          } catch (err) {
            failedCount += 1;
            if (bibleHit) await stampAutoManageAttempt(discordId);
            console.warn(`[raid-check sync] user ${discordId} failed:`, err?.message || err);
          } finally {
            guard.release();
          }
        })
      )
    );
    const syncMs = Date.now() - syncStarted;

    const dmStarted = Date.now();
    const dmResults = await Promise.all(
      [...reportsWithNewGates.entries()].map(([discordId, { report, userDoc }]) =>
        discordUserLimiter.run(async () => {
          try {
            const user = await interaction.client.users.fetch(discordId);
            const dmChannel = await user.createDM();
            // DM is read by the target, render in their lang per the
            // viewer-language rule, reusing the committed snapshot when it carries language.
            const targetLang = await getUserLanguage(
              discordId,
              userDoc?.language ? { UserModel: User, userDoc } : { UserModel: User }
            );
            const embed = buildRaidCheckSyncDMEmbed(report, userDoc, targetLang);
            await dmChannel.send({ embeds: [embed] });
            return { ok: true };
          } catch {
            return { ok: false };
          }
        })
      )
    );
    const dmMs = Date.now() - dmStarted;
    const dmSent = dmResults.filter((result) => result.ok).length;
    const dmFailed = dmResults.length - dmSent;

    console.log(
      `[raid-check sync] raid=all pendingUsers=${pendingUserCount} optedIn=${optedInDiscordIds.length} scopedChars=${scopedCharCount} synced=${syncedCount} attemptedOnly=${attemptedOnlyCount} skipped=${skippedCount} failed=${failedCount} dmSent=${dmSent} dmFailed=${dmFailed} snapshotMs=${snapshotMs} syncMs=${syncMs} dmMs=${dmMs} totalMs=${Date.now() - started}`
    );

    // Counters render as inline fields, following the LoaLogs scan-result
    // shape: the three that answer "did this run work" always show, the
    // rest only when they have something to report. Discord packs 3 inline
    // fields per row, so pad to a multiple of 3 once past the first row -
    // a lone 4th field would stretch across its whole row.
    const counterFields = [
      {
        name: `🔍 ${t("raid-check.syncFlow.reportFields.checked", managerLang)}`,
        value: String(optedInDiscordIds.length),
        inline: true,
      },
      {
        name: `${UI.icons.done} ${t("raid-check.syncFlow.reportFields.synced", managerLang)}`,
        value: String(syncedCount),
        inline: true,
      },
      {
        name: `${UI.icons.warn} ${t("raid-check.syncFlow.reportFields.failed", managerLang)}`,
        value: String(failedCount),
        inline: true,
      },
    ];
    const optionalCounters = [
      [UI.icons.pending, "noNewData", attemptedOnlyCount],
      ["⏳", "skipped", skippedCount],
      ["🆕", "newGates", reportsWithNewGates.size],
    ];
    for (const [icon, key, count] of optionalCounters) {
      if (count === 0) continue;
      counterFields.push({
        name: `${icon} ${t(`raid-check.syncFlow.reportFields.${key}`, managerLang)}`,
        value: String(count),
        inline: true,
      });
    }
    if (dmSent > 0 || dmFailed > 0) {
      counterFields.push({
        name: `📩 ${t("raid-check.syncFlow.reportFields.dmSent", managerLang)}`,
        value: dmFailed > 0
          ? `${dmSent}${t("raid-check.syncFlow.reportDmFailedSuffix", managerLang, { n: dmFailed })}`
          : String(dmSent),
        inline: true,
      });
    }
    if (counterFields.length > 3) {
      while (counterFields.length % 3 !== 0) counterFields.push(INLINE_SPACER);
    }

    const outcome = syncReportOutcome({ syncedCount, failedCount, skippedCount });
    const lines = [
      t("raid-check.syncFlow.reportLineAllIntro", managerLang, {
        users: optedInDiscordIds.length,
        chars: scopedCharCount,
      }),
    ];
    if (failedCount > 0) {
      lines.push(t("raid-check.syncFlow.reportTailFailed", managerLang, { n: failedCount }));
    }
    if (skippedCount > 0) {
      lines.push(t("raid-check.syncFlow.reportTailSkipped", managerLang, { n: skippedCount }));
    }

    // The one rich card on the notice builder: its counters are exempt from
    // the three-field rule.
    const embed = buildNoticeEmbed(EmbedBuilder, {
      kind: outcome.kind,
      title: t(outcome.titleKey, managerLang),
      description: lines.join("\n"),
      fields: counterFields,
      tip: t(outcome.tipKey, managerLang),
    });
    await interaction.editReply({ content: null, embeds: [embed] });
  }

  return {
    buildRaidCheckSyncDMEmbed,
    handleRaidCheckSyncClick,
  };
}

module.exports = { createSyncUi };
