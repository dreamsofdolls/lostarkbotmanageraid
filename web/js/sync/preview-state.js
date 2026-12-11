/**
 * web/js/sync/preview-state.js
 * Local Sync preview rules: which encounter rows become the deltas the Sync
 * button sends, which party members receive a propagated clear, and which
 * clears would replace a difficulty already stored on the roster. Pure; the
 * page loads the catalog and roster snapshot and passes them in.
 */

import { capPartyDeltas } from "./encounter-query.js";

/**
 * List the actionable clears that would replace a stored difficulty.
 * @param {Array<object>} diff - buildDiff result
 * @param {Set<string>} actionableKeys - bucket keys the preview can apply
 * @param {Function} makeBucketKey - (charName, raidKey, modeKey) => key
 * @returns {Array<{ charName: string, raidKey: string, modeKey: string, replacedModeKey: string }>}
 */
export function collectModeConflicts(diff, actionableKeys, makeBucketKey) {
  const conflicts = [];
  for (const account of diff) {
    for (const character of account.characters || []) {
      for (const cell of character.cells || []) {
        if (!cell.replacedModeKey) continue;
        if (!actionableKeys.has(makeBucketKey(character.name, cell.raidKey, cell.modeKey))) continue;
        conflicts.push({
          charName: character.name,
          raidKey: cell.raidKey,
          modeKey: cell.modeKey,
          replacedModeKey: cell.replacedModeKey,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Build the preview payload the Sync button sends for one set of encounter rows.
 * @param {object} args
 * @param {Array<Array>} args.rows - encounter rows [boss, difficulty, cleared, charName, _, lastClearMs, players]
 * @param {Array<object>} args.rosterAccounts - accounts from the roster snapshot
 * @param {object} args.utils - preview-utils module with its catalog loaded
 * @param {"full"|"solo"} args.syncScope - Local Sync scope of this page
 * @returns {{ deltas: Array<object>, partyDeltas: Array<object>, clearCount: number, conflicts: Array<object> }}
 */
export function computePreviewState({ rows, rosterAccounts, utils, syncScope }) {
  const {
    bucketize,
    expandPartyEncounterRows,
    getRaidGateForBoss,
    buildDiff,
    normalizeDifficulty,
    makeBucketKey,
    buildActionableBucketKeySet,
    currentWeeklyResetStartMs,
  } = utils;
  const syncRows = rows.filter((r) => (
    Number(r[2]) === 1 && r[3] && getRaidGateForBoss(r[0])
  ));
  const buckets = bucketize(rows);
  const diff = buildDiff(rosterAccounts, buckets, {
    allowedModeKeys: syncScope === "solo" ? ["solo"] : null,
    currentWeekStartMs: currentWeeklyResetStartMs(),
  });
  // Full Local Sync keeps its intentional mode-switch behavior. The
  // Auto-sync companion never submits a Solo clear that would replace
  // positive progress already stored under another difficulty.
  const includeModeConflict = syncScope !== "solo";
  const actionableKeys = buildActionableBucketKeySet(diff, { includeModeConflict });
  const actionableSourceRows = syncRows.filter((r) => {
    const gateInfo = getRaidGateForBoss(r[0]);
    const modeKey = normalizeDifficulty(r[1]);
    if (!modeKey) return false;
    return actionableKeys.has(makeBucketKey(r[3], gateInfo.raidKey, modeKey));
  });
  const deltas = actionableSourceRows
    .map((r) => ({
      boss: r[0],
      difficulty: r[1],
      cleared: 1,
      charName: r[3],
      lastClearMs: Number(r[5]) || 0,
    }));
  const syncableBuckets = buckets.filter((b) => actionableKeys.has(makeBucketKey(b.charName, b.raidKey, b.modeKey)));
  // Expand only source encounters that this exact preview can apply. Besides
  // reducing the handoff payload, this keeps every propagated participant
  // structurally tied to a source delta stored in the same preview job.
  const partyBuckets = syncScope === "full"
    ? bucketize(expandPartyEncounterRows(actionableSourceRows))
    : [];
  const partyDeltas = capPartyDeltas(partyBuckets
    .filter((bucket) => (
      String(bucket.charName || "").trim().toLowerCase()
      !== String(bucket.sourceCharName || "").trim().toLowerCase()
    ))
    .map((bucket) => ({
      boss: bucket.boss,
      difficulty: bucket.difficulty,
      cleared: 1,
      charName: bucket.charName,
      sourceCharName: bucket.sourceCharName,
      lastClearMs: bucket.lastClearMs,
    })));
  return {
    deltas,
    partyDeltas,
    clearCount: syncableBuckets.length,
    conflicts: includeModeConflict ? collectModeConflicts(diff, actionableKeys, makeBucketKey) : [],
  };
}
