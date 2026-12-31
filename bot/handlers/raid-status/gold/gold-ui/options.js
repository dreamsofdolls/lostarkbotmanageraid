/**
 * handlers/raid-status/gold/gold-ui/options.js
 * Pure option builders for the gold view's selects: gold mode, bulk mode, gold
 * receive and raid visibility choices. No Discord builders; toggle-rows.js turns
 * these options into select menus.
 */

"use strict";

const {
  RAID_ORDER,
  RAID_REQUIREMENTS,
  areEquivalentRaidModes,
  compareRaidModeOrder,
  isRetiredRaid,
  isSelectableMode,
  raidModeSortRank,
} = require("../../../../domain/raid-catalog");
const { GOLD_RECEIVE_AUTO, MODE_CANCEL } = require("../gold-actions");

const DISCORD_SELECT_OPTION_CAP = 25;

function resolveModeDirection({
  currentModeKey,
  currentRank,
  isCancel,
  raidKey,
  targetModeKey,
}) {
  if (isCancel) return "cancel";
  if (areEquivalentRaidModes(currentModeKey, targetModeKey)) return "side";
  return raidModeSortRank(raidKey, targetModeKey) > currentRank ? "up" : "down";
}

/**
 * Difficulty options for one character: every selectable mode its item level
 * allows, minus the mode it already targets. While a change is queued, the
 * current mode becomes a cancel option, even when that mode is retired.
 * @param {object[]} raids - the character's status raids
 * @param {number} itemLevel - the character's item level
 * @returns {object[]} options sorted by raid then mode order
 */
function computeGoldModeOptions(raids, itemLevel) {
  const out = [];
  for (const raid of raids || []) {
    if (isRetiredRaid(raid.raidKey)) continue;
    const modes = RAID_REQUIREMENTS[raid.raidKey]?.modes || {};
    const currentModeKey = raid.modeKey;
    const effectiveTarget = raid.pendingModeKey || raid.modeKey;
    // A raid with clears this week defers the change to the next reset;
    // otherwise it lands immediately. Same value for every option of one raid.
    const deferred = Array.isArray(raid.completedGateKeys) && raid.completedGateKeys.length > 0;
    const currentRank = raidModeSortRank(raid.raidKey, currentModeKey);
    for (const [modeKey, mode] of Object.entries(modes)) {
      if (modeKey === effectiveTarget) continue;
      if (Number(itemLevel) < Number(mode.minItemLevel)) continue;
      const isCancel = !!raid.pendingModeKey && modeKey === currentModeKey;
      // A retired mode is never a target, but cancelling back to it still is.
      if (!isCancel && !isSelectableMode(raid.raidKey, modeKey)) continue;
      // Mode declaration order is difficulty order. Normal and Solo share one
      // tier, so switching between them is lateral rather than up/down.
      const direction = resolveModeDirection({
        currentModeKey,
        currentRank,
        isCancel,
        raidKey: raid.raidKey,
        targetModeKey: modeKey,
      });
      const goldTotal = Object.values(mode.gold || {})
        .reduce((sum, value) => sum + (Number(value) || 0), 0);
      out.push({
        raidKey: raid.raidKey,
        modeKey,
        currentModeKey,
        isCancel,
        direction,
        deferred,
        goldTotal,
        raidLabel: RAID_REQUIREMENTS[raid.raidKey]?.label || raid.raidName || raid.raidKey,
        modeLabel: mode.label,
        currentModeLabel: modes[currentModeKey]?.label || currentModeKey,
        value: `${raid.raidKey}::${isCancel ? MODE_CANCEL : modeKey}`,
      });
    }
  }
  return out.sort(compareRaidModeOrder);
}

function raidOf(entry, raidKey) {
  return (entry?.raids || []).find((raid) => raid.raidKey === raidKey) || null;
}

function hasClearsThisWeek(raid) {
  return Array.isArray(raid?.completedGateKeys) && raid.completedGateKeys.length > 0;
}

/**
 * Difficulty options for several characters. A selectable (raid, mode) pair
 * appears when at least one selected character meets its item level and does
 * not already target it; a raid with any queued change also gets one cancel
 * option.
 * @param {Array<{itemLevel: number, raids: object[]}>} entries - selected characters
 * @returns {Array<{raidKey: string, modeKey: string|null, isCancel: boolean, direction: string, minItemLevel: number, eligible: number, total: number, deferred: number, pending: number, value: string}>}
 */
function computeBulkGoldModeOptions(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const total = list.length;
  const out = [];
  for (const raidKey of RAID_ORDER) {
    const holders = list
      .map((entry) => ({ entry, raid: raidOf(entry, raidKey) }))
      .filter((holder) => holder.raid);
    if (holders.length === 0) continue;

    for (const [modeKey, mode] of Object.entries(RAID_REQUIREMENTS[raidKey].modes || {})) {
      if (!isSelectableMode(raidKey, modeKey)) continue;
      const minItemLevel = Number(mode.minItemLevel) || 0;
      const eligible = holders.filter(({ entry }) => (Number(entry.itemLevel) || 0) >= minItemLevel);
      const needing = eligible.filter(({ raid }) => (raid.pendingModeKey || raid.modeKey) !== modeKey);
      if (needing.length === 0) continue;
      // Direction is read against the hardest current mode among them.
      const hardest = eligible.reduce((best, holder) => (
        raidModeSortRank(raidKey, holder.raid.modeKey) > raidModeSortRank(raidKey, best.raid.modeKey)
          ? holder
          : best
      ));
      out.push({
        raidKey,
        modeKey,
        isCancel: false,
        direction: resolveModeDirection({
          currentModeKey: hardest.raid.modeKey,
          currentRank: raidModeSortRank(raidKey, hardest.raid.modeKey),
          isCancel: false,
          raidKey,
          targetModeKey: modeKey,
        }),
        minItemLevel,
        eligible: eligible.length,
        total,
        deferred: needing.filter(({ raid }) => hasClearsThisWeek(raid) && raid.modeKey !== modeKey).length,
        pending: 0,
        value: `${raidKey}::${modeKey}`,
      });
    }

    const pending = holders.filter(({ raid }) => raid.pendingModeKey).length;
    if (pending > 0) {
      out.push({
        raidKey,
        modeKey: null,
        isCancel: true,
        direction: "cancel",
        minItemLevel: 0,
        eligible: 0,
        total,
        deferred: 0,
        pending,
        value: `${raidKey}::${MODE_CANCEL}`,
      });
    }
  }
  // A cancel option has no modeKey, so it ranks last within its raid.
  return out.sort(compareRaidModeOrder).slice(0, DISCORD_SELECT_OPTION_CAP);
}

/**
 * Gold-set options for the selected characters, in catalog order, plus the
 * trailing auto option. When every selected character receives the same set,
 * that set is pre-ticked. When the sets differ nothing is pre-ticked: the
 * raids they share describe no single character, and the handler reads a
 * submit equal to the pre-ticked set as an unchanged close.
 * @param {Array<{raids: object[]}>} entries - selected characters
 * @returns {Array<{raidKey: string|null, value: string, isAuto: boolean, receiving: number, has: number, total: number, bound: boolean, default: boolean, raid: object|null}>}
 *   raid is the status raid when exactly one character is selected; bound
 *   marks a raid whose gold is 100% roster-bound for every character that has it
 */
function computeGoldReceiveOptions(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const total = list.length;
  const sameSet = new Set(list.map((entry) => (entry?.raids || [])
    .filter((raid) => raid.goldReceives)
    .map((raid) => raid.raidKey)
    .sort()
    .join(","))).size <= 1;
  const out = [];
  for (const raidKey of RAID_ORDER) {
    const raids = list.map((entry) => raidOf(entry, raidKey)).filter(Boolean);
    if (raids.length === 0) continue;
    const receiving = raids.filter((raid) => raid.goldReceives).length;
    out.push({
      raidKey,
      value: raidKey,
      isAuto: false,
      receiving,
      has: raids.length,
      total,
      bound: raids.every((raid) => raid.goldBound === true),
      default: sameSet && receiving === total,
      raid: total === 1 ? raids[0] : null,
    });
  }
  out.push({
    raidKey: null,
    value: GOLD_RECEIVE_AUTO,
    isAuto: true,
    receiving: 0,
    has: 0,
    total,
    bound: false,
    default: false,
    raid: null,
  });
  return out;
}

/**
 * Raid keys pre-ticked in the gold-set dropdown for these characters.
 * @param {Array<{raids: object[]}>} entries - selected characters
 * @returns {string[]} the set every entry receives, or none when the sets differ
 */
function goldReceiveDefaults(entries) {
  return computeGoldReceiveOptions(entries)
    .filter((option) => option.default)
    .map((option) => option.value);
}

/**
 * Raid-visibility options for the selected characters, in catalog order. A
 * raid appears when at least one selected character is eligible for it, and
 * stays pre-ticked whenever every eligible selected character currently shows
 * it.
 * @param {Array<{raids: object[]}>} entries - selected characters
 * @returns {Array<{raidKey: string, value: string, visible: number, has: number, total: number, default: boolean, raid: object|null}>}
 */
function computeRaidVisibilityOptions(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const total = list.length;
  const out = [];
  for (const raidKey of RAID_ORDER) {
    const raids = list.map((entry) => raidOf(entry, raidKey)).filter(Boolean);
    if (raids.length === 0) continue;
    const visible = raids.filter((raid) => !raid.hidden).length;
    out.push({
      raidKey,
      value: raidKey,
      visible,
      has: raids.length,
      total,
      default: visible === raids.length,
      raid: total === 1 ? raids[0] : null,
    });
  }
  return out;
}

module.exports = {
  computeBulkGoldModeOptions,
  computeGoldModeOptions,
  computeGoldReceiveOptions,
  computeRaidVisibilityOptions,
  goldReceiveDefaults,
  DISCORD_SELECT_OPTION_CAP,
};
