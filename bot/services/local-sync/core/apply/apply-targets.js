"use strict";

const {
  getRaidGateForBoss,
  getGatesForRaid,
  hasRaidMode,
} = require("../../../../domain/raid-catalog");
const { getCurrentResetStartMs } = require("../../../raid/schedulers/weekly-reset");
const { normalizeDifficulty } = require("../catalog");

function resolveTarget(delta) {
  const bossInfo = getRaidGateForBoss(delta.boss);
  if (!bossInfo) return null;
  const modeKey = normalizeDifficulty(delta.difficulty);
  if (!modeKey || !hasRaidMode(bossInfo.raidKey, modeKey)) return null;
  return {
    raidKey: bossInfo.raidKey,
    modeKey,
    gate: bossInfo.gate,
  };
}

function bucketize(deltas) {
  const buckets = new Map();
  for (const d of deltas) {
    if (!d.cleared) continue;
    const target = resolveTarget(d);
    if (!target) continue;
    const charName = String(d.charName || "").trim();
    if (!charName) continue;
    const allGates = getGatesForRaid(target.raidKey);
    const gateIndex = allGates.indexOf(target.gate);
    if (gateIndex < 0) continue;
    const bucketKey = `${charName.toLowerCase()}::${target.raidKey}::${target.modeKey}`;
    const existing = buckets.get(bucketKey);
    const lastClearMs = Number(d.lastClearMs) || 0;
    if (!existing || gateIndex > existing.gateIndex) {
      buckets.set(bucketKey, {
        charName,
        raidKey: target.raidKey,
        modeKey: target.modeKey,
        gateIndex,
        lastClearMs,
      });
    } else if (gateIndex === existing.gateIndex && lastClearMs > existing.lastClearMs) {
      existing.lastClearMs = lastClearMs;
    }
  }
  // Process clears oldest-first so a newer clear on another difficulty remains
  // the source of truth when a character splits gates across modes.
  return [...buckets.values()].sort(
    (a, b) => (a.lastClearMs - b.lastClearMs) || (a.gateIndex - b.gateIndex)
  );
}

function resolveCurrentWeekStartMs(value) {
  if (typeof value === "function") {
    const resolved = Number(value());
    return Number.isFinite(resolved) ? resolved : getCurrentResetStartMs();
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return getCurrentResetStartMs();
}

function isCurrentWeekDelta(delta, currentWeekStartMs) {
  return Number(delta?.lastClearMs) >= currentWeekStartMs;
}

function effectiveGatesForBucket(bucket) {
  return getGatesForRaid(bucket.raidKey).slice(0, bucket.gateIndex + 1);
}

module.exports = {
  bucketize,
  effectiveGatesForBucket,
  isCurrentWeekDelta,
  normalizeDifficulty,
  resolveCurrentWeekStartMs,
  resolveTarget,
};
