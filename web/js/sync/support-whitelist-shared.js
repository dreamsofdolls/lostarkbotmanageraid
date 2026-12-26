/**
 * web/js/sync/support-whitelist-shared.js
 * Pure ES module shared between the browser Local Reader (`web/js/sync/support-buff-query.js`)
 * and the Node public extractor (`bot/services/support-whitelist/public-support-extractor.js`).
 * Holds the single source of truth for eligible endgame raid modes, support/DPS
 * spec classification, anonymous name detection, special-skill denominator math
 * (`damageDealt - hyperAwakeningDamage - specialDamage`), and Bard Z1/Z2 parsing.
 */

"use strict";

// LOA Logs buffedBy IDs for Bard's two separate identity columns:
// Z1 = Serenade of Courage (5%/10%/15%), Z2 = Major Chord (1/2/3 bar).
const BARD_Z1_BUFF_IDS = Object.freeze(["211400", "211410", "211420"]);
const BARD_Z2_BUFF_IDS = Object.freeze(["214022", "214025", "214028"]);
const MAX_DAMAGE_TOLERANCE = 1.000001;

export const ANONYMOUS_NAME_RE = /#\d+\s*$/;

export const ELIGIBLE_RAID_MODES = Object.freeze(new Set([
  "kazeros::hard",
  "serca::hard",
  "serca::nightmare",
  "horizon::nightmare",
  "belgardin::normal",
  "belgardin::hard",
  "belgardin::nightmare",
]));

// Positive support-spec map for every support class. Counting by class alone
// breaks when a DPS Paladin/Artist/Valkyrie/Bard sits beside a real support,
// and an "Unknown" spec on a support class fails closed.
const SUPPORT_SPECS_BY_CLASS = Object.freeze({
  bard: Object.freeze({ canonicalClass: "Bard", specs: new Set(["desperate salvation"]) }),
  paladin: Object.freeze({ canonicalClass: "Paladin", specs: new Set(["blessed aura"]) }),
  artist: Object.freeze({ canonicalClass: "Artist", specs: new Set(["full bloom"]) }),
  valkyrie: Object.freeze({ canonicalClass: "Valkyrie", specs: new Set(["liberator"]) }),
});

const KNOWN_DPS_SPECS_ON_SUPPORT_CLASSES = Object.freeze(new Set([
  "true courage",
  "judgment",
  "recurrence",
  "shining knight",
]));

/**
 * Normalize a free-text identifier for case-insensitive matching.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

/**
 * Parse a non-negative safe integer, returning null for negative, fractional,
 * or non-finite values.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseNonNegativeInt(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

/**
 * Classify one party member's role from (className, spec).
 * A support class with a confirmed support spec is "support"; with a known
 * DPS spec it is "dps"; with an empty or "Unknown" spec it is "ambiguous" so
 * the caller skips the party rather than risk counting a double-support clear.
 * @param {string} className
 * @param {string} spec
 * @returns {{ role: 'support' | 'dps' | 'ambiguous', canonicalClass?: string }}
 */
export function classifyPartyMemberRole(className, spec) {
  const classKey = normalizeText(className);
  if (!Object.hasOwn(SUPPORT_SPECS_BY_CLASS, classKey)) return { role: "dps" };
  const classEntry = SUPPORT_SPECS_BY_CLASS[classKey];
  const specKey = normalizeText(spec);
  if (specKey && classEntry.specs.has(specKey)) {
    return { role: "support", canonicalClass: classEntry.canonicalClass };
  }
  return specKey && KNOWN_DPS_SPECS_ON_SUPPORT_CLASSES.has(specKey)
    ? { role: "dps" }
    : { role: "ambiguous" };
}

function clampWithinTolerance(rawDmg, denom) {
  const value = parseNonNegativeInt(rawDmg);
  if (value === null || value > denom * MAX_DAMAGE_TOLERANCE) return null;
  return value > denom ? denom : value;
}

/**
 * Sum `totalDamage` across skills marked `special === true` (unbuffable skills
 * such as Paradise Orb / Transcendence effects). Fails closed (returns null)
 * when `skills` is missing, non-object/non-array, or contains malformed entries
 * or invalid `totalDamage` so corrupted payloads can never inflate scores.
 * @param {Record<string, object> | object[]} skills
 * @returns {number | null}
 */
function sumSpecialSkillDamage(skills) {
  if (!skills || typeof skills !== "object") return null;
  const isPlainObject = Object.prototype.toString.call(skills) === "[object Object]";
  if (!Array.isArray(skills) && !isPlainObject) return null;
  const entries = Array.isArray(skills) ? skills : Object.values(skills);

  let total = 0;
  for (const skill of entries) {
    if (!skill || typeof skill !== "object" || Array.isArray(skill)) return null;
    if (skill.special === undefined || skill.special === null || skill.special === false) continue;
    if (skill.special !== true) return null;

    const dmg = parseNonNegativeInt(skill.totalDamage);
    if (dmg === null) return null;
    // Hyper Awakening damage is already removed via damageStats.hyperAwakeningDamage;
    // skip dual-flagged entries so their damage can never be subtracted twice.
    if (skill.isHyperAwakening === true) continue;

    total += dmg;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

function extractBardZFromDamageStats(damageStats, denom) {
  if (!Number.isSafeInteger(denom) || denom <= 0) return null;
  const buffedBy = damageStats?.buffedBy;
  if (!buffedBy || typeof buffedBy !== "object") return null;

  const readGroup = (ids) => {
    const b1 = parseNonNegativeInt(buffedBy[ids[0]] ?? 0);
    const b2 = parseNonNegativeInt(buffedBy[ids[1]] ?? 0);
    const b3 = parseNonNegativeInt(buffedBy[ids[2]] ?? 0);
    if (b1 === null || b2 === null || b3 === null || b1 + b2 + b3 > denom) return null;
    return { b1, b2, b3 };
  };

  const z1 = readGroup(BARD_Z1_BUFF_IDS);
  const z2 = readGroup(BARD_Z2_BUFF_IDS);
  return z1 && z2 ? { effectiveDenom: denom, z1, z2 } : null;
}

/**
 * Build one raw-damage DPS buff row matching `lostark.bible` and LOA Logs' UI:
 * `denom = damageDealt - hyperAwakeningDamage - sum(skill.totalDamage where skill.special)`.
 * Fails closed (returns null) when `damageStats` or `skills` is missing/malformed,
 * when `denom <= 0`, when any buff numerator exceeds `denom` beyond tolerance, or
 * when Bard Z1/Z2 `buffedBy` breakdown is missing or overflows `denom`.
 * @param {object} damageStats
 * @param {Record<string, object> | object[]} skills
 * @param {{ includeBardZ?: boolean }} [options]
 * @returns {{ totalDmg: number, brandDmg: number, buffAtkDmg: number, identityDmg: number, bardZ?: { effectiveDenom: number, z1: { b1: number, b2: number, b3: number }, z2: { b1: number, b2: number, b3: number } } } | null}
 */
export function buildDpsRowFromDamageStats(damageStats, skills, { includeBardZ = false } = {}) {
  if (!damageStats || typeof damageStats !== "object") return null;

  const damageDealt = parseNonNegativeInt(damageStats.damageDealt);
  const hyperDamage = parseNonNegativeInt(damageStats.hyperAwakeningDamage ?? 0);
  const specialDamage = sumSpecialSkillDamage(skills);
  if (damageDealt === null || hyperDamage === null || specialDamage === null) return null;

  const denom = damageDealt - hyperDamage - specialDamage;
  if (!Number.isSafeInteger(denom) || denom <= 0) return null;

  const brandDmg = clampWithinTolerance(damageStats.debuffedBySupport, denom);
  const buffAtkDmg = clampWithinTolerance(damageStats.buffedBySupport, denom);
  const identityDmg = clampWithinTolerance(damageStats.buffedByIdentity, denom);
  if (brandDmg === null || buffAtkDmg === null || identityDmg === null) return null;

  const row = { totalDmg: denom, brandDmg, buffAtkDmg, identityDmg };
  if (!includeBardZ) return row;

  const bardZ = extractBardZFromDamageStats(damageStats, denom);
  return bardZ ? { ...row, bardZ } : null;
}

const SHARED_DEATH_WINDOW_MS = 5_000;

/**
 * Count one support's non-shared deaths across an encounter's player list.
 * When at least half of the players in the encounter (4-player or 8-player)
 * have a deathTime within a 5-second window containing the support's deathTime,
 * one scripted/shared death is subtracted while earlier deaths still count.
 * Returns `undefined` when death data is absent for the support.
 * @param {Array<{ name?: string, deaths?: unknown, deathTime?: unknown }>} players
 * @param {string} supportName
 * @returns {number | undefined}
 */
export function countSupportDeaths(players, supportName) {
  if (!Array.isArray(players) || players.length === 0) return undefined;
  const targetKey = normalizeText(supportName);
  if (!targetKey) return undefined;
  const target = players.find((player) => normalizeText(player?.name) === targetKey);
  if (!target) return undefined;

  const rawDeaths = parseNonNegativeInt(target.deaths);
  if (rawDeaths === null) return undefined;
  if (rawDeaths === 0) return 0;

  const targetTime = Number(target.deathTime);
  if (!Number.isFinite(targetTime) || targetTime <= 0 || players.length < 2) {
    return rawDeaths;
  }

  const deathTimes = [];
  for (const player of players) {
    const deaths = parseNonNegativeInt(player?.deaths);
    const time = Number(player?.deathTime);
    if (deaths !== null && deaths > 0 && Number.isFinite(time) && time > 0) {
      deathTimes.push(time);
    }
  }
  deathTimes.sort((a, b) => a - b);

  const sharedThreshold = Math.ceil(players.length / 2);
  let left = 0;
  for (let right = 0; right < deathTimes.length; right += 1) {
    while (deathTimes[right] - deathTimes[left] > SHARED_DEATH_WINDOW_MS) {
      left += 1;
    }
    const windowContainsTarget = deathTimes[left] <= targetTime && targetTime <= deathTimes[right];
    if (windowContainsTarget && (right - left + 1) >= sharedThreshold) {
      return Math.max(0, rawDeaths - 1);
    }
  }
  return rawDeaths;
}
