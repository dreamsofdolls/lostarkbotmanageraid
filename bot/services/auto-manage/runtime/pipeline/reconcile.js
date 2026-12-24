"use strict";

const { normalizeDifficultyToModeKey } = require("../../bible/log-utils");
const {
  hasAssignedRaidModeChange,
  preserveBaselineModeOnClear,
  resetAssignedRaidGates,
} = require("../../../../utils/raid/common/character/assigned-raids");
const { getStatusRaidModeKey } = require("../../../../utils/raid/common/character");
const {
  preserveManualRaidModePreference,
} = require("../../../../domain/raid-catalog");

function createAutoManageReconciler({
  ensureAssignedRaids,
  getRaidGateForBoss,
  RAID_REQUIREMENT_MAP,
  toModeLabel,
  normalizeName,
  normalizeAssignedRaid,
  getGatesForRaid,
}) {
  function reconcileCharacterFromLogs(character, logs, weekResetStart) {
    const applied = [];
    if (!Array.isArray(logs) || logs.length === 0) return applied;

    const assignedRaids = ensureAssignedRaids(character);

    // Bible returns newest-first. Process oldest-first so the latest clear
    // remains the source of truth if the same raid appears in different modes.
    const sortedLogs = [...logs].sort(
      (a, b) => (Number(a?.timestamp) || 0) - (Number(b?.timestamp) || 0)
    );

    for (const log of sortedLogs) {
      const ts = Number(log?.timestamp);
      if (!(ts >= weekResetStart)) continue;

      const mapping = getRaidGateForBoss(log.boss);
      if (!mapping) continue;

      const incomingModeKey = normalizeDifficultyToModeKey(log.difficulty);
      if (!incomingModeKey) continue;
      const modeKey = preserveManualRaidModePreference(
        assignedRaids[mapping.raidKey]?.modeKey,
        incomingModeKey,
        mapping.raidKey
      );

      const raidMeta = RAID_REQUIREMENT_MAP[`${mapping.raidKey}_${modeKey}`];
      if (!raidMeta) continue;

      const difficultyLabel = toModeLabel(modeKey);
      const storedRaid = assignedRaids[mapping.raidKey] || {};
      const previousModeKey = getStatusRaidModeKey(storedRaid, mapping.raidKey);
      const existingRaid = normalizeAssignedRaid(
        storedRaid,
        difficultyLabel,
        mapping.raidKey
      );
      const officialGates = getGatesForRaid(mapping.raidKey);
      const raidAlreadyComplete = officialGates.length > 0 && officialGates.every((gate) => (
        Number(existingRaid?.[gate]?.completedDate) > 0
      ));
      if (raidAlreadyComplete) {
        assignedRaids[mapping.raidKey] = existingRaid;
        continue;
      }

      const modeChange = hasAssignedRaidModeChange(
        existingRaid, modeKey, difficultyLabel, officialGates, normalizeName
      );
      preserveBaselineModeOnClear(existingRaid, mapping.raidKey, {
        previousModeKey,
        nextModeKey: modeKey,
        itemLevel: character.itemLevel,
      });
      if (modeChange) {
        resetAssignedRaidGates(existingRaid, officialGates, difficultyLabel);
      }
      existingRaid.modeKey = modeKey;

      // Lost Ark gates are sequential. A later-gate clear is proof that prior
      // gates in the same raid/mode were cleared too. Fill missing prior gates
      // without overwriting a timestamp captured from its own log.
      const gateIndex = officialGates.indexOf(mapping.gate);
      if (gateIndex < 0) continue;
      const effectiveGates = officialGates.slice(0, gateIndex + 1);
      for (const gate of effectiveGates) {
        const isLoggedGate = gate === mapping.gate;
        const priorTs = Number(existingRaid[gate]?.completedDate) || 0;
        const shouldStamp = isLoggedGate ? ts > priorTs : priorTs <= 0;
        if (!shouldStamp) continue;

        existingRaid[gate] = {
          difficulty: difficultyLabel,
          completedDate: ts,
        };
        existingRaid.modeKey = modeKey;
        applied.push({
          raidKey: mapping.raidKey,
          raidLabel: raidMeta.label,
          gate,
          modeKey,
          difficulty: difficultyLabel,
          timestamp: ts,
          boss: log.boss,
          inferred: !isLoggedGate,
        });
      }

      assignedRaids[mapping.raidKey] = existingRaid;
    }

    character.assignedRaids = assignedRaids;
    return applied;
  }

  return {
    reconcileCharacterFromLogs,
  };
}

module.exports = {
  createAutoManageReconciler,
};
