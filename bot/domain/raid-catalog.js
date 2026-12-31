"use strict";

// `gold` per (raid, mode, gate) is the raid's base weekly gold. `goldFactor`
// marks the unbound/tradeable share for reduced normal modes; the remainder is
// still paid as bound gold. `boundGold` is reserved for modes whose paid gold is
// fully character/roster-bound (unbound value = 0), so auto gold-slot logic can
// skip only those modes.
const CHARACTER_BOUND_GOLD = Object.freeze({ factor: 1 });
const NORMAL_MODE_KEY = "normal";
const SOLO_MODE_KEY = "solo";

function buildSoloMode(normalMode) {
  return {
    ...(normalMode || {}),
    label: "Solo",
    gold: { ...(normalMode?.gold || {}) },
    baseModeKey: NORMAL_MODE_KEY,
    manualOnly: true,
  };
}

function installSoloModes(raidRequirements) {
  for (const raid of Object.values(raidRequirements || {})) {
    if (raid?.supportsSolo !== true) continue;
    const normalMode = raid?.modes?.[NORMAL_MODE_KEY];
    if (!normalMode || raid.modes[SOLO_MODE_KEY]) continue;
    const { normal, ...otherModes } = raid.modes;
    raid.modes = {
      normal,
      solo: buildSoloMode(normalMode),
      ...otherModes,
    };
  }
  return raidRequirements;
}

function normalizeModeKey(value) {
  return String(value || "").trim().toLowerCase();
}

function isSoloModeKey(modeKey) {
  return normalizeModeKey(modeKey) === SOLO_MODE_KEY;
}

function isRetiredRaid(raidKey) {
  return Object.hasOwn(RAID_REQUIREMENTS, raidKey)
    && RAID_REQUIREMENTS[raidKey]?.retired === true;
}

function hasRaidMode(raidKey, modeKey) {
  const normalizedModeKey = normalizeModeKey(modeKey);
  if (!normalizedModeKey || !Object.hasOwn(RAID_REQUIREMENTS, raidKey)) return false;
  if (isRetiredRaid(raidKey)) return false;
  const modes = RAID_REQUIREMENTS[raidKey]?.modes;
  return !!(modes && Object.hasOwn(modes, normalizedModeKey) && modes[normalizedModeKey]);
}

function areEquivalentRaidModes(left, right) {
  const a = normalizeModeKey(left);
  const b = normalizeModeKey(right);
  if (a === b) return true;
  return (
    (a === NORMAL_MODE_KEY && b === SOLO_MODE_KEY) ||
    (a === SOLO_MODE_KEY && b === NORMAL_MODE_KEY)
  );
}

/**
 * Whether pickers and the automatic default may offer a raid mode. A mode
 * marked `selectable: false` stays in the catalog so stored data, typed input
 * and synced clears still resolve.
 * @param {string} raidKey - catalog raid key
 * @param {string} modeKey - mode key, any case
 * @returns {boolean} false for an unknown or retired mode
 */
function isSelectableMode(raidKey, modeKey) {
  const normalizedModeKey = normalizeModeKey(modeKey);
  if (!normalizedModeKey || !Object.hasOwn(RAID_REQUIREMENTS, raidKey)) return false;
  if (isRetiredRaid(raidKey)) return false;
  const modes = RAID_REQUIREMENTS[raidKey]?.modes;
  const mode = modes && Object.hasOwn(modes, normalizedModeKey) ? modes[normalizedModeKey] : null;
  return !!mode && mode.selectable !== false;
}

function preserveManualRaidModePreference(storedModeKey, incomingModeKey, raidKey = null) {
  const stored = normalizeModeKey(storedModeKey);
  const incoming = normalizeModeKey(incomingModeKey);
  const soloAvailable = !raidKey || hasRaidMode(raidKey, SOLO_MODE_KEY);
  if (soloAvailable && stored === SOLO_MODE_KEY && incoming === NORMAL_MODE_KEY) {
    return SOLO_MODE_KEY;
  }
  return incoming || null;
}

const RAID_REQUIREMENTS = {
  // Retired from active play: excluded from RAID_ORDER, requirement lists/maps,
  // pickers, gold slots and syncs, while kept in the catalog so stored
  // assignedRaids.armoche entries survive saves and /raid-log keeps its names.
  armoche: {
    label: "Act 4",
    retired: true,
    gates: ["G1", "G2"],
    supportsSolo: true,
    modes: {
      normal: { label: "Normal", minItemLevel: 1700, gold: { G1: 10000, G2: 17000 }, goldFactor: 0.5 },
      hard: { label: "Hard", minItemLevel: 1720, gold: { G1: 13500, G2: 24500 } },
    },
  },
  kazeros: {
    label: "Kazeros",
    gates: ["G1", "G2"],
    supportsSolo: true,
    modes: {
      normal: { label: "Normal", minItemLevel: 1710, gold: { G1: 11000, G2: 21000 }, goldFactor: 0.5 },
      hard: { label: "Hard", minItemLevel: 1730, gold: { G1: 16000, G2: 32000 } },
    },
  },
  serca: {
    label: "Serca",
    gates: ["G1", "G2"],
    supportsSolo: true,
    modes: {
      normal: { label: "Normal", minItemLevel: 1710, gold: { G1: 13000, G2: 19000 }, goldFactor: 0.5 },
      hard: { label: "Hard", minItemLevel: 1730, gold: { G1: 17500, G2: 26500 } },
      nightmare: { label: "Nightmare", minItemLevel: 1740, gold: { G1: 21000, G2: 33000 } },
    },
  },
  horizon: {
    label: "Horizon",
    gates: ["G1", "G2"],
    supportsSolo: false,
    // Level 1 and Level 2 are retired: no picker or automatic default offers
    // them, but stored modes and synced clears still resolve and count.
    modes: {
      normal: { label: "Level 1", minItemLevel: 1700, gold: { G1: 13500, G2: 16500 }, boundGold: CHARACTER_BOUND_GOLD, selectable: false },
      hard: { label: "Level 2", minItemLevel: 1720, gold: { G1: 16000, G2: 24000 }, boundGold: CHARACTER_BOUND_GOLD, selectable: false },
      nightmare: { label: "Level 3", minItemLevel: 1750, gold: { G1: 20000, G2: 30000 }, boundGold: CHARACTER_BOUND_GOLD },
    },
  },
  belgardin: {
    label: "Belgardin",
    gates: ["G1", "G2"],
    supportsSolo: true,
    modes: {
      normal: { label: "Normal", minItemLevel: 1750, gold: { G1: 20000, G2: 30000 }, goldFactor: 0.5 },
      hard: { label: "Hard", minItemLevel: 1770, gold: { G1: 25000, G2: 37000 } },
      nightmare: { label: "Nightmare", minItemLevel: 1780, gold: { G1: 30000, G2: 45000 } },
    },
  },
};

// Solo is derived for raids that expose a Normal difficulty instead of copied
// into every block. Level-based raids opt out explicitly. `manualOnly` keeps
// roster normalization from selecting Solo before a user or sync source does.
installSoloModes(RAID_REQUIREMENTS);

function getGatesForRaid(raidKey) {
  const raid = RAID_REQUIREMENTS[raidKey];
  if (!raid || !Array.isArray(raid.gates) || raid.gates.length === 0) return ["G1", "G2"];
  return [...raid.gates];
}

function getRaidLabel(raidKey) {
  return RAID_REQUIREMENTS[raidKey]?.label || String(raidKey || "");
}

function buildRaidRequirementList() {
  const list = [];
  for (const [raidKey, raidGroup] of Object.entries(RAID_REQUIREMENTS)) {
    if (raidGroup?.retired === true) continue;
    for (const [modeKey, mode] of Object.entries(raidGroup.modes || {})) {
      list.push({
        value: `${raidKey}_${modeKey}`,
        label: `${raidGroup.label} ${mode.label}`,
        minItemLevel: mode.minItemLevel,
        raidKey,
        modeKey,
        selectable: isSelectableMode(raidKey, modeKey),
      });
    }
  }
  return list;
}

/**
 * Every (raid, mode) pair in catalog order, retired modes included.
 * @returns {Array<{label: string, minItemLevel: number, raidKey: string, modeKey: string, selectable: boolean}>}
 *   pickers skip entries whose `selectable` is false
 */
function getRaidRequirementList() {
  return buildRaidRequirementList().map((raid) => ({
    label: raid.label,
    minItemLevel: raid.minItemLevel,
    raidKey: raid.raidKey,
    modeKey: raid.modeKey,
    selectable: raid.selectable,
  }));
}

function getRaidRequirementMap() {
  // Null prototype: /raid-set reads raid values as typed autocomplete text, and
  // a plain object would answer "constructor" with an inherited member.
  return Object.assign(Object.create(null), Object.fromEntries(
    buildRaidRequirementList().map((raid) => [raid.value, {
      label: raid.label,
      minItemLevel: raid.minItemLevel,
      raidKey: raid.raidKey,
      modeKey: raid.modeKey,
    }])
  ));
}

// Boss display name -> (raidKey, gate). Difficulty comes from the log row,
// so one boss can map to the same gate across modes.
const BOSS_TO_RAID_GATE = new Map([
  ["Brelshaza, Ember in the Ashes", { raidKey: "armoche", gate: "G1" }],
  ["Armoche, Sentinel of the Abyss", { raidKey: "armoche", gate: "G2" }],

  ["Abyss Lord Kazeros", { raidKey: "kazeros", gate: "G1" }],
  ["Archdemon Kazeros", { raidKey: "kazeros", gate: "G2" }],
  ["Death Incarnate Kazeros", { raidKey: "kazeros", gate: "G2" }],

  ["Witch of Agony, Serca", { raidKey: "serca", gate: "G1" }],
  ["Corvus Tul Rak", { raidKey: "serca", gate: "G2" }],

  ["Archbishop Arcenos", { raidKey: "horizon", gate: "G1" }],
  ["Arcenos, Vanguard of Fanaticism", { raidKey: "horizon", gate: "G2" }],

  ["Belgardin, Arbiter of Death", { raidKey: "belgardin", gate: "G1" }],
  ["Phaetus An Kragma", { raidKey: "belgardin", gate: "G2" }],
]);

function getRaidGateForBoss(bossName) {
  return BOSS_TO_RAID_GATE.get(bossName) || null;
}

function getBaseGoldForGate(raidKey, modeKey, gate) {
  const mode = RAID_REQUIREMENTS[raidKey]?.modes?.[modeKey];
  if (!mode || !mode.gold) return 0;
  return Number(mode.gold[gate]) || 0;
}

function getGoldForGate(raidKey, modeKey, gate) {
  const mode = RAID_REQUIREMENTS[raidKey]?.modes?.[modeKey];
  const base = getBaseGoldForGate(raidKey, modeKey, gate);
  if (base <= 0) return 0;
  // Apply the unbound/tradeable share when present. Fully bound modes keep the
  // current return shape for forced/manual paths; callers can use
  // getBoundGoldForGate to split the amount for display.
  const factor = Number(mode.goldFactor ?? mode.boundGold?.factor ?? 1);
  return Math.round(base * (Number.isFinite(factor) ? factor : 1));
}

function getBoundGoldForGate(raidKey, modeKey, gate) {
  const base = getBaseGoldForGate(raidKey, modeKey, gate);
  if (base <= 0) return 0;
  if (isGoldBound(raidKey, modeKey)) return base;
  return Math.max(0, base - getGoldForGate(raidKey, modeKey, gate));
}

// Whether a (raid, mode)'s paid gold is fully bound (unbound value = 0).
function isGoldBound(raidKey, modeKey) {
  return !!RAID_REQUIREMENTS[raidKey]?.modes?.[modeKey]?.boundGold;
}

// One gate's paid gold: `gold` is everything it pays, `bound` the part of it
// that is bound. A fully bound mode pays only bound gold.
function getGateGoldParts(raidKey, modeKey, gate) {
  const bound = getBoundGoldForGate(raidKey, modeKey, gate);
  const unbound = isGoldBound(raidKey, modeKey) ? 0 : getGoldForGate(raidKey, modeKey, gate);
  return { gold: unbound + bound, bound };
}

// Every catalog key, retired raids included: needed by the User schema so
// saves never strip stored legacy progress, and by user-initiated full wipes.
const ALL_RAID_KEYS = Object.freeze(Object.keys(RAID_REQUIREMENTS));

// Canonical progression order for active raids (Kazeros -> Serca -> Horizon ->
// Belgardin), with modes following declaration order (normal -> solo -> hard ->
// nightmare). Drives dropdowns, status cards, gold caps and weekly resets.
const RAID_ORDER = ALL_RAID_KEYS.filter((raidKey) => !isRetiredRaid(raidKey));
const RAID_SORT_INDEX = new Map(
  RAID_ORDER.map((raidKey, raidIndex) => [raidKey, raidIndex])
);
const MODE_SORT_INDEX_BY_RAID = new Map(
  RAID_ORDER.map((raidKey) => [
    raidKey,
    new Map(
      Object.keys(RAID_REQUIREMENTS[raidKey]?.modes || {})
        .map((modeKey, modeIndex) => [modeKey, modeIndex])
    ),
  ])
);

function raidModeSortRank(raidKey, modeKey) {
  // Dropdown sorts call this comparator repeatedly. Precomputed indexes keep
  // each lookup O(1) while preserving the legacy "unknown goes last" rank.
  const raidIdx = RAID_SORT_INDEX.get(raidKey);
  const modeIdx = MODE_SORT_INDEX_BY_RAID.get(raidKey)?.get(modeKey);
  return (raidIdx ?? 99) * 100 + (modeIdx ?? 99);
}

// Comparator for entries carrying { raidKey, modeKey } - sorts into the
// canonical raid+mode order above.
function compareRaidModeOrder(a, b) {
  return (
    raidModeSortRank(a?.raidKey, a?.modeKey) -
    raidModeSortRank(b?.raidKey, b?.modeKey)
  );
}

module.exports = {
  ALL_RAID_KEYS,
  RAID_REQUIREMENTS,
  RAID_ORDER,
  areEquivalentRaidModes,
  getRaidRequirementList,
  getRaidRequirementMap,
  getRaidLabel,
  getGatesForRaid,
  getRaidGateForBoss,
  BOSS_TO_RAID_GATE,
  getGoldForGate,
  getBaseGoldForGate,
  getBoundGoldForGate,
  getGateGoldParts,
  hasRaidMode,
  isGoldBound,
  isRetiredRaid,
  isSelectableMode,
  isSoloModeKey,
  preserveManualRaidModePreference,
  raidModeSortRank,
  compareRaidModeOrder,
};
