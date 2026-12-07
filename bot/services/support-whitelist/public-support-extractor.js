/**
 * services/support-whitelist/public-support-extractor.js
 * Pure extraction and pre-filtering of public `lostark.bible` raid clears for
 * Phase 2 support auto-whitelist. Mirrors Phase 1's denominator rule
 * (`damageDealt - hyperAwakeningDamage`), positive support-spec guard, Bard
 * Z1/Z2 1/2/3-bar extraction, and strict Lost Ark support-name validation.
 */

"use strict";

const { BIBLE_ORIGIN } = require("../bible-endpoint");

const MAX_DAMAGE_TOLERANCE = 1.000001;

// Lost Ark character names: NFC Unicode letters/marks with optional trailing
// digits, 2-20 codepoints. Rejects anonymous "#N" names, whitespace, markdown,
// mentions, and overlong strings before they can reach an approval embed.
const VALID_SUPPORT_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\p{N}]{1,19}$/u;
const ANONYMOUS_NAME_RE = /#\d+\s*$/;

const BARD_Z1_BUFF_IDS = Object.freeze(["211400", "211410", "211420"]);
const BARD_Z2_BUFF_IDS = Object.freeze(["214022", "214025", "214028"]);

const ELIGIBLE_RAID_MODES = Object.freeze(new Set([
  "armoche::hard",
  "kazeros::hard",
  "serca::hard",
  "serca::nightmare",
  "horizon::nightmare",
  "belgardin::hard",
  "belgardin::nightmare",
]));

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

const DIFFICULTY_ALIASES = Object.freeze({
  hard: "Hard",
  nightmare: "Nightmare",
  nm: "Nightmare",
  "level 3": "Nightmare",
  lv3: "Nightmare",
});

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePublicDifficulty(raw) {
  const key = normalizeText(raw);
  return Object.hasOwn(DIFFICULTY_ALIASES, key) ? DIFFICULTY_ALIASES[key] : "";
}

function normalizeGateLabel(rawGate) {
  const text = String(rawGate ?? "").trim().toUpperCase();
  if (/^G[1-9]\d*$/.test(text)) return text;
  if (/^[1-9]\d*$/.test(text)) return `G${text}`;
  return "";
}

/**
 * Compute the Lost Ark raid week key (`YYYY-MM-DD` of the Wednesday 10:00 UTC
 * weekly reset that owns `timestampMs`), matching LoaLogs `submitter.js`.
 * @param {number | Date} timestampMs
 * @returns {string}
 */
function computeRaidWeekKey(timestampMs) {
  const ms = timestampMs instanceof Date ? timestampMs.getTime() : Number(timestampMs);
  if (!Number.isFinite(ms)) return "";
  const now = new Date(ms);
  const day = now.getUTCDay();
  const daysSinceWed = (day + 4) % 7;
  const reset = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysSinceWed,
    10,
    0,
    0,
    0
  ));
  if (reset.getTime() > ms) {
    reset.setUTCDate(reset.getUTCDate() - 7);
  }
  return reset.toISOString().slice(0, 10);
}

/**
 * Validate a support character name from external Bible JSON before forwarding.
 * Fails closed on anonymous placeholders, whitespace, markdown/mention chars,
 * or non-character strings.
 * @param {unknown} rawName
 * @returns {string} NFC-normalized name if valid, else ""
 */
function validatePublicSupportName(rawName) {
  if (typeof rawName !== "string") return "";
  const normalized = rawName.trim().normalize("NFC");
  if (!normalized || ANONYMOUS_NAME_RE.test(normalized)) return "";
  return VALID_SUPPORT_NAME_RE.test(normalized) ? normalized : "";
}

function classifyPartyMemberRole(className, spec) {
  const classEntry = SUPPORT_SPECS_BY_CLASS[normalizeText(className)];
  if (!classEntry) return { role: "dps" };
  const specKey = normalizeText(spec);
  if (specKey && classEntry.specs.has(specKey)) {
    return { role: "support", canonicalClass: classEntry.canonicalClass };
  }
  if (specKey && KNOWN_DPS_SPECS_ON_SUPPORT_CLASSES.has(specKey)) {
    return { role: "dps" };
  }
  return { role: "ambiguous" };
}

function parseNonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

function clampWithinTolerance(rawDmg, denom) {
  const value = parseNonNegativeInt(rawDmg);
  if (value === null) return null;
  if (value > denom * MAX_DAMAGE_TOLERANCE) return null;
  return value > denom ? denom : value;
}

function extractBardZFromDamageStats(damageStats, denom) {
  const buffedBy = damageStats?.buffedBy;
  if (!buffedBy || typeof buffedBy !== "object") return null;

  const readGroup = (ids) => {
    const b1 = parseNonNegativeInt(buffedBy[ids[0]] ?? 0);
    const b2 = parseNonNegativeInt(buffedBy[ids[1]] ?? 0);
    const b3 = parseNonNegativeInt(buffedBy[ids[2]] ?? 0);
    if (b1 === null || b2 === null || b3 === null) return null;
    if (b1 + b2 + b3 > denom) return null;
    return { b1, b2, b3 };
  };

  const z1 = readGroup(BARD_Z1_BUFF_IDS);
  const z2 = readGroup(BARD_Z2_BUFF_IDS);
  if (!z1 || !z2) return null;
  return { effectiveDenom: denom, z1, z2 };
}

function buildDpsRowFromEntity(entity, { includeBardZ }) {
  const ds = entity?.damageStats;
  if (!ds || typeof ds !== "object") return null;

  const damageDealt = parseNonNegativeInt(ds.damageDealt);
  const hyperAwakeningDamage = parseNonNegativeInt(ds.hyperAwakeningDamage ?? 0);
  if (damageDealt === null || hyperAwakeningDamage === null) return null;
  const denom = damageDealt - hyperAwakeningDamage;
  if (!Number.isSafeInteger(denom) || denom <= 0) return null;

  const brandDmg = clampWithinTolerance(ds.debuffedBySupport ?? 0, denom);
  const buffAtkDmg = clampWithinTolerance(ds.buffedBySupport ?? 0, denom);
  const identityDmg = clampWithinTolerance(ds.buffedByIdentity ?? 0, denom);
  if (brandDmg === null || buffAtkDmg === null || identityDmg === null) return null;

  const row = {
    totalDmg: denom,
    brandDmg,
    buffAtkDmg,
    identityDmg,
  };
  if (includeBardZ) {
    const bardZ = extractBardZFromDamageStats(ds, denom);
    if (!bardZ) return null;
    row.bardZ = bardZ;
  }
  return row;
}

function parseLogTimestampMs(rawTimestamp) {
  if (typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)) {
    return rawTimestamp > 1e12 ? rawTimestamp : rawTimestamp * 1000;
  }
  if (typeof rawTimestamp === "string" && rawTimestamp.trim()) {
    const asNum = Number(rawTimestamp);
    if (Number.isFinite(asNum)) {
      return asNum > 1e12 ? asNum : asNum * 1000;
    }
    const parsed = Date.parse(rawTimestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Zero-cost pre-filter over Auto Sync `collected` entries from
 * `POST /api/character/logs` rows before making any `__data.json` requests.
 * @param {Array<{ logs?: object[] }>} collected
 * @param {{ weekResetStartMs: number, resolveRaidGate: Function }} options
 * @returns {{ weekKey: string, encounterIds: string[] }}
 */
function selectEligiblePublicEncounterIds(collected, { weekResetStartMs, resolveRaidGate }) {
  const weekKey = computeRaidWeekKey(weekResetStartMs);
  if (!weekKey || !Array.isArray(collected) || typeof resolveRaidGate !== "function") {
    return { weekKey, encounterIds: [] };
  }

  const seen = new Set();
  const encounterIds = [];
  for (const entry of collected) {
    for (const log of entry?.logs || []) {
      const id = String(log?.id || "").trim();
      if (!id || seen.has(id)) continue;
      if (log?.isBus === true) continue;

      const difficulty = normalizePublicDifficulty(log?.difficulty);
      if (!difficulty) continue;

      const gateInfo = resolveRaidGate(log?.boss);
      const gate = normalizeGateLabel(gateInfo?.gate);
      if (!gateInfo?.raidKey || !gate) continue;
      const modeKey = `${normalizeText(gateInfo.raidKey)}::${normalizeText(difficulty)}`;
      if (!ELIGIBLE_RAID_MODES.has(modeKey)) continue;

      const tsMs = parseLogTimestampMs(log?.timestamp);
      if (tsMs === null || computeRaidWeekKey(tsMs) !== weekKey) continue;

      seen.add(id);
      encounterIds.push(id);
    }
  }
  return { weekKey, encounterIds };
}

/**
 * Extract Phase 2 support auto-whitelist candidates from a hydrated Bible
 * `encounterInfo` object. Fails closed on non-clears, bus/duplicate/weird
 * flags, invalid party shapes, ambiguous support specs, or invalid support names.
 * @param {object} encounterInfo
 * @param {{ encounterId: string, resolveRaidGate: Function, origin?: string }} options
 * @returns {{ eligible: boolean, reason?: string, candidates: object[] }}
 */
function extractPublicSupportCandidates(
  encounterInfo,
  { encounterId, resolveRaidGate, origin = BIBLE_ORIGIN } = {}
) {
  if (!encounterInfo || typeof encounterInfo !== "object") {
    return { eligible: false, reason: "invalid_encounter", candidates: [] };
  }
  if (encounterInfo.isBus === true) {
    return { eligible: false, reason: "is_bus", candidates: [] };
  }
  if (encounterInfo.duplicate === true) {
    return { eligible: false, reason: "duplicate", candidates: [] };
  }
  if (encounterInfo.isWeird === true) {
    return { eligible: false, reason: "is_weird", candidates: [] };
  }

  const encounter = encounterInfo.encounter;
  const misc = encounter?.encounterDamageStats?.misc;
  if (misc?.raidClear !== true) {
    return { eligible: false, reason: "not_cleared", candidates: [] };
  }

  const difficulty = normalizePublicDifficulty(encounter?.difficulty);
  const gateInfo = typeof resolveRaidGate === "function"
    ? resolveRaidGate(encounter?.currentBossName)
    : null;
  const gate = normalizeGateLabel(gateInfo?.gate);
  if (!difficulty || !gateInfo?.raidKey || !gate) {
    return { eligible: false, reason: "ineligible_raid", candidates: [] };
  }
  const modeKey = `${normalizeText(gateInfo.raidKey)}::${normalizeText(difficulty)}`;
  if (!ELIGIBLE_RAID_MODES.has(modeKey)) {
    return { eligible: false, reason: "ineligible_raid_mode", candidates: [] };
  }

  const entityList = Array.isArray(encounter?.entityList) ? encounter.entityList : [];
  const partyInfo = misc?.partyInfo;
  if (!partyInfo || typeof partyInfo !== "object") {
    return { eligible: false, reason: "missing_party_info", candidates: [] };
  }

  const entityByName = new Map();
  for (const entity of entityList) {
    const name = String(entity?.name || "").trim();
    if (name && !entityByName.has(name)) {
      entityByName.set(name, entity);
    }
  }

  const id = String(encounterId || "").trim();
  const logsUrl = id ? `${origin}/logs/${encodeURIComponent(id)}` : "";
  const candidates = [];

  for (const memberNames of Object.values(partyInfo)) {
    if (!Array.isArray(memberNames) || memberNames.length !== 4) continue;
    const partyEntities = memberNames
      .map((name) => entityByName.get(String(name || "").trim()))
      .filter(Boolean);
    if (partyEntities.length !== 4) continue;

    const supports = [];
    const dpsEntities = [];
    let hasAmbiguous = false;
    for (const member of partyEntities) {
      const classified = classifyPartyMemberRole(member.class, member.spec);
      if (classified.role === "support") {
        supports.push({ member, canonicalClass: classified.canonicalClass });
      } else if (classified.role === "dps") {
        dpsEntities.push(member);
      } else {
        hasAmbiguous = true;
        break;
      }
    }
    if (hasAmbiguous || supports.length !== 1 || dpsEntities.length !== 3) continue;

    const { member: supportEntity, canonicalClass } = supports[0];
    const supportName = validatePublicSupportName(supportEntity.name);
    if (!supportName) continue;

    const isBard = canonicalClass === "Bard";
    const dpsRows = [];
    let validPartyMetrics = true;
    for (const dpsEntity of dpsEntities) {
      const row = buildDpsRowFromEntity(dpsEntity, { includeBardZ: isBard });
      if (!row) {
        validPartyMetrics = false;
        break;
      }
      dpsRows.push(row);
    }
    if (!validPartyMetrics || dpsRows.length !== 3) continue;

    candidates.push({
      raidKey: gateInfo.raidKey,
      difficulty,
      gate,
      isBus: false,
      logsUrl,
      support: {
        name: supportName,
        className: canonicalClass,
        spec: String(supportEntity.spec || "").trim(),
        isSupportSpec: true,
      },
      dpsRows,
    });
  }

  return {
    eligible: true,
    candidates,
  };
}

module.exports = {
  BARD_Z1_BUFF_IDS,
  BARD_Z2_BUFF_IDS,
  ELIGIBLE_RAID_MODES,
  SUPPORT_SPECS_BY_CLASS,
  VALID_SUPPORT_NAME_RE,
  computeRaidWeekKey,
  normalizePublicDifficulty,
  validatePublicSupportName,
  selectEligiblePublicEncounterIds,
  extractPublicSupportCandidates,
};
