/**
 * web/js/sync/support-whitelist-shared.js
 * Pure ES module shared between the browser Local Reader (`web/js/sync/support-buff-query.js`)
 * and the Node public extractor (`bot/services/support-whitelist/public-support-extractor.js`).
 * Holds the single source of truth for eligible endgame raid modes, support/DPS
 * spec classification, anonymous name detection, and Bard Z1/Z2 damage_stats parsing.
 */

"use strict";

// LOA Logs buffedBy IDs for Bard's two separate identity columns:
// Z1 = Serenade of Courage (5%/10%/15%), Z2 = Major Chord (1/2/3 bar).
export const BARD_Z1_BUFF_IDS = Object.freeze(["211400", "211410", "211420"]);
export const BARD_Z2_BUFF_IDS = Object.freeze(["214022", "214025", "214028"]);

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
export const SUPPORT_SPECS_BY_CLASS = Object.freeze({
  bard: Object.freeze({ canonicalClass: "Bard", specs: new Set(["desperate salvation"]) }),
  paladin: Object.freeze({ canonicalClass: "Paladin", specs: new Set(["blessed aura"]) }),
  artist: Object.freeze({ canonicalClass: "Artist", specs: new Set(["full bloom"]) }),
  valkyrie: Object.freeze({ canonicalClass: "Valkyrie", specs: new Set(["liberator"]) }),
});

export const KNOWN_DPS_SPECS_ON_SUPPORT_CLASSES = Object.freeze(new Set([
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

/**
 * Extract Bard Z1 (Serenade of Courage 1/2/3 bar) and Z2 (Major Chord 1/2/3 bar)
 * raw damage totals from a `damageStats` object against a known positive denominator.
 * Fails closed (returns null) when `buffedBy` is absent or any tier group exceeds `denom`.
 * @param {object} damageStats
 * @param {number} denom
 * @returns {{ effectiveDenom: number, z1: { b1: number, b2: number, b3: number }, z2: { b1: number, b2: number, b3: number } } | null}
 */
export function extractBardZFromDamageStats(damageStats, denom) {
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
 * Compute `effectiveDenom = damageDealt - hyperAwakeningDamage` from a parsed
 * entity `damageStats` object and extract Bard Z1/Z2 tier damage totals.
 * @param {object} damageStats
 * @returns {{ effectiveDenom: number, z1: { b1: number, b2: number, b3: number }, z2: { b1: number, b2: number, b3: number } } | null}
 */
export function extractBardZBreakdownFromDamageStats(damageStats) {
  if (!damageStats || typeof damageStats !== "object") return null;
  const damageDealt = parseNonNegativeInt(damageStats.damageDealt);
  const hyperDamage = parseNonNegativeInt(damageStats.hyperAwakeningDamage ?? 0);
  if (damageDealt === null || hyperDamage === null) return null;
  return extractBardZFromDamageStats(damageStats, damageDealt - hyperDamage);
}
