// Client-side SQLite reader for support auto-whitelist candidates.
// Reads LOA Logs entity buff fractions and encounter.misc partyInfo from a
// checkpointed encounters.db, decoding damage_stats blobs only for Bard Z1/Z2 rows.

"use strict";

import { listColumns, quoteIdent } from "./sqlite-schema.js";

const DEFAULT_ENCOUNTER_LIMIT = 256;
const ID_CHUNK_SIZE = 100;
const MAX_FRACTION_TOLERANCE = 1.000001;
const ANONYMOUS_NAME_PATTERN = /#\d+\s*$/;

// LOA Logs buffedBy IDs for Bard's two separate identity columns:
// Z1 = Serenade of Courage (5%/10%/15%), Z2 = Major Chord (1/2/3 bar).
const BARD_Z1_BUFF_IDS = Object.freeze(["211400", "211410", "211420"]);
const BARD_Z2_BUFF_IDS = Object.freeze(["214022", "214025", "214028"]);

// Normal is listed for Belgardin Normal only; ELIGIBLE_RAID_MODES drops other
// raids' Normal clears after the read.
const ELIGIBLE_DIFFICULTY_SQL_VALUES = Object.freeze([
  "normal",
  "hard",
  "nightmare",
  "nm",
  "level 3",
  "lv3",
]);

const ELIGIBLE_RAID_MODES = Object.freeze(new Set([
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

const REQUIRED_ENTITY_COLUMNS = Object.freeze([
  "encounter_id",
  "name",
  "class",
  "spec",
  "entity_type",
  "dps",
  "support_ap",
  "support_brand",
  "support_identity",
]);

function pickColumn(cols, names) {
  return names.find((name) => cols.has(name)) || null;
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function quoteSqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Check whether already-loaded preview rows contain at least one cleared
 * encounter in an eligible endgame support-whitelist raid mode.
 * @param {Array<Array<unknown>>} rows - `[boss, difficulty, cleared, ...]` tuples
 * @param {(boss: string, difficulty: string) => { raidKey: string, difficulty: string } | null} resolveRaidGate
 * @returns {boolean}
 */
export function hasEligibleSupportPreviewRow(rows, resolveRaidGate) {
  if (!Array.isArray(rows) || rows.length === 0 || typeof resolveRaidGate !== "function") {
    return false;
  }
  for (const row of rows) {
    const cleared = row?.[2];
    if (cleared !== 1 && cleared !== true) continue;
    const resolved = resolveRaidGate(String(row?.[0] || ""), String(row?.[1] || ""));
    if (!resolved) continue;
    const key = `${normalizeText(resolved.raidKey)}::${normalizeText(resolved.difficulty)}`;
    if (ELIGIBLE_RAID_MODES.has(key)) return true;
  }
  return false;
}

function isValidFraction(value) {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_FRACTION_TOLERANCE;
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

/**
 * Resolve whether this encounters.db has the required entity, encounter, and
 * preview columns for support buff extraction.
 * @param {{ entityCols: Set<string>, encounterCols: Set<string>, previewCols: Set<string> }} schemas
 * @returns {{ supported: true, encounterSource: object, hasIsDead: boolean } | { supported: false, reason: string }}
 */
function resolveSupportBuffSchema({ entityCols, encounterCols, previewCols }) {
  for (const col of REQUIRED_ENTITY_COLUMNS) {
    if (!entityCols?.has(col)) {
      return { supported: false, reason: `missing_entity_column:${col}` };
    }
  }
  if (!encounterCols?.has("id") || !encounterCols?.has("misc")) {
    return { supported: false, reason: "missing_encounter_misc" };
  }

  const previewSource = buildEncounterSourceConfig("encounter_preview", previewCols);
  const encounterSource = previewSource || buildEncounterSourceConfig("encounter", encounterCols);
  if (!encounterSource) {
    return { supported: false, reason: "missing_encounter_list_columns" };
  }
  return {
    supported: true,
    encounterSource,
    hasIsDead: Boolean(entityCols.has("is_dead")),
    hasDamageStats: Boolean(entityCols.has("damage_stats")),
  };
}

function buildEncounterSourceConfig(table, cols) {
  if (!cols || cols.size === 0) return null;
  const idCol = pickColumn(cols, ["id"]);
  const bossCol = pickColumn(cols, ["current_boss", "current_boss_name"]);
  const tsCol = pickColumn(cols, ["fight_start", "last_combat_packet"]);
  const diffCol = pickColumn(cols, ["difficulty"]);
  const clearedCol = pickColumn(cols, ["cleared"]);
  if (!idCol || !bossCol || !tsCol || !diffCol || !clearedCol) return null;
  return { table, idCol, bossCol, tsCol, diffCol, clearedCol };
}

/**
 * Build SQL selecting cleared Normal/Hard/Nightmare encounter ids within the week
 * (Normal only for Belgardin; the raid-mode check drops the rest).
 * @param {{ tableSql: string, idSql: string, bossSql: string, tsSql: string, diffSql: string, clearedSql: string, limit?: number }} params
 * @returns {string}
 */
function buildEligibleEncounterIdsSql({
  tableSql,
  idSql,
  bossSql,
  tsSql,
  diffSql,
  clearedSql,
  limit = DEFAULT_ENCOUNTER_LIMIT,
}) {
  const safeLimit = Math.max(1, Math.min(512, Math.trunc(Number(limit) || DEFAULT_ENCOUNTER_LIMIT)));
  const diffList = ELIGIBLE_DIFFICULTY_SQL_VALUES.map((value) => `'${value}'`).join(", ");
  return `
    SELECT ${idSql} AS id,
           ${bossSql} AS boss,
           COALESCE(${diffSql}, '') AS difficulty,
           ${tsSql} AS fight_start
    FROM ${tableSql}
    WHERE ${tsSql} >= ?
      AND ${clearedSql} = 1
      AND ${bossSql} IS NOT NULL
      AND ${bossSql} != ''
      AND LOWER(TRIM(COALESCE(${diffSql}, ''))) IN (${diffList})
    ORDER BY ${tsSql} DESC
    LIMIT ${safeLimit};
  `;
}

function parsePartyLists(miscJson) {
  if (!miscJson || typeof miscJson !== "string") return [];
  let parsed;
  try {
    parsed = JSON.parse(miscJson);
  } catch {
    return [];
  }
  const partyInfo = parsed?.partyInfo;
  if (!partyInfo || typeof partyInfo !== "object" || Array.isArray(partyInfo)) return [];
  return Object.values(partyInfo).filter(Array.isArray);
}

/**
 * Extract qualifying support candidates from one cleared encounter's
 * encounter.misc JSON and entity player rows.
 * @param {{
 *   encounterId: number | string,
 *   raidKey: string,
 *   difficulty: string,
 *   gate: string,
 *   clearedAtMs: number,
 *   miscJson: string,
 *   entities: Array<{
 *     name: string,
 *     className: string,
 *     spec: string,
 *     isDead?: number | boolean,
 *     dps: number,
 *     supportAp: number,
 *     supportBrand: number,
 *     supportIdentity: number,
 *   }>
 * }} encounter
 * @returns {Array<object>}
 */
export function extractSupportCandidatesFromEncounter(encounter, { includeDpsNames = false } = {}) {
  const raidKey = normalizeText(encounter?.raidKey);
  const difficulty = normalizeText(encounter?.difficulty);
  const gate = String(encounter?.gate || "").trim().toUpperCase();
  if (!ELIGIBLE_RAID_MODES.has(`${raidKey}::${difficulty}`) || !gate) return [];

  const parties = parsePartyLists(encounter?.miscJson);
  if (parties.length === 0) return [];

  const entityByName = new Map();
  for (const row of encounter?.entities || []) {
    const key = normalizeText(row?.name);
    if (key && !entityByName.has(key)) entityByName.set(key, row);
  }

  const candidates = [];
  for (const memberNames of parties) {
    if (memberNames.length !== 4) continue;
    const uniqueKeys = new Set();
    const members = [];
    let complete = true;
    for (const rawName of memberNames) {
      const key = normalizeText(rawName);
      if (!key || uniqueKeys.has(key)) {
        complete = false;
        break;
      }
      const entity = entityByName.get(key);
      if (!entity) {
        complete = false;
        break;
      }
      uniqueKeys.add(key);
      members.push(entity);
    }
    if (!complete) continue;

    const supports = [];
    const dpsMembers = [];
    let hasAmbiguous = false;
    for (const member of members) {
      const classified = classifyPartyMemberRole(member.className, member.spec);
      if (classified.role === "ambiguous") {
        hasAmbiguous = true;
        break;
      }
      if (classified.role === "support") {
        supports.push({ member, canonicalClass: classified.canonicalClass });
      } else {
        dpsMembers.push(member);
      }
    }
    if (hasAmbiguous || supports.length !== 1 || dpsMembers.length !== 3) continue;

    const supportName = String(supports[0].member.name || "").trim();
    if (!supportName || ANONYMOUS_NAME_PATTERN.test(supportName)) continue;

    const dpsRows = [];
    let validDps = true;
    for (const dpsMember of dpsMembers) {
      const dps = Number(dpsMember.dps);
      if (
        !Number.isFinite(dps)
        || dps <= 0
        || !isValidFraction(dpsMember.supportBrand)
        || !isValidFraction(dpsMember.supportAp)
        || !isValidFraction(dpsMember.supportIdentity)
      ) {
        validDps = false;
        break;
      }
      dpsRows.push({
        dps,
        brandFraction: dpsMember.supportBrand,
        buffAtkFraction: dpsMember.supportAp,
        identityFraction: dpsMember.supportIdentity,
        ...(dpsMember.bardZ ? { bardZ: dpsMember.bardZ } : {}),
      });
    }
    if (!validDps) continue;

    candidates.push({
      encounterId: encounter.encounterId,
      raidKey,
      difficulty,
      gate,
      clearedAtMs: Number(encounter.clearedAtMs) || 0,
      support: {
        name: supportName,
        className: supports[0].canonicalClass,
        spec: String(supports[0].member.spec || "").trim(),
      },
      dpsRows,
      ...(includeDpsNames && supports[0].canonicalClass === "Bard"
        ? {
            _dpsNames: dpsMembers.map((member) => normalizeText(member.name)),
            _dpsRawNames: dpsMembers.map((member) => String(member.name || "")),
          }
        : {}),
    });
  }

  return candidates;
}

function readNonNegativeInt(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

/**
 * Extract Bard Z1 (Serenade of Courage 1/2/3 bar) and Z2 (Major Chord 1/2/3 bar)
 * raw damage totals and denominator (damageDealt - hyperAwakeningDamage) from
 * a parsed entity.damage_stats object.
 * @param {object} damageStats
 * @returns {{ effectiveDenom: number, z1: { b1: number, b2: number, b3: number }, z2: { b1: number, b2: number, b3: number } } | null}
 */
function extractBardZBreakdownFromDamageStats(damageStats) {
  if (!damageStats || typeof damageStats !== "object") return null;
  const damageDealt = readNonNegativeInt(damageStats.damageDealt);
  const hyperDamage = readNonNegativeInt(damageStats.hyperAwakeningDamage ?? 0);
  if (damageDealt === null || hyperDamage === null) return null;
  const effectiveDenom = damageDealt - hyperDamage;
  if (!Number.isSafeInteger(effectiveDenom) || effectiveDenom <= 0) return null;

  const buffedBy = damageStats.buffedBy && typeof damageStats.buffedBy === "object"
    ? damageStats.buffedBy
    : {};
  const z1 = {
    b1: readNonNegativeInt(buffedBy[BARD_Z1_BUFF_IDS[0]] ?? 0),
    b2: readNonNegativeInt(buffedBy[BARD_Z1_BUFF_IDS[1]] ?? 0),
    b3: readNonNegativeInt(buffedBy[BARD_Z1_BUFF_IDS[2]] ?? 0),
  };
  const z2 = {
    b1: readNonNegativeInt(buffedBy[BARD_Z2_BUFF_IDS[0]] ?? 0),
    b2: readNonNegativeInt(buffedBy[BARD_Z2_BUFF_IDS[1]] ?? 0),
    b3: readNonNegativeInt(buffedBy[BARD_Z2_BUFF_IDS[2]] ?? 0),
  };
  if (
    z1.b1 === null || z1.b2 === null || z1.b3 === null
    || z2.b1 === null || z2.b2 === null || z2.b3 === null
    || z1.b1 + z1.b2 + z1.b3 > effectiveDenom
    || z2.b1 + z2.b2 + z2.b3 > effectiveDenom
  ) {
    return null;
  }
  return { effectiveDenom, z1, z2 };
}

async function decodeDamageStatsJson(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength === 0) return null;
  const isGzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  try {
    if (isGzip) {
      if (typeof globalThis.DecompressionStream !== "function") return null;
      const stream = new globalThis.Blob([bytes]).stream().pipeThrough(
        new globalThis.DecompressionStream("gzip"),
      );
      const text = await new globalThis.Response(stream).text();
      return JSON.parse(text);
    }
    return JSON.parse(new globalThis.TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function enrichBardCandidatesWithDamageStats(sqlite3, db, candidates, hasDamageStats) {
  const bardCandidates = candidates.filter((candidate) => candidate.support?.className === "Bard");
  if (bardCandidates.length === 0) return candidates;
  if (!hasDamageStats) {
    return candidates.filter((candidate) => candidate.support?.className !== "Bard");
  }

  const neededNamesByEnc = new Map();
  const rawNamesByEnc = new Map();
  for (const candidate of bardCandidates) {
    if (!neededNamesByEnc.has(candidate.encounterId)) {
      neededNamesByEnc.set(candidate.encounterId, new Set());
      rawNamesByEnc.set(candidate.encounterId, new Set());
    }
    const nameSet = neededNamesByEnc.get(candidate.encounterId);
    for (const key of candidate._dpsNames || []) nameSet.add(key);
    const rawSet = rawNamesByEnc.get(candidate.encounterId);
    for (const rawName of candidate._dpsRawNames || []) {
      if (rawName) rawSet.add(rawName);
    }
  }

  const rawBlobByKey = new Map();
  const bardEncIds = [...neededNamesByEnc.keys()];
  for (const batch of chunkIds(bardEncIds)) {
    const batchRawNames = new Set();
    for (const encId of batch) {
      for (const rawName of rawNamesByEnc.get(encId) || []) {
        batchRawNames.add(rawName);
      }
    }
    if (batchRawNames.size === 0) continue;

    const inClause = batch.join(", ");
    const nameInClause = [...batchRawNames].map(quoteSqlString).join(", ");
    await sqlite3.exec(
      db,
      `SELECT "encounter_id", "name", "damage_stats"
       FROM "entity"
       WHERE "encounter_id" IN (${inClause})
         AND "entity_type" = 'PLAYER'
         AND "name" IN (${nameInClause});`,
      (row) => {
        const encId = Number(row[0]);
        const nameKey = normalizeText(row[1]);
        if (!neededNamesByEnc.get(encId)?.has(nameKey)) return;
        rawBlobByKey.set(`${encId}::${nameKey}`, row[2]);
      },
    );
  }

  const parsedCache = new Map();
  async function getBardZ(encId, nameKey) {
    const cacheKey = `${encId}::${nameKey}`;
    if (parsedCache.has(cacheKey)) return parsedCache.get(cacheKey);
    const decoded = await decodeDamageStatsJson(rawBlobByKey.get(cacheKey));
    const breakdown = extractBardZBreakdownFromDamageStats(decoded);
    parsedCache.set(cacheKey, breakdown);
    return breakdown;
  }

  const finalCandidates = [];
  for (const candidate of candidates) {
    if (candidate.support?.className !== "Bard") {
      finalCandidates.push(candidate);
      continue;
    }
    const dpsNames = candidate._dpsNames || [];
    if (dpsNames.length !== candidate.dpsRows.length) continue;
    const breakdowns = await Promise.all(
      dpsNames.map((nameKey) => getBardZ(candidate.encounterId, nameKey)),
    );
    if (breakdowns.some((entry) => !entry)) continue;
    const enrichedRows = candidate.dpsRows.map((row, idx) => ({
      ...row,
      bardZ: breakdowns[idx],
    }));
    const { _dpsNames, _dpsRawNames, ...cleanCandidate } = candidate;
    finalCandidates.push({ ...cleanCandidate, dpsRows: enrichedRows });
  }
  return finalCandidates;
}

function chunkIds(ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
  }
  return chunks;
}

/**
 * Query a checkpointed LOA Logs SQLite database for eligible endgame
 * support candidates from the active raid week.
 * @param {object} sqlite3 - wa-sqlite API instance
 * @param {number} db - open database handle
 * @param {{
 *   currentWeekStartMs: number,
 *   resolveRaidGate: (boss: string, difficulty: string) => { raidKey: string, difficulty: string, gate: string } | null,
 *   limit?: number,
 * }} options
 * @returns {Promise<{ supported: boolean, reason?: string, candidates: Array<object> }>}
 */
export async function querySupportBuffCandidates(
  sqlite3,
  db,
  { currentWeekStartMs, resolveRaidGate, limit = DEFAULT_ENCOUNTER_LIMIT, preloadedColumns = null },
) {
  if (typeof resolveRaidGate !== "function") {
    throw new Error("resolveRaidGate callback is required.");
  }
  const weekFloor = Math.trunc(Number(currentWeekStartMs) || 0);

  const [entityCols, encounterCols, previewCols] = await Promise.all([
    preloadedColumns?.entityCols || listColumns(sqlite3, db, "entity"),
    preloadedColumns?.encounterCols || listColumns(sqlite3, db, "encounter"),
    preloadedColumns?.previewCols || listColumns(sqlite3, db, "encounter_preview"),
  ]);

  const schema = resolveSupportBuffSchema({ entityCols, encounterCols, previewCols });
  if (!schema.supported) {
    return { supported: false, reason: schema.reason, candidates: [] };
  }

  const src = schema.encounterSource;
  const listSql = buildEligibleEncounterIdsSql({
    tableSql: quoteIdent(src.table),
    idSql: quoteIdent(src.idCol),
    bossSql: quoteIdent(src.bossCol),
    tsSql: quoteIdent(src.tsCol),
    diffSql: quoteIdent(src.diffCol),
    clearedSql: quoteIdent(src.clearedCol),
    limit,
  });

  const eligibleEncounters = [];
  await sqlite3.exec(db, listSql.replace("?", String(weekFloor)), (row) => {
    const id = Number(row[0]);
    if (!Number.isSafeInteger(id) || id < 0) return;
    const boss = String(row[1] || "");
    const rawDifficulty = String(row[2] || "");
    const clearedAtMs = Number(row[3]) || 0;
    const resolved = resolveRaidGate(boss, rawDifficulty);
    if (!resolved) return;
    const key = `${normalizeText(resolved.raidKey)}::${normalizeText(resolved.difficulty)}`;
    if (!ELIGIBLE_RAID_MODES.has(key)) return;
    eligibleEncounters.push({
      id,
      raidKey: normalizeText(resolved.raidKey),
      difficulty: normalizeText(resolved.difficulty),
      gate: String(resolved.gate || "").trim().toUpperCase(),
      clearedAtMs,
    });
  });

  if (eligibleEncounters.length === 0) {
    return { supported: true, candidates: [] };
  }

  const miscById = new Map();
  const entitiesById = new Map();
  const isDeadSelect = schema.hasIsDead ? '"is_dead"' : "0";
  const ids = eligibleEncounters.map((enc) => enc.id);

  for (const batch of chunkIds(ids)) {
    const inClause = batch.join(", ");
    await sqlite3.exec(
      db,
      `SELECT "id", "misc" FROM "encounter" WHERE "id" IN (${inClause});`,
      (row) => {
        miscById.set(Number(row[0]), typeof row[1] === "string" ? row[1] : "");
      },
    );
    await sqlite3.exec(
      db,
      `SELECT "encounter_id", "name", "class", "spec", ${isDeadSelect}, "dps", "support_ap", "support_brand", "support_identity"
       FROM "entity"
       WHERE "encounter_id" IN (${inClause})
         AND "entity_type" = 'PLAYER';`,
      (row) => {
        const encId = Number(row[0]);
        if (!entitiesById.has(encId)) entitiesById.set(encId, []);
        entitiesById.get(encId).push({
          name: String(row[1] || ""),
          className: String(row[2] || ""),
          spec: String(row[3] || ""),
          isDead: Boolean(row[4]),
          dps: Number(row[5]),
          supportAp: Number(row[6]),
          supportBrand: Number(row[7]),
          supportIdentity: Number(row[8]),
        });
      },
    );
  }

  const candidates = [];
  for (const encounter of eligibleEncounters) {
    const extracted = extractSupportCandidatesFromEncounter({
      encounterId: encounter.id,
      raidKey: encounter.raidKey,
      difficulty: encounter.difficulty,
      gate: encounter.gate,
      clearedAtMs: encounter.clearedAtMs,
      miscJson: miscById.get(encounter.id) || "",
      entities: entitiesById.get(encounter.id) || [],
    }, { includeDpsNames: true });
    candidates.push(...extracted);
  }

  const enriched = await enrichBardCandidatesWithDamageStats(
    sqlite3,
    db,
    candidates,
    schema.hasDamageStats,
  );
  return { supported: true, candidates: enriched };
}

/**
 * Post extracted support candidates to RaidManage in consecutive chunks of at
 * most 64 items so a full week (> 64 clears) never drops older clears or splits
 * G1/G2 permanently across a truncation boundary. Stops early once the daily
 * per-user proposal cap is reached.
 * @param {Array<object>} candidates
 * @param {{
 *   weekKey?: string,
 *   postJson: (path: string, body: object) => Promise<object>,
 *   chunkSize?: number,
 *   endpoint?: string,
 * }} options
 * @returns {Promise<void>}
 */
export async function forwardSupportCandidatesInChunks(
  candidates,
  {
    weekKey = "",
    postJson,
    chunkSize = 64,
    endpoint = "/api/local-sync/support-whitelist",
  } = {},
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return;
  if (typeof postJson !== "function") {
    throw new Error("postJson callback is required.");
  }
  const safeChunkSize = Math.max(1, Math.min(64, Math.trunc(Number(chunkSize) || 64)));
  for (let i = 0; i < candidates.length; i += safeChunkSize) {
    const response = await postJson(endpoint, {
      weekKey,
      candidates: candidates.slice(i, i + safeChunkSize),
    });
    if (response?.capReached === true || response?.reason === "daily_user_cap") {
      break;
    }
  }
}
