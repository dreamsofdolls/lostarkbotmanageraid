/**
 * services/local-sync/core/catalog.js
 * Server-side catalog snapshot served to the web companion at boot.
 * Single source of truth for boss→raid mappings + difficulty aliases so
 * server apply path and browser preview stay in sync. Versioned (v1) so
 * a future schema bump can be detected client-side without breaking
 * older companion pages.
 */

"use strict";

const {
  RAID_ORDER,
  RAID_REQUIREMENTS,
  BOSS_TO_RAID_GATE,
  isRetiredRaid,
} = require("../../../domain/raid-catalog");
const { CLASS_ID_TO_BIBLE_ID, getClassInfoByNumericId } = require("../../../models/Class");
const {
  CORE_MODE_ALIASES,
  LOA_LOGS_MODE_ALIASES,
  buildModeAliasMap,
} = require("../../../domain/difficulty-aliases");

// Mapping between LOA Logs encounters.db `difficulty` values and RaidManage
// mode keys. Shared by the server apply path and web companion catalog.
const DIFFICULTY_TO_MODE_KEY = Object.freeze(Object.fromEntries(
  buildModeAliasMap(CORE_MODE_ALIASES, LOA_LOGS_MODE_ALIASES)
));

/**
 * Map a LOA Logs `difficulty` value to a RaidManage mode key.
 * @param {string} raw - LOA Logs raw difficulty string (e.g. "Hard")
 * @returns {"normal"|"solo"|"hard"|"nightmare"|null} normalized mode key, or null when unrecognized
 */
function normalizeDifficulty(raw) {
  const text = String(raw || "").trim().toLowerCase();
  return Object.hasOwn(DIFFICULTY_TO_MODE_KEY, text) ? DIFFICULTY_TO_MODE_KEY[text] : null;
}

/**
 * Build the catalog snapshot the web companion fetches at page load.
 * Pure compute over the in-memory raid + class registries · no DB hits,
 * safe to call on every request (catalog-endpoint also caches via
 * Cache-Control: max-age=300).
 * @returns {{version: number, raidOrder: string[], modeOrder: string[], raids: object, bossToRaidGate: Array, difficultyToModeKey: object, classesById: object}}
 */
function buildLocalSyncCatalog() {
  const raids = {};
  const modeOrder = [];
  for (const raidKey of RAID_ORDER) {
    const raid = RAID_REQUIREMENTS[raidKey];
    const modes = {};
    for (const [modeKey, mode] of Object.entries(raid.modes || {})) {
      if (!modeOrder.includes(modeKey)) modeOrder.push(modeKey);
      modes[modeKey] = {
        label: mode.label,
        minItemLevel: Number(mode.minItemLevel) || 0,
        baseModeKey: mode.baseModeKey || null,
        manualOnly: mode.manualOnly === true,
      };
    }
    raids[raidKey] = {
      label: raid.label,
      gates: Array.isArray(raid.gates) ? [...raid.gates] : ["G1", "G2"],
      modes,
    };
  }

  const classesById = {};
  for (const classId of Object.keys(CLASS_ID_TO_BIBLE_ID)) {
    const classInfo = getClassInfoByNumericId(classId);
    classesById[classId] = {
      bibleId: classInfo.bibleId,
      label: classInfo.className,
      icon: classInfo.bibleId,
    };
  }

  return {
    version: 1,
    raidOrder: [...RAID_ORDER],
    modeOrder,
    raids,
    bossToRaidGate: [...BOSS_TO_RAID_GATE.entries()]
      .filter(([, target]) => !isRetiredRaid(target.raidKey))
      .map(([boss, target]) => [
        boss,
        { raidKey: target.raidKey, gate: target.gate },
      ]),
    difficultyToModeKey: { ...DIFFICULTY_TO_MODE_KEY },
    classesById,
  };
}

module.exports = {
  normalizeDifficulty,
  buildLocalSyncCatalog,
};
