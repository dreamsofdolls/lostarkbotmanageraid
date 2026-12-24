/**
 * character.js
 *
 * Pure character + raid normalization helpers extracted from bot/commands.js.
 * No closure on Discord client / Mongoose models / scheduler state. Every
 * function takes its inputs explicitly and returns plain values, which makes
 * them trivially unit-testable in isolation.
 *
 * Used by: bot/commands.js (compose root), raid-status / raid-check handlers,
 * auto-manage runtime services, and direct character-contract tests.
 */

const { randomUUID } = require("node:crypto");
const {
  UI,
  toModeKey,
  getCharacterName,
  getCharacterClass,
} = require("./shared");
const { getRaidModeLabel, getRaidSpecificModeLabel } = require("./labels");
const { t } = require("../../../services/i18n");
const {
  RAID_ORDER,
  RAID_REQUIREMENTS,
  areEquivalentRaidModes,
  getGatesForRaid,
  getGateGoldParts,
  isGoldBound,
  isSoloModeKey,
} = require("../../../domain/raid-catalog");
const {
  RAID_REQUIREMENT_MAP,
  ensureAssignedRaids,
  getAssignedRaidModeKey,
  getAssignedRaidCompletedAt,
  getCompletedGateKeys,
  getGateKeys,
  getRequirementFor,
  isAssignedRaidCompleted,
  isRaidHidden,
  normalizeAssignedRaid,
  normalizeRaidModeKey,
  setAssignedRaidMode,
  toPlainAssignedRaid,
} = require("./character/assigned-raids");
const {
  buildFetchedRosterIndexes,
  findFetchedRosterMatchForCharacter,
  pickUniqueFetchedRosterCandidate,
} = require("./character/roster-matching");
const { getGoldOverride } = require("./character/gold-policy");
const {
  sanitizeSideTasks,
  sanitizeTasks,
} = require("./character/task-sanitizers");

const GOLD_RAID_CAP_PER_CHARACTER = 3;

function createCharacterId() {
  try {
    return randomUUID();
  } catch {
    return `char_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function buildCharacterRecord(source, fallbackId) {
  return {
    id: String(source?.id || fallbackId || createCharacterId()),
    name: getCharacterName(source),
    class: getCharacterClass(source),
    itemLevel: Number(source?.itemLevel) || 0,
    // Default true on missing field: matches the schema default. A
    // freshly-built record from /raid-add-roster (where source has no
    // isGoldEarner key) opts in by default; an explicit `false` (set via
    // /raid-gold-earner) is preserved verbatim. Without the `!== false`
    // guard, `Boolean(undefined)` would silently downgrade every new
    // char to non-earner - the bug the previous default-false world had.
    isGoldEarner: source?.isGoldEarner !== false,
    combatScore: String(source?.combatScore || ""),
    assignedRaids: ensureAssignedRaids(source),
    tasks: sanitizeTasks(source?.tasks),
    sideTasks: sanitizeSideTasks(source?.sideTasks),
  };
}

// Compute the (earnedGold, totalGold) pair for a raid entry. earnedGold
// sums the gold reward of every gate already cleared this week at the
// raid's selected mode; totalGold sums every official gate of that mode.
// Both values are raid-intrinsic - they do NOT account for the
// character's `isGoldEarner` flag or the 3-raid gold cap. Those are
// user/account semantics applied after the raid entry has its raw value.
function computeRaidGold(raidKey, modeKey, completedGateKeys, allGateKeys) {
  const sumGates = (gates) => {
    let gold = 0;
    let bound = 0;
    for (const gate of gates || []) {
      const parts = getGateGoldParts(raidKey, modeKey, gate);
      gold += parts.gold;
      bound += parts.bound;
    }
    return { gold, bound };
  };
  const earned = sumGates(completedGateKeys);
  const total = sumGates(allGateKeys);
  // goldBound tags fully bound modes (Horizon) so auto-slot logic can skip
  // them. Reduced normal modes stay auto-eligible but still carry
  // earnedBoundGold/totalBoundGold for the locked half.
  return {
    earnedGold: earned.gold,
    totalGold: total.gold,
    earnedBoundGold: earned.bound,
    totalBoundGold: total.bound,
    goldBound: isGoldBound(raidKey, modeKey),
  };
}

function raidDisplayRank(raid) {
  const catalogIndex = RAID_ORDER.indexOf(raid?.raidKey);
  return catalogIndex === -1 ? 99 : catalogIndex;
}

function compareGoldSlotPriority(a, b) {
  const aCompletedAt = Number(a?.completedAt) || 0;
  const bCompletedAt = Number(b?.completedAt) || 0;
  const aComplete = aCompletedAt > 0;
  const bComplete = bCompletedAt > 0;
  if (aComplete && bComplete && aCompletedAt !== bCompletedAt) {
    return aCompletedAt - bCompletedAt;
  }
  if (aComplete !== bComplete) return aComplete ? -1 : 1;

  const aPartial = Array.isArray(a?.completedGateKeys) && a.completedGateKeys.length > 0;
  const bPartial = Array.isArray(b?.completedGateKeys) && b.completedGateKeys.length > 0;
  if (aPartial !== bPartial) return aPartial ? -1 : 1;

  // Among raids at the same progress, the raid with the larger total gold
  // (bound share included) takes the slot; catalog order breaks ties.
  const goldDiff = (Number(b?.rawTotalGold) || 0) - (Number(a?.rawTotalGold) || 0);
  if (goldDiff !== 0) return goldDiff;
  const orderDiff = raidDisplayRank(a) - raidDisplayRank(b);
  if (orderDiff !== 0) return orderDiff;
  return (Number(a?.minItemLevel) || 0) - (Number(b?.minItemLevel) || 0);
}

const GOLD_EXCLUDED_REASONS = Object.freeze([
  { matches: (raid) => raid.goldOverride === "exclude", reason: "manual" },
  { matches: (raid) => raid.goldOverride !== "include" && raid.goldBound, reason: "bound" },
]);

function applyCharacterGoldCap(raids) {
  const candidates = (raids || [])
    .filter((raid) => (
      Number(raid.rawTotalGold) > 0
      && (raid.goldOverride === "include"
        || (raid.goldOverride !== "exclude" && raid.goldAutoEligible === true))
    ))
    .sort((a, b) => {
      const aManual = a.goldOverride === "include";
      const bManual = b.goldOverride === "include";
      if (aManual !== bManual) return aManual ? -1 : 1;
      return compareGoldSlotPriority(a, b);
    });
  const selectedRanks = new Map();
  candidates.slice(0, GOLD_RAID_CAP_PER_CHARACTER).forEach((raid, index) => {
    selectedRanks.set(raid, index + 1);
  });

  return (raids || []).map((raid) => {
    const rank = selectedRanks.get(raid) || 0;
    const receivesGold = rank > 0;
    const goldExcludedReason = receivesGold
      ? null
      : (GOLD_EXCLUDED_REASONS.find((rule) => rule.matches(raid))?.reason || "cap");
    return {
      ...raid,
      goldReceives: receivesGold,
      goldSlotRank: rank || null,
      goldExcludedReason,
      earnedGold: receivesGold ? raid.rawEarnedGold : 0,
      totalGold: receivesGold ? raid.rawTotalGold : 0,
      earnedBoundGold: receivesGold ? raid.rawEarnedBoundGold : 0,
      totalBoundGold: receivesGold ? raid.rawTotalBoundGold : 0,
    };
  });
}

/**
 * The mode /raid-status shows for one assigned raid: its stored mode, else the
 * difficulty its gates carry. The raid channel's `done` marks this same mode.
 * @param {object} assignedRaid - one entry of ensureAssignedRaids(character)
 * @param {string} raidKey - catalog raid key
 * @returns {string} mode key
 */
function getStatusRaidModeKey(assignedRaid, raidKey) {
  return getAssignedRaidModeKey(assignedRaid, raidKey)
    || toModeKey(assignedRaid?.G1?.difficulty || assignedRaid?.G2?.difficulty || "Normal");
}

function getStatusRaidsForCharacter(character) {
  const itemLevel = Number(character?.itemLevel) || 0;
  const assignedRaids = ensureAssignedRaids(character);
  const selected = [];

  for (const raidKey of RAID_ORDER) {
    const assignedRaid = assignedRaids[raidKey];
    const modeKey = getStatusRaidModeKey(assignedRaid, raidKey);
    const completedGateKeys = getCompletedGateKeys(assignedRaid);

    const rawGateKeys = getGateKeys(assignedRaid);
    const allGateKeys = rawGateKeys.length > 0 ? rawGateKeys : getGatesForRaid(raidKey);

    const requirement = getRequirementFor(raidKey, modeKey);
    if (!requirement || itemLevel < requirement.minItemLevel) continue;
    const raidGold = computeRaidGold(raidKey, modeKey, completedGateKeys, allGateKeys);
    const goldOverride = getGoldOverride(assignedRaid);
    const pendingModeKey = normalizeRaidModeKey(raidKey, assignedRaid?.pendingModeKey) || null;

    selected.push({
      raidName: requirement.label,
      raidKey,
      modeKey,
      pendingModeKey,
      pendingModeAuto: Boolean(pendingModeKey && assignedRaid?.pendingModeAuto === true),
      minItemLevel: requirement.minItemLevel,
      allGateKeys,
      completedGateKeys,
      isCompleted: isAssignedRaidCompleted(assignedRaid),
      completedAt: getAssignedRaidCompletedAt(assignedRaid, allGateKeys),
      goldOverride,
      goldForced: goldOverride === "include",
      goldDisabled: goldOverride === "exclude",
      goldAutoEligible: goldOverride == null && !raidGold.goldBound,
      hidden: isRaidHidden(assignedRaid),
      rawEarnedGold: raidGold.earnedGold,
      rawTotalGold: raidGold.totalGold,
      rawEarnedBoundGold: raidGold.earnedBoundGold,
      rawTotalBoundGold: raidGold.totalBoundGold,
      earnedGold: raidGold.earnedGold,
      totalGold: raidGold.totalGold,
      earnedBoundGold: raidGold.earnedBoundGold,
      totalBoundGold: raidGold.totalBoundGold,
      goldBound: raidGold.goldBound,
    });
  }

  // Display order: Act 4 -> Kazeros (Final) -> Serca -> Horizon -> Belgardin, top-to-bottom per
  // character card. Each raid contributes at most one mode; Serca follows
  // the same lockout model as Kazeros: default to the best eligible mode,
  // then show the mode actually cleared when the player runs a lower tier.
  const sorted = selected.sort((a, b) => {
    const orderDiff = raidDisplayRank(a) - raidDisplayRank(b);
    if (orderDiff !== 0) return orderDiff;
    return (Number(a.minItemLevel) || 0) - (Number(b.minItemLevel) || 0);
  });
  return applyCharacterGoldCap(sorted);
}

// /raid-status may keep a raid visible in the character card without counting
// it in headline progress. /raid-check applies its stricter display filter in
// handlers/raid-check/visibility.js so Solo and gold-locked raids disappear
// from both its cards and totals.
function isGoldReceivingRaid(raid) {
  return raid?.goldReceives !== false;
}

/**
 * Whether a status raid entry is visible on raid-progress surfaces.
 * @param {object|null|undefined} raid
 * @returns {boolean}
 */
function isRaidVisibleInStatus(raid) {
  return raid?.hidden !== true;
}

function isCountedRaidProgress(raid) {
  return !isSoloModeKey(raid?.modeKey) && isGoldReceivingRaid(raid) && isRaidVisibleInStatus(raid);
}

/**
 * The mode /raid-status files a raid under. Normal and Solo share one
 * lockout/progress tier, so once a character queues a lateral Normal <-> Solo
 * switch after clearing, the raid follows that chosen mode immediately;
 * otherwise the dropdown would expose the old mode as a ghost option while the
 * character is already presented as moving. Real tier changes (Normal -> Hard,
 * etc.) stay on the current mode until weekly reset because their progress is
 * not interchangeable.
 * @param {object} raid - status raid entry
 * @returns {string|undefined} mode key
 */
function getRaidFilterModeKey(raid) {
  const modeKey = raid?.modeKey;
  const pendingModeKey = raid?.pendingModeKey;
  if (
    pendingModeKey &&
    pendingModeKey !== modeKey &&
    areEquivalentRaidModes(modeKey, pendingModeKey)
  ) {
    return pendingModeKey;
  }
  return modeKey;
}

/**
 * Whether a raid counts toward the /raid-status done / partial / pending
 * totals, read under its filter mode.
 * @param {object} raid - status raid entry
 * @returns {boolean}
 */
function isCountedRaidFilterProgress(raid) {
  const modeKey = getRaidFilterModeKey(raid);
  return isCountedRaidProgress(
    modeKey === raid?.modeKey ? raid : { ...raid, modeKey }
  );
}

// 3-state aggregate icon for a (done, total) pair. Shared by /raid-status's
// per-raid line AND /raid-check's per-char card so both commands surface the
// same visual vocabulary: 🟢 = all done, 🟡 = at least 1 done but not all,
// ⚪ = none done. `total=0` guards divide-by-zero for chars with no eligible
// gates (lock icon handled upstream).
function pickProgressIcon(done, total) {
  if (total > 0 && done === total) return UI.icons.done;
  if (done > 0) return UI.icons.partial;
  return UI.icons.pending;
}

function formatRaidStatusLine(raid, lang) {
  const gates = Array.isArray(raid.allGateKeys) && raid.allGateKeys.length > 0
    ? raid.allGateKeys
    : getGatesForRaid(raid.raidKey);
  const done = new Set(raid.completedGateKeys || []).size;
  const total = gates.length;
  const icon = raid.isCompleted ? UI.icons.done : pickProgressIcon(done, total);
  // Lang-aware label: pull from locale registry when a lang is supplied,
  // otherwise fall back to the raid's canonical raidName for back-compat
  // (older callers haven't been migrated yet, and tests use the older
  // signature).
  let label = raid.raidName;
  if (lang) {
    label = getRaidModeLabel(raid.raidKey, raid.modeKey, lang) || raid.raidName;
  }
  // Trailing lock marks a raid that is NOT taking a gold slot this week - the
  // gold the character won't actually receive. It follows the gold-slot state,
  // not bound-ness: a bound raid that's force-included loses the lock, and the
  // raid it bumped out of the cap takes the lock instead. `goldReceives` is
  // only set on full status-raid entries; bare raids from older callers/tests
  // leave it undefined and get no mark.
  const notReceivingMark = raid.goldReceives === false ? ` ${UI.icons.lock}` : "";
  let pendingMark = "";
  if (lang && raid.pendingModeKey && raid.pendingModeKey !== raid.modeKey && !raid.pendingModeAuto) {
    const modeLabel = getRaidSpecificModeLabel(raid.raidKey, raid.pendingModeKey, lang)
      || RAID_REQUIREMENTS[raid.raidKey]?.modes?.[raid.pendingModeKey]?.label
      || raid.pendingModeKey;
    pendingMark = ` ${t("raid-status.raidView.pendingModeMark", lang, { mode: modeLabel })}`;
  }
  return `${icon} ${label} · ${done}/${total}${notReceivingMark}${pendingMark}`;
}

// Sum (earned, total) gold across an array of raid entries already
// scoped to one character. Caller decides whether to apply the
// `isGoldEarner` gate - this helper only does the arithmetic so it
// composes with the per-char card path (which always renders, gated by
// `isGoldEarner` at the view layer to swap in the muted "Not gold-earner"
// line).
// Returns the grand totals (earned/total, unchanged shape for back-compat) plus
// a bound/unbound breakdown so callers can show how much of the gold is
// roster-bound. earned === earnedBound + earnedUnbound (same for total).
function summarizeCharacterGold(raids) {
  let earned = 0;
  let total = 0;
  let earnedBound = 0;
  let totalBound = 0;
  for (const raid of raids || []) {
    const e = Number(raid?.earnedGold) || 0;
    const t = Number(raid?.totalGold) || 0;
    earned += e;
    total += t;
    earnedBound += Number(raid?.earnedBoundGold) || (raid?.goldBound ? e : 0);
    totalBound += Number(raid?.totalBoundGold) || (raid?.goldBound ? t : 0);
  }
  return {
    earned,
    total,
    earnedBound,
    totalBound,
    earnedUnbound: earned - earnedBound,
    totalUnbound: total - totalBound,
  };
}

function summarizeGoldItems(items, summarizeItem) {
  let earned = 0;
  let total = 0;
  let earnedBound = 0;
  let totalBound = 0;
  for (const item of items || []) {
    const sub = summarizeItem(item);
    if (!sub) continue;
    earned += sub.earned;
    total += sub.total;
    earnedBound += sub.earnedBound;
    totalBound += sub.totalBound;
  }
  return {
    earned,
    total,
    earnedBound,
    totalBound,
    earnedUnbound: earned - earnedBound,
    totalUnbound: total - totalBound,
  };
}

// Lost Ark pays raid gold to 6 characters per roster each week.
const GOLD_EARNER_CAP_PER_ACCOUNT = 6;

// Only an explicit `false` opts a character out, matching the schema default
// of true. lean() reads and projections that leave the field out carry no
// default, so a bare truthiness check would drop those characters.
function isGoldEarner(character) {
  return character?.isGoldEarner !== false;
}

/**
 * The characters of one account whose raid gold counts: flagged earners, at
 * most GOLD_EARNER_CAP_PER_ACCOUNT, highest item level first (table order on
 * ties), the rule /raid-gold-earner preselects by. A roster added before
 * /raid-gold-earner ran has every character flagged, so the flag alone would
 * count more characters than the game pays.
 * @param {object[]} [characters]
 * @returns {Set<object>} the counted character objects
 */
function countedGoldEarners(characters) {
  const earners = (Array.isArray(characters) ? characters : []).filter(isGoldEarner);
  if (earners.length <= GOLD_EARNER_CAP_PER_ACCOUNT) return new Set(earners);
  return new Set(
    earners
      .map((character, index) => ({ character, index, itemLevel: Number(character?.itemLevel) || 0 }))
      .sort((a, b) => b.itemLevel - a.itemLevel || a.index - b.index)
      .slice(0, GOLD_EARNER_CAP_PER_ACCOUNT)
      .map((entry) => entry.character)
  );
}

// Sum gold for a whole account over its counted gold earners. The
// per-character 3-raid gold cap is already baked into each raid entry by
// getStatusRaidsForCharacter. `getRaidsFor` is the same callable the view
// layer uses (already filter-scoped when the caller has a raid filter active),
// so this function inherits the active filter without taking it separately.
function summarizeAccountGold(account, getRaidsFor) {
  const counted = countedGoldEarners(account?.characters);
  return summarizeGoldItems(
    account?.characters,
    (character) => counted.has(character)
      ? summarizeCharacterGold(getRaidsFor(character))
      : null
  );
}

// Cross-account variant for the multi-roster rollup line. Wraps
// summarizeAccountGold and inherits its counted-earner gate.
function summarizeGlobalGold(accounts, getRaidsFor) {
  return summarizeGoldItems(
    accounts,
    (account) => summarizeAccountGold(account, getRaidsFor)
  );
}

function summarizeRaidProgress(allRaids) {
  const total = allRaids.length;
  if (total === 0) return { color: UI.colors.muted, completed: 0, partial: 0, total: 0 };

  let completed = 0;
  let partial = 0;
  for (const raid of allRaids) {
    if (raid.isCompleted) completed += 1;
    else if ((raid.completedGateKeys || []).length > 0) partial += 1;
  }

  let color = UI.colors.neutral;
  if (completed === total) color = UI.colors.success;
  else if (completed > 0 || partial > 0) color = UI.colors.progress;

  return { color, completed, partial, total };
}

module.exports = {
  createCharacterId,
  buildFetchedRosterIndexes,
  pickUniqueFetchedRosterCandidate,
  findFetchedRosterMatchForCharacter,
  getGateKeys,
  normalizeAssignedRaid,
  getCompletedGateKeys,
  ensureAssignedRaids,
  setAssignedRaidMode,
  toPlainAssignedRaid,
  buildCharacterRecord,
  getStatusRaidsForCharacter,
  getStatusRaidModeKey,
  isGoldReceivingRaid,
  isRaidHidden,
  isRaidVisibleInStatus,
  isCountedRaidProgress,
  getRaidFilterModeKey,
  isCountedRaidFilterProgress,
  formatRaidStatusLine,
  summarizeRaidProgress,
  summarizeCharacterGold,
  GOLD_EARNER_CAP_PER_ACCOUNT,
  isGoldEarner,
  countedGoldEarners,
  summarizeAccountGold,
  summarizeGlobalGold,
  computeRaidGold,
  getGoldOverride,
  GOLD_RAID_CAP_PER_CHARACTER,
  RAID_REQUIREMENT_MAP,
};
