// Client-side SQLite reader for support auto-whitelist candidates.
// Reads LOA Logs entity buff fractions and encounter.misc partyInfo from a
// checkpointed encounters.db without parsing gzipped damage_stats blobs.

"use strict";

import { listColumns, quoteIdent } from "./sqlite-schema.js";

const DEFAULT_ENCOUNTER_LIMIT = 256;
const ID_CHUNK_SIZE = 100;
const MAX_FRACTION_TOLERANCE = 1.000001;
const ANONYMOUS_NAME_PATTERN = /#\d+\s*$/;

const ELIGIBLE_DIFFICULTY_SQL_VALUES = Object.freeze([
  "hard",
  "nightmare",
  "nm",
  "level 3",
  "lv3",
]);

const ELIGIBLE_RAID_MODES = Object.freeze(new Set([
  "armoche::hard",
  "kazeros::hard",
  "serca::hard",
  "serca::nightmare",
  "horizon::nightmare",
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
export function resolveSupportBuffSchema({ entityCols, encounterCols, previewCols }) {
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
 * Build SQL selecting cleared Hard/Nightmare encounter ids within the week.
 * @param {{ tableSql: string, idSql: string, bossSql: string, tsSql: string, diffSql: string, clearedSql: string, limit?: number }} params
 * @returns {string}
 */
export function buildEligibleEncounterIdsSql({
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
export function extractSupportCandidatesFromEncounter(encounter) {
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
    });
  }

  return candidates;
}

function chunkIds(ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
  }
  return chunks;
}

/**
 * Query a checkpointed LOA Logs SQLite database for eligible Hard/Nightmare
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
  { currentWeekStartMs, resolveRaidGate, limit = DEFAULT_ENCOUNTER_LIMIT },
) {
  if (typeof resolveRaidGate !== "function") {
    throw new Error("resolveRaidGate callback is required.");
  }
  const weekFloor = Math.trunc(Number(currentWeekStartMs) || 0);

  const [entityCols, encounterCols, previewCols] = await Promise.all([
    listColumns(sqlite3, db, "entity"),
    listColumns(sqlite3, db, "encounter"),
    listColumns(sqlite3, db, "encounter_preview"),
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
    });
    candidates.push(...extracted);
  }

  return { supported: true, candidates };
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
