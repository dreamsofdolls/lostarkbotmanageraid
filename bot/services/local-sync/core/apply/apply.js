/**
 * services/local-sync/core/apply/apply.js
 * Apply path for local-sync deltas. The heavy lifting is split into
 * target mapping, roster preflight, result classification, and write
 * dispatch helpers; this file keeps the public orchestration contract.
 */

"use strict";

const { getGatesForRaid } = require("../../../../domain/raid-catalog");
const {
  bucketize,
  effectiveGatesForBucket,
  isCurrentWeekDelta,
  normalizeDifficulty,
  resolveCurrentWeekStartMs,
  resolveTarget,
} = require("./apply-targets");
const {
  buildRosterCharacterIndex,
  classifyBucketAgainstRoster,
  resolveBucketModePreference,
} = require("./apply-roster");
const {
  appendPreflightDecision,
} = require("./apply-results");
const {
  applyBatchWrites,
  applySingleWrite,
  buildWriteRaidMeta,
} = require("./apply-writes");
const {
  SCOPE_NOT_ALLOWED_REASON,
  isModeAllowedForCompanionScope,
  resolveRequiredCompanionScope,
} = require("../scope");

const APPLY_DEP_CHECKS = Object.freeze([
  {
    invalid: (_discordId, _deltas, deps) => typeof deps.applyRaidSetForDiscordId !== "function",
    message: "[local-sync/apply] applyRaidSetForDiscordId required in deps",
  },
  {
    invalid: (_discordId, _deltas, deps) => typeof deps.getRaidRequirementMap !== "function",
    message: "[local-sync/apply] getRaidRequirementMap required in deps",
  },
  {
    invalid: (discordId) => !discordId,
    message: "[local-sync/apply] discordId required",
  },
  {
    invalid: (_discordId, deltas) => !Array.isArray(deltas),
    message: "[local-sync/apply] deltas must be an array",
  },
]);

function validateApplyDeps(discordId, deltas, deps) {
  const failure = APPLY_DEP_CHECKS.find((check) => check.invalid(discordId, deltas, deps));
  if (failure) throw new Error(failure.message);
}

function createSummaryLists() {
  return {
    applied: [],
    skipped: [],
    unmapped: [],
    rejected: [],
  };
}

function appendOutsideCurrentWeek(rejected, delta) {
  rejected.push({
    boss: delta.boss || "(unknown)",
    difficulty: delta.difficulty || "(unknown)",
    charName: delta.charName || "(unknown)",
    reason: "outside_current_week",
    lastClearMs: Number(delta.lastClearMs) || 0,
  });
}

function appendUnmappedDelta(unmapped, delta) {
  unmapped.push({
    boss: delta.boss || "(unknown)",
    difficulty: delta.difficulty || "(unknown)",
    charName: delta.charName || "(unknown)",
  });
}

function appendScopeViolation(rejected, delta) {
  rejected.push({
    boss: delta.boss || "(unknown)",
    difficulty: delta.difficulty || "(unknown)",
    charName: delta.charName || "(unknown)",
    reason: SCOPE_NOT_ALLOWED_REASON,
  });
}

function collectCurrentWeekDeltas(
  deltas,
  currentWeekStartMs,
  requiredCompanionScope,
  { unmapped, rejected }
) {
  const currentWeekDeltas = [];
  for (const delta of deltas) {
    if (!delta.cleared) continue;
    // Scope checks intentionally inspect the raw LOA Logs difficulty
    // before stored-mode preference can remap Normal to Solo.
    if (requiredCompanionScope && !isModeAllowedForCompanionScope(
      requiredCompanionScope,
      normalizeDifficulty(delta.difficulty)
    )) {
      appendScopeViolation(rejected, delta);
      continue;
    }
    if (!isCurrentWeekDelta(delta, currentWeekStartMs)) {
      appendOutsideCurrentWeek(rejected, delta);
      continue;
    }

    currentWeekDeltas.push(delta);
    if (!resolveTarget(delta)) appendUnmappedDelta(unmapped, delta);
  }
  return currentWeekDeltas;
}

function appendMissingRequirementMeta(unmapped, bucket) {
  unmapped.push({
    boss: `${bucket.raidKey}/${bucket.modeKey}`,
    difficulty: bucket.modeKey,
    charName: bucket.charName,
  });
}

function buildPendingWrite(bucket, raidMeta, effectiveGates) {
  return {
    bucket,
    effectiveGates,
    raidMeta: buildWriteRaidMeta(raidMeta, bucket),
  };
}

function shouldSkipForRosterPreflight(
  userDoc,
  bucket,
  raidMeta,
  effectiveGates,
  lists,
  {
    currentWeekStartMs,
    requireRaidUntouched,
    requiredCompanionScope,
    rosterIndex,
  }
) {
  if (!userDoc) return false;
  const preflight = classifyBucketAgainstRoster(
    userDoc,
    bucket,
    raidMeta,
    effectiveGates,
    {
      currentWeekStartMs,
      requireRaidUntouched,
      requiredCompanionScope,
      rosterIndex,
    }
  );
  return appendPreflightDecision(preflight, bucket, effectiveGates, lists);
}

/**
 * Main entry. `deltas` shape (from web companion):
 *   [{ boss, difficulty, cleared, charName, lastClearMs }]
 *
 * Returns:
 *   { applied: [...], skipped: [...], unmapped: [...], rejected: [...] }
 */
async function applyLocalSyncDeltas(discordId, deltas, deps = {}) {
  validateApplyDeps(discordId, deltas, deps);
  const {
    applyRaidSetForDiscordId,
    applyRaidSetBatchForDiscordId = null,
    getRaidRequirementMap,
    userDoc = null,
    currentWeekStartMs: injectedCurrentWeekStartMs,
    requireLocalSyncEnabled = false,
    requireRaidUntouched = false,
    preserveStoredModePreference = true,
    requiredCompanionScope: injectedCompanionScope = null,
  } = deps;

  const lists = createSummaryLists();
  const currentWeekStartMs = resolveCurrentWeekStartMs(injectedCurrentWeekStartMs);
  const requiredCompanionScope = resolveRequiredCompanionScope({
    requiredCompanionScope: injectedCompanionScope,
    requireLocalSyncEnabled,
  });
  if (injectedCompanionScope && !requiredCompanionScope) {
    throw new Error("[local-sync/apply] invalid companion scope");
  }
  const currentWeekDeltas = collectCurrentWeekDeltas(
    deltas,
    currentWeekStartMs,
    requiredCompanionScope,
    lists
  );
  const buckets = bucketize(currentWeekDeltas);
  const reqMap = getRaidRequirementMap();
  const pendingWrites = [];
  const completedRaidsInBatch = new Set();
  const useBatchApply = typeof applyRaidSetBatchForDiscordId === "function";
  const rosterIndex = userDoc ? buildRosterCharacterIndex(userDoc) : null;

  for (const incomingBucket of buckets) {
    const bucket = preserveStoredModePreference
      ? resolveBucketModePreference(userDoc, incomingBucket, { rosterIndex })
      : incomingBucket;
    const raidMeta = reqMap[`${bucket.raidKey}_${bucket.modeKey}`];
    if (!raidMeta) {
      appendMissingRequirementMeta(lists.unmapped, bucket);
      continue;
    }

    const effectiveGates = effectiveGatesForBucket(bucket);
    const raidBatchKey = `${bucket.charName.toLowerCase()}::${bucket.raidKey}`;
    if (completedRaidsInBatch.has(raidBatchKey)) {
      lists.skipped.push({
        charName: bucket.charName,
        raidKey: bucket.raidKey,
        modeKey: bucket.modeKey,
        gates: effectiveGates,
        reason: "already_complete",
      });
      continue;
    }

    if (shouldSkipForRosterPreflight(
      userDoc,
      bucket,
      raidMeta,
      effectiveGates,
      lists,
      {
        currentWeekStartMs,
        requireRaidUntouched,
        requiredCompanionScope,
        rosterIndex,
      }
    )) {
      continue;
    }

    const allGates = getGatesForRaid(bucket.raidKey);
    const completesRaid = allGates.length > 0 && effectiveGates.length >= allGates.length;
    const pending = buildPendingWrite(bucket, raidMeta, effectiveGates);
    if (useBatchApply) {
      pendingWrites.push(pending);
      if (completesRaid) completedRaidsInBatch.add(raidBatchKey);
      continue;
    }

    const result = await applySingleWrite({
      discordId,
      applyRaidSetForDiscordId,
      requireLocalSyncEnabled,
      requireRaidUntouched,
      requiredCompanionScope,
      currentWeekStartMs,
      ...pending,
      lists,
    });
    if (completesRaid && result?.updated) {
      completedRaidsInBatch.add(raidBatchKey);
    }
  }

  await applyBatchWrites({
    discordId,
    applyRaidSetBatchForDiscordId,
    requireLocalSyncEnabled,
    requireRaidUntouched,
    requiredCompanionScope,
    currentWeekStartMs,
    pendingWrites,
    lists,
  });

  return lists;
}

module.exports = {
  applyLocalSyncDeltas,
  resolveTarget,
  bucketize,
  effectiveGatesForBucket,
  normalizeDifficulty,
};
