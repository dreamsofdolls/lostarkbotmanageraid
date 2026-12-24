"use strict";

const {
  hasAssignedRaidModeChange,
  preserveBaselineModeOnClear,
  resetAssignedRaidGates,
  restorePendingModeIfCleared,
} = require("../../../utils/raid/common/character/assigned-raids");
const {
  COMPANION_SCOPE,
  companionScopeDisabledReason,
  isCompanionScopeEnabledForUser,
  isModeAllowedForCompanionScope,
  resolveRequiredCompanionScope,
} = require("../../../services/local-sync/core/scope");
const { getStatusRaidModeKey } = require("../../../utils/raid/common/character");
const { findAccountByName, hasRosterAccounts } = require("../../../utils/user-doc");
const { isCurrentWeekCompletion } = require("../../../utils/raid/schedule/reset-windows");

function createRaidSetApplyService({
  canEditAccount,
  normalizeName,
  getCharacterName,
  getCharacterClass,
  createCharacterId,
  ensureAssignedRaids,
  normalizeAssignedRaid,
  getGateKeys,
  getGatesForRaid,
  toModeLabel,
  findCharacterInUser,
  RAID_REQUIREMENT_MAP = {},
  isManagerId,
}) {
  function makeRaidSetResult(raidMeta) {
    return {
      noRoster: false,
      outsideCurrentWeek: false,
      authLost: false,
      syncDisabled: false,
      syncDisabledReason: null,
      scopeNotAllowed: false,
      progressConflict: false,
      progressProtected: false,
      matched: false,
      updated: false,
      alreadyComplete: false,
      alreadyReset: false,
      ineligibleItemLevel: 0,
      modeResetCount: 0,
      selectedDifficulty: toModeLabel(raidMeta?.modeKey),
      displayName: "",
      displayClass: "",
    };
  }

  async function rejectUnauthorizedHelperWrite(result, userDoc, {
    discordId,
    executorId,
    rosterName,
  }) {
    if (!executorId || executorId === discordId) return false;

    const account = findAccountByName(userDoc, rosterName, normalizeName);
    if (!account) {
      result.authLost = true;
      return true;
    }

    // The registration counts only while its Manager is still in the allowlist.
    const isHelperManager = account.registeredBy === executorId && isManagerId(executorId);
    const isShareEdit = !isHelperManager
      && (await canEditAccount(executorId, discordId));
    if (!isHelperManager && !isShareEdit) {
      result.authLost = true;
      return true;
    }
    return false;
  }

  function detectModeChange(
    raidData,
    raidMeta,
    selectedDifficulty,
    currentWeekStartMs = 0
  ) {
    const officialGateList = getGatesForRaid(raidMeta.raidKey);
    const changed = hasAssignedRaidModeChange(
      raidData, raidMeta.modeKey, selectedDifficulty, officialGateList, normalizeName
    );

    const progressFloorMs = Math.max(0, Number(currentWeekStartMs) || 0);
    const hadProgress = changed && officialGateList.some((gate) => (
      isCurrentWeekCompletion(raidData[gate]?.completedDate, progressFloorMs)
    ));

    return { changed, hadProgress, officialGateList };
  }

  function everyTargetAlreadyDone(
    raidData,
    gateKeys,
    selectedDifficulty,
    currentWeekStartMs = 0
  ) {
    const normalizedSelectedDiff = normalizeName(selectedDifficulty);
    const progressFloorMs = Math.max(0, Number(currentWeekStartMs) || 0);
    return gateKeys.length > 0 && gateKeys.every((gate) => {
      const entry = raidData[gate];
      if (!entry) return false;
      if (!isCurrentWeekCompletion(entry.completedDate, progressFloorMs)) return false;
      const entryDiff = normalizeName(entry.difficulty || "");
      return !entryDiff || entryDiff === normalizedSelectedDiff;
    });
  }

  function everyTargetAlreadyEmpty(raidData, gateKeys) {
    return gateKeys.length === 0 || gateKeys.every((gate) => {
      const entry = raidData[gate];
      return !entry || !(Number(entry.completedDate) > 0);
    });
  }

  function applyGateUpdates(raidData, gateKeys, { shouldMarkDone, selectedDifficulty, now }) {
    for (const gate of gateKeys) {
      const existingEntry = raidData[gate] || {};
      raidData[gate] = {
        difficulty: shouldMarkDone
          ? selectedDifficulty
          : (existingEntry.difficulty || selectedDifficulty),
        completedDate: shouldMarkDone ? now : null,
      };
    }
  }

  function resolveCompanionWriteScope(result, userDoc, {
    requiredCompanionScope,
    requireLocalSyncEnabled,
    raidMeta,
  }) {
    if (!hasRosterAccounts(userDoc)) {
      result.noRoster = true;
      return { blocked: true, companionScope: null };
    }
    const companionScope = resolveRequiredCompanionScope({
      requiredCompanionScope,
      requireLocalSyncEnabled,
    });
    if (requiredCompanionScope && !companionScope) {
      result.scopeNotAllowed = true;
      return { blocked: true, companionScope };
    }
    if (companionScope && !isCompanionScopeEnabledForUser(userDoc, companionScope)) {
      result.syncDisabled = true;
      result.syncDisabledReason = companionScopeDisabledReason(companionScope);
      return { blocked: true, companionScope };
    }
    if (companionScope && !isModeAllowedForCompanionScope(companionScope, raidMeta?.modeKey)) {
      result.scopeNotAllowed = true;
      return { blocked: true, companionScope };
    }
    return { blocked: false, companionScope };
  }

  function resolveEligibleCharacter(result, userDoc, { characterName, rosterName, raidMeta }) {
    const character = findCharacterInUser(userDoc, characterName, rosterName);
    if (!character) return null;
    result.matched = true;
    result.displayName = getCharacterName(character);
    result.displayClass = getCharacterClass(character);
    const itemLevel = Number(character.itemLevel) || 0;
    if (itemLevel >= raidMeta.minItemLevel) return character;
    result.ineligibleItemLevel = itemLevel;
    return null;
  }

  // The raid channel's `done` names no mode. Resolving the character's own
  // mode here, inside the same load and save, means the write below never
  // sees a mode change, so `done` can neither switch a mode nor wipe progress.
  function resolveCurrentModeMeta(result, character, raidMeta) {
    const { raidKey } = raidMeta;
    const modeKey = getStatusRaidModeKey(ensureAssignedRaids(character)[raidKey], raidKey);
    const resolved = RAID_REQUIREMENT_MAP[`${raidKey}_${modeKey}`];
    if (!resolved) return null;
    // Recorded before the item-level check so a refusal can name the floor.
    result.resolvedRaidMeta = {
      raidKey,
      modeKey: resolved.modeKey,
      label: resolved.label,
      minItemLevel: resolved.minItemLevel,
    };
    const itemLevel = Number(character.itemLevel) || 0;
    if (itemLevel < resolved.minItemLevel) {
      result.ineligibleItemLevel = itemLevel;
      return null;
    }
    result.selectedDifficulty = toModeLabel(resolved.modeKey);
    return resolved;
  }

  function prepareRaidMutation(character, {
    raidMeta,
    statusType,
    selectedDifficulty,
    currentWeekStartMs,
  }) {
    const assignedRaids = ensureAssignedRaids(character);
    const existingRaid = assignedRaids[raidMeta.raidKey] || {};
    const previousModeKey = getStatusRaidModeKey(existingRaid, raidMeta.raidKey);
    const raidData = normalizeAssignedRaid(
      existingRaid,
      selectedDifficulty,
      raidMeta.raidKey
    );
    const shouldMarkDone = statusType === "complete" || statusType === "process";
    const modeChange = shouldMarkDone
      ? detectModeChange(raidData, raidMeta, selectedDifficulty, currentWeekStartMs)
      : {
          changed: false,
          hadProgress: false,
          officialGateList: getGatesForRaid(raidMeta.raidKey),
        };
    return { assignedRaids, raidData, previousModeKey, shouldMarkDone, modeChange };
  }

  function rejectSoloProgressConflict(result, companionScope, modeChange) {
    const blocked = companionScope === COMPANION_SCOPE.solo
      && modeChange.changed
      && modeChange.hadProgress;
    if (blocked) result.progressConflict = true;
    return blocked;
  }

  function rejectProtectedRaidProgress(
    result,
    mutation,
    requireRaidUntouched,
    currentWeekStartMs
  ) {
    if (!requireRaidUntouched) return false;
    const progressFloorMs = Math.max(0, Number(currentWeekStartMs) || 0);
    const hasProgress = mutation.modeChange.officialGateList.some((gate) => (
      isCurrentWeekCompletion(mutation.raidData?.[gate]?.completedDate, progressFloorMs)
    ));
    if (hasProgress) result.progressProtected = true;
    return hasProgress;
  }

  function applyModeTransition(result, mutation, character, raidMeta, selectedDifficulty) {
    if (mutation.modeChange.changed) {
      resetAssignedRaidGates(
        mutation.raidData,
        mutation.modeChange.officialGateList,
        selectedDifficulty
      );
      result.modeResetCount = mutation.modeChange.hadProgress ? 1 : 0;
    }
    if (mutation.shouldMarkDone) {
      preserveBaselineModeOnClear(mutation.raidData, raidMeta.raidKey, {
        previousModeKey: mutation.previousModeKey,
        nextModeKey: raidMeta.modeKey,
        itemLevel: character.itemLevel,
      });
      mutation.raidData.modeKey = raidMeta.modeKey;
    }
  }

  function rejectAlreadyAppliedState(result, mutation, gateKeys, selectedDifficulty, currentWeekStartMs) {
    if (
      mutation.shouldMarkDone
      && !mutation.modeChange.changed
      && everyTargetAlreadyDone(
        mutation.raidData,
        gateKeys,
        selectedDifficulty,
        currentWeekStartMs
      )
    ) {
      result.alreadyComplete = true;
      return true;
    }
    if (
      !mutation.shouldMarkDone
      && !mutation.modeChange.changed
      && everyTargetAlreadyEmpty(mutation.raidData, gateKeys)
    ) {
      result.alreadyReset = true;
      return true;
    }
    return false;
  }

  function commitRaidMutation({
    result,
    mutation,
    character,
    raidMeta,
    gateKeys,
    selectedDifficulty,
    now,
  }) {
    applyGateUpdates(mutation.raidData, gateKeys, {
      shouldMarkDone: mutation.shouldMarkDone,
      selectedDifficulty,
      now,
    });
    if (mutation.shouldMarkDone) {
      mutation.raidData.modeKey = raidMeta.modeKey;
    } else {
      mutation.raidData = restorePendingModeIfCleared(mutation.raidData, raidMeta.raidKey, {
        itemLevel: character.itemLevel,
      });
    }
    mutation.assignedRaids[raidMeta.raidKey] = mutation.raidData;
    character.assignedRaids = mutation.assignedRaids;
    if (!character.name) character.name = getCharacterName(character);
    if (!character.class) character.class = getCharacterClass(character);
    if (!character.id) character.id = createCharacterId();
    result.updated = true;
  }

  async function applyRaidSetToLoadedUserDoc(userDoc, {
    discordId,
    executorId = null,
    characterName,
    rosterName = null,
    raidMeta,
    statusType,
    effectiveGates,
    requireLocalSyncEnabled = false,
    requireRaidUntouched = false,
    requiredCompanionScope = null,
    currentWeekStartMs = 0,
  }, now = Date.now()) {
    const result = makeRaidSetResult(raidMeta);
    const gateList = Array.isArray(effectiveGates) ? effectiveGates.filter(Boolean) : [];

    const scope = resolveCompanionWriteScope(result, userDoc, {
      requiredCompanionScope,
      requireLocalSyncEnabled,
      raidMeta,
    });
    if (scope.blocked) return result;
    if (await rejectUnauthorizedHelperWrite(result, userDoc, { discordId, executorId, rosterName })) {
      return result;
    }

    const character = resolveEligibleCharacter(result, userDoc, {
      characterName,
      rosterName,
      raidMeta,
    });
    if (!character) return result;
    const writeMeta = raidMeta?.useCurrentMode
      ? resolveCurrentModeMeta(result, character, raidMeta)
      : raidMeta;
    if (!writeMeta) return result;
    const selectedDifficulty = result.selectedDifficulty;

    const mutation = prepareRaidMutation(character, {
      raidMeta: writeMeta,
      statusType,
      selectedDifficulty,
      currentWeekStartMs,
    });
    if (rejectProtectedRaidProgress(
      result,
      mutation,
      requireRaidUntouched,
      currentWeekStartMs
    )) {
      return result;
    }
    if (rejectSoloProgressConflict(result, scope.companionScope, mutation.modeChange)) {
      return result;
    }
    applyModeTransition(result, mutation, character, writeMeta, selectedDifficulty);
    const gateKeys = gateList.length > 0 ? gateList : getGateKeys(mutation.raidData);
    if (rejectAlreadyAppliedState(
      result,
      mutation,
      gateKeys,
      selectedDifficulty,
      currentWeekStartMs
    )) return result;

    commitRaidMutation({
      result,
      mutation,
      character,
      raidMeta: writeMeta,
      gateKeys,
      selectedDifficulty,
      now,
    });
    return result;
  }

  return {
    makeRaidSetResult,
    applyRaidSetToLoadedUserDoc,
  };
}

module.exports = {
  createRaidSetApplyService,
};
