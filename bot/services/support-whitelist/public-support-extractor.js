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
  "kazeros::hard",
  "serca::hard",
  "serca::nightmare",
  "horizon::nightmare",
  "belgardin::normal",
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
  normal: "Normal",
  hard: "Hard",
  nightmare: "Nightmare",
  nm: "Nightmare",
  "level 3": "Nightmare",
  lv3: "Nightmare",
});

// Ordered fail-closed encounter gates evaluated before reading party entities.
const ENCOUNTER_REJECTION_RULES = Object.freeze([
  { reason: "invalid_encounter", fails: (info) => !info || typeof info !== "object" },
  { reason: "is_bus", fails: (info) => info.isBus === true },
  { reason: "duplicate", fails: (info) => info.duplicate === true },
  { reason: "is_weird", fails: (info) => info.isWeird === true },
  { reason: "not_cleared", fails: (info) => info.encounter?.encounterDamageStats?.misc?.raidClear !== true },
]);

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
  return /^[1-9]\d*$/.test(text) ? `G${text}` : "";
}

function resolveEligibleRaidGate(boss, rawDifficulty, resolveRaidGate) {
  const difficulty = normalizePublicDifficulty(rawDifficulty);
  const gateInfo = typeof resolveRaidGate === "function" ? resolveRaidGate(boss) : null;
  const gate = normalizeGateLabel(gateInfo?.gate);
  if (!difficulty || !gateInfo?.raidKey || !gate) {
    return { ok: false, reason: "ineligible_raid" };
  }
  const modeKey = `${normalizeText(gateInfo.raidKey)}::${normalizeText(difficulty)}`;
  if (!ELIGIBLE_RAID_MODES.has(modeKey)) {
    return { ok: false, reason: "ineligible_raid_mode" };
  }
  return { ok: true, raidKey: gateInfo.raidKey, difficulty, gate };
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

function parseNonNegativeInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function clampWithinTolerance(rawDmg, denom) {
  const value = parseNonNegativeInt(rawDmg);
  if (value === null || value > denom * MAX_DAMAGE_TOLERANCE) return null;
  return value > denom ? denom : value;
}

function extractBardZFromDamageStats(damageStats, denom) {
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

  const row = { totalDmg: denom, brandDmg, buffAtkDmg, identityDmg };
  if (!includeBardZ) return row;

  const bardZ = extractBardZFromDamageStats(ds, denom);
  return bardZ ? { ...row, bardZ } : null;
}

function parseLogTimestampMs(rawTimestamp) {
  if (rawTimestamp instanceof Date) {
    const ms = rawTimestamp.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof rawTimestamp === "number") {
    if (!Number.isFinite(rawTimestamp) || rawTimestamp <= 0) return null;
    return rawTimestamp > 1e12 ? rawTimestamp : rawTimestamp * 1000;
  }
  if (typeof rawTimestamp !== "string") return null;
  const trimmed = rawTimestamp.trim();
  if (!trimmed) return null;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum > 0) {
    return asNum > 1e12 ? asNum : asNum * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function extractCandidateFromParty(memberNames, entityByName, { raidKey, difficulty, gate, logsUrl, clearedAtMs }) {
  if (!Array.isArray(memberNames) || memberNames.length !== 4) return null;
  const uniqueNames = [...new Set(memberNames.map((name) => String(name || "").trim()).filter(Boolean))];
  if (uniqueNames.length !== 4) return null;
  const partyEntities = uniqueNames
    .map((name) => entityByName.get(name))
    .filter(Boolean);
  if (partyEntities.length !== 4) return null;

  const supports = [];
  const dpsEntities = [];
  for (const member of partyEntities) {
    const classified = classifyPartyMemberRole(member.class, member.spec);
    if (classified.role === "ambiguous") return null;
    if (classified.role === "support") {
      supports.push({ member, canonicalClass: classified.canonicalClass });
    } else {
      dpsEntities.push(member);
    }
  }
  if (supports.length !== 1 || dpsEntities.length !== 3) return null;

  const { member: supportEntity, canonicalClass } = supports[0];
  const supportName = validatePublicSupportName(supportEntity.name);
  if (!supportName) return null;

  const includeBardZ = canonicalClass === "Bard";
  const dpsRows = dpsEntities.map((dps) => buildDpsRowFromEntity(dps, { includeBardZ }));
  if (dpsRows.some((row) => row === null)) return null;

  return {
    raidKey,
    difficulty,
    gate,
    isBus: false,
    logsUrl,
    ...(clearedAtMs ? { clearedAtMs } : {}),
    support: {
      name: supportName,
      className: canonicalClass,
      spec: String(supportEntity.spec || "").trim(),
      isSupportSpec: true,
    },
    dpsRows,
  };
}

// Shared pre-filter over /api/character/logs rows: dedupes IDs, skips bus and
// ineligible raids, parses timestamps, and delegates window acceptance to `accept`.
function collectEligiblePublicLogs(collected, { resolveRaidGate, accept }) {
  const seen = new Set();
  const matched = [];
  const encounterTimestamps = {};
  for (const entry of collected) {
    for (const log of entry?.logs || []) {
      const id = String(log?.id || "").trim();
      if (!id || seen.has(id) || log?.isBus === true) continue;
      if (!resolveEligibleRaidGate(log?.boss, log?.difficulty, resolveRaidGate).ok) continue;

      const tsMs = parseLogTimestampMs(log?.timestamp);
      if (tsMs === null) continue;
      const accepted = accept(id, tsMs);
      if (accepted === null) continue;

      seen.add(id);
      matched.push(accepted);
      encounterTimestamps[id] = tsMs;
    }
  }
  return { matched, encounterTimestamps };
}

/**
 * Zero-cost pre-filter over Auto Sync `collected` entries from
 * `POST /api/character/logs` rows before making any `__data.json` requests.
 * @param {Array<{ logs?: object[] }>} collected
 * @param {{ weekResetStartMs: number, resolveRaidGate: Function }} options
 * @returns {{ weekKey: string, encounterIds: string[], encounterTimestamps: Record<string, number> }}
 */
function selectEligiblePublicEncounterIds(collected, { weekResetStartMs, resolveRaidGate }) {
  const weekKey = computeRaidWeekKey(weekResetStartMs);
  if (!weekKey || !Array.isArray(collected) || typeof resolveRaidGate !== "function") {
    return { weekKey, encounterIds: [], encounterTimestamps: {} };
  }
  const { matched: encounterIds, encounterTimestamps } = collectEligiblePublicLogs(collected, {
    resolveRaidGate,
    accept: (id, tsMs) => (computeRaidWeekKey(tsMs) === weekKey ? id : null),
  });
  return { weekKey, encounterIds, encounterTimestamps };
}

const DEFAULT_LOOKBACK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Select eligible public encounters strictly older than the current raid week
 * and within the rolling 30-day lookback window, tagging each encounter with
 * its own raid week key so LoaLogs groups historical gates by their clear week.
 * @param {Array<{ logs?: object[] }>} collected
 * @param {{ weekResetStartMs: number, lookbackWindowMs?: number, nowMs?: number, resolveRaidGate: Function }} options
 * @returns {{ currentWeekKey: string, encounters: Array<{ encounterId: string, weekKey: string }>, encounterTimestamps: Record<string, number> }}
 */
function selectHistoricalPublicEncounters(
  collected,
  {
    weekResetStartMs,
    lookbackWindowMs = DEFAULT_LOOKBACK_WINDOW_MS,
    nowMs = Date.now(),
    resolveRaidGate,
  }
) {
  const currentWeekKey = computeRaidWeekKey(weekResetStartMs);
  if (!currentWeekKey || !Array.isArray(collected) || typeof resolveRaidGate !== "function") {
    return { currentWeekKey, encounters: [], encounterTimestamps: {} };
  }
  const cutoffMs = nowMs - lookbackWindowMs;
  const { matched: encounters, encounterTimestamps } = collectEligiblePublicLogs(collected, {
    resolveRaidGate,
    accept: (id, tsMs) => {
      if (tsMs >= weekResetStartMs || tsMs < cutoffMs) return null;
      const logWeekKey = computeRaidWeekKey(tsMs);
      return logWeekKey && logWeekKey !== currentWeekKey ? { encounterId: id, weekKey: logWeekKey } : null;
    },
  });
  return { currentWeekKey, encounters, encounterTimestamps };
}

/**
 * Extract Phase 2 support auto-whitelist candidates from a hydrated Bible
 * `encounterInfo` object. Fails closed on non-clears, bus/duplicate/weird
 * flags, invalid party shapes, ambiguous support specs, or invalid support names.
 * @param {object} encounterInfo
 * @param {{ encounterId: string, resolveRaidGate: Function, origin?: string, clearedAtMs?: number|null }} options
 * @returns {{ eligible: boolean, reason?: string, candidates: object[] }}
 */
function extractPublicSupportCandidates(
  encounterInfo,
  { encounterId, resolveRaidGate, origin = BIBLE_ORIGIN, clearedAtMs = null } = {}
) {
  const rejection = ENCOUNTER_REJECTION_RULES.find((rule) => rule.fails(encounterInfo));
  if (rejection) {
    return { eligible: false, reason: rejection.reason, candidates: [] };
  }

  const encounter = encounterInfo.encounter;
  const raidGate = resolveEligibleRaidGate(
    encounter?.currentBossName,
    encounter?.difficulty,
    resolveRaidGate
  );
  if (!raidGate.ok) {
    return { eligible: false, reason: raidGate.reason, candidates: [] };
  }

  const partyInfo = encounter?.encounterDamageStats?.misc?.partyInfo;
  if (!partyInfo || typeof partyInfo !== "object") {
    return { eligible: false, reason: "missing_party_info", candidates: [] };
  }

  const entityList = Array.isArray(encounter?.entityList) ? encounter.entityList : [];
  const entityByName = new Map();
  for (const entity of entityList) {
    if (entity?.entityType && entity.entityType !== "PLAYER") continue;
    const name = String(entity?.name || "").trim();
    if (name && !entityByName.has(name)) entityByName.set(name, entity);
  }

  const id = String(encounterId || "").trim();
  const resolvedClearedAtMs = parseLogTimestampMs(clearedAtMs)
    ?? parseLogTimestampMs(encounter?.lastCombatPacket)
    ?? parseLogTimestampMs(encounter?.fightStart)
    ?? parseLogTimestampMs(encounterInfo?.createdAt);
  const meta = {
    raidKey: raidGate.raidKey,
    difficulty: raidGate.difficulty,
    gate: raidGate.gate,
    logsUrl: id ? `${origin}/logs/${encodeURIComponent(id)}` : "",
    clearedAtMs: resolvedClearedAtMs,
  };
  const candidates = Object.values(partyInfo)
    .map((memberNames) => extractCandidateFromParty(memberNames, entityByName, meta))
    .filter(Boolean);

  return { eligible: true, candidates };
}

module.exports = {
  DEFAULT_LOOKBACK_WINDOW_MS,
  computeRaidWeekKey,
  validatePublicSupportName,
  selectEligiblePublicEncounterIds,
  selectHistoricalPublicEncounters,
  extractPublicSupportCandidates,
};
