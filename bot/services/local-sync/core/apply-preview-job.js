"use strict";

const User = require("../../../models/user");
const LocalSyncPreview = require("../../../models/localSyncPreview");
const {
  areEquivalentRaidModes,
  getRaidRequirementMap,
} = require("../../../domain/raid-catalog");
const {
  COMPANION_SCOPE,
  companionScopeDisabledReason,
  isCompanionScopeEnabledForUser,
  isScopeDisabledReason,
} = require("./scope");
const { applyLocalSyncDeltas } = require("./apply/apply");
const {
  resolveCurrentWeekStartMs,
  resolveTarget,
} = require("./apply/apply-targets");
const { propagatePartyDeltas } = require("./party-propagation");
const { publishLocalSyncApplied } = require("./apply-events");
const { recordLocalSyncSuccess } = require("./state");
const { POST_SYNC_TTL_SEC } = require("./tokens");
const { NO_SYNC_SLOT } = require("../../auto-manage/runtime/support/slot");
const {
  fingerprintToken,
  resolveJobState,
  claimPreviewJob,
  authorizePreviewParty,
  releasePreviewJob,
  finishPreviewJob,
  failPreviewJob,
  getPreviewJobForUser,
} = require("./preview-jobs");

function previewDeps(PreviewModel) {
  return PreviewModel ? { PreviewModel } : {};
}

function publishRefreshEvent(publish, event, label) {
  try {
    publish(event);
  } catch (err) {
    console.warn(`[local-sync/apply] ${label} refresh event failed:`, err?.message || err);
  }
}

// Party writes land on other owners' rosters, and their open /raid-status
// cards subscribe to those owners, so each owner gets one refresh event. It
// carries no job id because the job belongs to the source owner, whose own
// event comes from announceOwnerApplied.
function announcePartyWrites(discordId, partyPropagation, publish = publishLocalSyncApplied) {
  const ownerIds = new Set();
  for (const entry of partyPropagation?.applied || []) {
    const targetId = String(entry?.targetDiscordId || "");
    if (targetId && targetId !== discordId) ownerIds.add(targetId);
  }
  for (const ownerId of ownerIds) {
    publishRefreshEvent(publish, { discordId: ownerId, jobId: "" }, "party");
  }
}

// The job owner's open /raid-status cards, and the viewers of the owner's
// shared roster, refresh once the job is applied. Only this event carries the
// job id. A failure to publish must not turn an applied job into a failed one.
function announceOwnerApplied(discordId, jobId, publish = publishLocalSyncApplied) {
  publishRefreshEvent(publish, { discordId, jobId }, "owner");
}

const APPLY_USER_SELECT_FIELDS =
  "autoManageEnabled localSyncEnabled lastLocalSyncToken lastLocalSyncTokenExpAt " +
  "accounts.accountName accounts.characters.name accounts.characters.class " +
  "accounts.characters.itemLevel accounts.characters.isGoldEarner accounts.characters.assignedRaids";

async function loadApplyUser(discordId, UserModel) {
  return UserModel.findOne({ discordId })
    .select(APPLY_USER_SELECT_FIELDS)
    .lean();
}

function findDisabledWrite(summary) {
  return (summary?.rejected || []).find((item) => isScopeDisabledReason(item?.reason));
}

function hasWriteError(summary) {
  return (summary?.rejected || []).some((item) => item?.reason === "write_error");
}

async function shrinkSourceTokenAfterWrite({ UserModel, userDoc, job, discordId }) {
  const currentToken = userDoc?.lastLocalSyncToken;
  if (!currentToken || !job?.tokenFingerprint) return null;
  if (fingerprintToken(currentToken) !== job.tokenFingerprint) return null;
  const newExpSec = Math.floor(Date.now() / 1000) + POST_SYNC_TTL_SEC;
  const result = await UserModel.updateOne(
    { discordId, lastLocalSyncToken: currentToken },
    { $set: { lastLocalSyncTokenExpAt: newExpSec } }
  );
  const matched = Number(result?.matchedCount ?? result?.n ?? result?.modifiedCount ?? 0);
  return matched > 0 ? newExpSec : null;
}

async function claimApplyContext(jobId, discordId, modelDeps) {
  const claimedDoc = await claimPreviewJob(jobId, discordId, modelDeps);
  if (claimedDoc) {
    const job = typeof claimedDoc.toObject === "function"
      ? claimedDoc.toObject()
      : claimedDoc;
    return {
      job,
      leaseDeps: { ...modelDeps, leaseStartedAt: job.applyingAt },
      outcome: null,
    };
  }
  const existing = await getPreviewJobForUser(jobId, discordId, modelDeps);
  return {
    job: null,
    leaseDeps: null,
    outcome: {
      ok: false,
      state: resolveJobState(existing),
      job: existing || null,
    },
  };
}

async function rejectDisabledCompanionScope({
  jobId,
  discordId,
  job,
  userDoc,
  leaseDeps,
}) {
  if (isCompanionScopeEnabledForUser(userDoc, job.scope)) return null;
  const reason = companionScopeDisabledReason(job.scope);
  const failed = await failPreviewJob(jobId, discordId, reason, null, leaseDeps);
  return { ok: false, state: "failed", job: failed || job };
}

// The sync slot this apply holds; a caller with no slot manager applies without one.
async function acquireApplySlot({ jobId, discordId, job, leaseDeps, deps }) {
  if (typeof deps.acquireAutoManageSyncSlot !== "function") {
    return { guard: NO_SYNC_SLOT, outcome: null };
  }
  const guard = await deps.acquireAutoManageSyncSlot(discordId, { ignoreCooldown: true });
  if (guard.acquired) return { guard, outcome: null };
  const released = await releasePreviewJob(jobId, discordId, "sync_busy", leaseDeps);
  return {
    guard,
    outcome: { ok: false, state: "busy", job: released || job },
  };
}

function buildApplyDeltaOptions(job, userDoc, deps, currentWeekStartMs) {
  return {
    applyRaidSetForDiscordId: deps.applyRaidSetForDiscordId,
    applyRaidSetBatchForDiscordId: deps.applyRaidSetBatchForDiscordId || null,
    getRaidRequirementMap: deps.getRaidRequirementMap || getRaidRequirementMap,
    userDoc,
    currentWeekStartMs,
    requireLocalSyncEnabled: job.scope === COMPANION_SCOPE.full,
    requiredCompanionScope: job.scope,
  };
}

function mergePartyPropagation(summary, propagation) {
  if ((propagation.applied?.length || 0) === 0
      && (propagation.rejected?.length || 0) === 0) {
    return summary;
  }
  return {
    ...summary,
    applied: [...(summary.applied || []), ...(propagation.applied || [])],
    rejected: [...(summary.rejected || []), ...(propagation.rejected || [])],
    partyPropagation: {
      applied: propagation.applied?.length || 0,
    },
  };
}

function appliedGateKey(charName, raidKey, modeKey) {
  return [
    String(charName || "").trim().toLowerCase(),
    raidKey,
    modeKey,
  ].join("::");
}

// A write error sends a preview back to pending after part of it was written,
// and the retry skips those gates as already complete. Carrying the earlier
// writes forward keeps party propagation, the token shrink and the stored
// result covering the whole preview.
function mergeEarlierAttempt(earlierResult, summary) {
  const earlierApplied = earlierResult?.applied || [];
  if (earlierApplied.length === 0) return summary;
  const earlierKeys = new Set(earlierApplied.map((entry) => (
    appliedGateKey(entry.charName, entry.raidKey, entry.modeKey)
  )));
  const writtenEarlier = (entry) => earlierKeys.has(
    appliedGateKey(entry.charName, entry.raidKey, entry.modeKey)
  );
  return {
    ...summary,
    applied: [...earlierApplied, ...summary.applied.filter((entry) => !writtenEarlier(entry))],
    skipped: summary.skipped.filter((entry) => !writtenEarlier(entry)),
  };
}

function eligiblePartyDeltas(job, sourceSummary) {
  const appliedGates = new Map();
  for (const entry of sourceSummary?.applied || []) {
    const key = appliedGateKey(entry?.charName, entry?.raidKey, entry?.modeKey);
    if (!appliedGates.has(key)) appliedGates.set(key, new Set());
    for (const gate of entry?.gates || []) appliedGates.get(key).add(gate);
  }
  return (job.partyDeltas || []).filter((delta) => {
    const target = resolveTarget(delta);
    if (!target || !delta?.sourceCharName) return false;
    const candidateModes = [...new Set([target.modeKey, "normal", "solo"])]
      .filter((modeKey) => areEquivalentRaidModes(modeKey, target.modeKey));
    return candidateModes.some((modeKey) => appliedGates.get(appliedGateKey(
      delta.sourceCharName,
      target.raidKey,
      modeKey
    ))?.has(target.gate) === true);
  });
}

async function applyPartyPropagation(job, sourceSummary, deps, currentWeekStartMs) {
  if (job.scope !== COMPANION_SCOPE.full || !Array.isArray(job.partyDeltas)
      || job.partyDeltas.length === 0) {
    return { applied: [], ignored: [], rejected: [] };
  }
  const deltas = job.partyAuthorized === true
    ? job.partyDeltas
    : eligiblePartyDeltas(job, sourceSummary);
  if (deltas.length === 0) return { applied: [], ignored: [], rejected: [] };
  if (job.partyAuthorized !== true) {
    const authorized = await authorizePreviewParty(
      deps.jobId,
      deps.discordId,
      deltas,
      deps.leaseDeps
    );
    if (!authorized) throw new Error("[local-sync/party] preview lease lost before propagation");
    // Keep the claimed in-memory snapshot aligned with the durable retry
    // authorization. If a target write fails, the next claim can safely retry
    // these same deltas even though the source character is already complete.
    job.partyAuthorized = true;
    job.partyDeltas = deltas;
  }
  return propagatePartyDeltas(deltas, {
    UserModel: deps.UserModel || User,
    applyRaidSetForDiscordId: deps.applyRaidSetForDiscordId,
    applyRaidSetBatchForDiscordId: deps.applyRaidSetBatchForDiscordId || null,
    getRaidRequirementMap: deps.getRaidRequirementMap || getRaidRequirementMap,
    currentWeekStartMs,
  });
}

async function resolveRejectedSummary({
  jobId,
  discordId,
  job,
  summary,
  leaseDeps,
  writeErrorReason = "write_error",
}) {
  const disabledWrite = findDisabledWrite(summary);
  if (disabledWrite) {
    const failed = await failPreviewJob(
      jobId,
      discordId,
      disabledWrite.reason,
      summary,
      leaseDeps
    );
    return { ok: false, state: "failed", job: failed || job, result: summary };
  }
  if (!hasWriteError(summary)) return null;

  // The stored projection stays: pending cards re-project from the roster,
  // and the applied card reads it to report the whole preview, including the
  // gates this attempt already wrote.
  const released = await releasePreviewJob(
    jobId,
    discordId,
    writeErrorReason,
    leaseDeps,
    { result: summary }
  );
  return {
    ok: false,
    state: "pending",
    retryable: true,
    job: released || job,
    result: summary,
  };
}

async function recordPreviewSuccessBestEffort(discordId, UserModel, scope) {
  try {
    await recordLocalSyncSuccess(discordId, { UserModel, scope });
  } catch (err) {
    console.warn("[local-sync/preview-job] timestamp stamp failed:", err?.message || err);
  }
}

async function shrinkPreviewTokenBestEffort({ UserModel, userDoc, job, discordId, summary }) {
  if (!Array.isArray(summary.applied) || summary.applied.length === 0) return null;
  try {
    return await shrinkSourceTokenAfterWrite({ UserModel, userDoc, job, discordId });
  } catch (err) {
    console.warn("[local-sync/preview-job] token shrink failed:", err?.message || err);
    return null;
  }
}

async function finishAppliedPreview({
  jobId,
  discordId,
  summary,
  newExpSec,
  leaseDeps,
  modelDeps,
}) {
  const result = { ...summary, newExpSec };
  const finished = await finishPreviewJob(jobId, discordId, result, leaseDeps);
  if (finished) {
    return { ok: true, state: "applied", job: finished, result };
  }
  const existing = await getPreviewJobForUser(jobId, discordId, modelDeps);
  const state = resolveJobState(existing);
  return {
    ok: state === "applied",
    state,
    job: existing || null,
    result,
  };
}

async function recoverFailedPreviewApply({ jobId, discordId, job, leaseDeps, error, summary }) {
  console.warn("[local-sync/preview-job] apply failed:", error?.message || error);
  // Gates written before the throw stay on the job. The retry finds them
  // already complete, and only the stored result marks them as this preview's
  // writes for party propagation and the token shrink.
  const released = await releasePreviewJob(
    jobId,
    discordId,
    "apply_failed",
    leaseDeps,
    summary ? { result: summary } : {}
  ).catch(() => null);
  return {
    ok: false,
    state: released ? "pending" : "applying",
    retryable: Boolean(released),
    job: released || job,
    ...(summary ? { result: summary } : {}),
  };
}

// A failed release is logged and never replaces the apply outcome.
function releaseApplySlotBestEffort(guard) {
  try {
    guard.release();
  } catch (err) {
    console.warn("[local-sync/preview-job] sync slot release failed:", err?.message || err);
  }
}

/**
 * Claim and apply one stored preview job for its owner. The owner's refresh
 * event, which carries the job id, goes out once the job is applied and for no
 * other outcome; party owners' events go out as soon as their writes are saved.
 * @param {string} jobId
 * @param {string} discordId - job owner
 * @param {object} [deps] - models and raid writers; `shrinkSourceToken: false`
 *   keeps the Local Reader token at its full lifetime after a write;
 *   `publishLocalSyncApplied` replaces the refresh event publisher
 * @returns {Promise<{ok: boolean, state: string, job: object|null, result?: object, retryable?: boolean}>}
 */
async function applyPreviewJob(jobId, discordId, deps = {}) {
  const UserModel = deps.UserModel || User;
  const PreviewModel = deps.PreviewModel || LocalSyncPreview;
  const modelDeps = previewDeps(PreviewModel);
  const claim = await claimApplyContext(jobId, discordId, modelDeps);
  if (claim.outcome) return claim.outcome;
  const { job, leaseDeps } = claim;
  let slotGuard = NO_SYNC_SLOT;
  let summary = null;

  try {
    const userDoc = deps.preloadedUserDoc || await loadApplyUser(discordId, UserModel);
    const disabledOutcome = await rejectDisabledCompanionScope({
      jobId,
      discordId,
      job,
      userDoc,
      leaseDeps,
    });
    if (disabledOutcome) return disabledOutcome;

    const slot = await acquireApplySlot({ jobId, discordId, job, leaseDeps, deps });
    slotGuard = slot.guard;
    if (slot.outcome) return slot.outcome;

    const currentWeekStartMs = resolveCurrentWeekStartMs(deps.currentWeekStartMs);
    summary = mergeEarlierAttempt(job.result, await applyLocalSyncDeltas(
      discordId,
      job.deltas || [],
      buildApplyDeltaOptions(job, userDoc, deps, currentWeekStartMs)
    ));
    let rejectedOutcome = await resolveRejectedSummary({
      jobId,
      discordId,
      job,
      summary,
      leaseDeps,
    });
    if (rejectedOutcome) return rejectedOutcome;

    const partyPropagation = await applyPartyPropagation(job, summary, {
      ...deps,
      UserModel,
      jobId,
      discordId,
      leaseDeps,
    }, currentWeekStartMs);
    // Before the failure checks below: these writes are already saved.
    announcePartyWrites(discordId, partyPropagation, deps.publishLocalSyncApplied);
    summary = mergePartyPropagation(summary, partyPropagation);
    rejectedOutcome = await resolveRejectedSummary({
      jobId,
      discordId,
      job,
      summary,
      leaseDeps,
      writeErrorReason: "party_write_error",
    });
    if (rejectedOutcome) return rejectedOutcome;

    // The Local Reader applies from the same page that holds the token, so a
    // web apply keeps the link alive for the next clear of the session.
    const [, newExpSec] = await Promise.all([
      recordPreviewSuccessBestEffort(discordId, UserModel, job.scope),
      deps.shrinkSourceToken === false
        ? Promise.resolve(null)
        : shrinkPreviewTokenBestEffort({
          UserModel,
          userDoc,
          job,
          discordId,
          summary,
        }),
    ]);
    // Awaited so a failure here reaches the catch below like every other step.
    const outcome = await finishAppliedPreview({
      jobId,
      discordId,
      summary,
      newExpSec,
      leaseDeps,
      modelDeps,
    });
    if (outcome.state === "applied") {
      announceOwnerApplied(discordId, jobId, deps.publishLocalSyncApplied);
    }
    return outcome;
  } catch (error) {
    return recoverFailedPreviewApply({ jobId, discordId, job, leaseDeps, error, summary });
  } finally {
    releaseApplySlotBestEffort(slotGuard);
  }
}

module.exports = {
  APPLY_USER_SELECT_FIELDS,
  applyPreviewJob,
};
