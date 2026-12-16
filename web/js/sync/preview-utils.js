// Client-side local-sync preview helpers.
// The bot exports raid/class/difficulty metadata through
// /api/local-sync/catalog; this file consumes that catalog so the web preview
// and server apply path use one source of truth.

"use strict";

let BOSS_TO_RAID_GATE = new Map();
let RAID_LABELS = {};
let MODE_LABELS = {};
let RAID_MODE_LABELS = {};

let RAID_GATES = {};
let CLASS_BY_ID = {};
let DIFFICULTY_TO_MODE_KEY = {};
let RAID_MODE_ILVL = {};
let RAID_MODE_BASE = {};
let RAID_MODE_MANUAL_ONLY = {};
let RAID_ORDER = [];
let MODE_ORDER = [];
let catalogLoaded = false;
let supportWhitelistEnabled = false;
const MAX_ENCOUNTER_PARTICIPANTS = 16;

function buildRaidCatalogIndexes(raids) {
  const indexes = {
    raidLabels: {},
    modeLabels: {},
    raidModeLabels: {},
    raidGates: {},
    raidModeIlvl: {},
    raidModeBase: {},
    raidModeManualOnly: {},
  };
  for (const [raidKey, raid] of Object.entries(raids)) {
    indexes.raidLabels[raidKey] = raid?.label || raidKey;
    indexes.raidGates[raidKey] = Array.isArray(raid?.gates) && raid.gates.length > 0
      ? [...raid.gates]
      : ["G1", "G2"];
    indexes.raidModeIlvl[raidKey] = {};
    indexes.raidModeBase[raidKey] = {};
    indexes.raidModeManualOnly[raidKey] = {};
    indexes.raidModeLabels[raidKey] = {};
    for (const [modeKey, mode] of Object.entries(raid?.modes || {})) {
      indexes.modeLabels[modeKey] ||= mode?.label || modeKey;
      indexes.raidModeLabels[raidKey][modeKey] = mode?.label || modeKey;
      indexes.raidModeIlvl[raidKey][modeKey] = Number(mode?.minItemLevel) || 0;
      indexes.raidModeBase[raidKey][modeKey] = mode?.baseModeKey || null;
      indexes.raidModeManualOnly[raidKey][modeKey] = mode?.manualOnly === true;
    }
  }
  return indexes;
}

function configuredOrder(value, fallback) {
  return Array.isArray(value) && value.length > 0 ? [...value] : fallback;
}

export function setCatalog(rawCatalog = {}) {
  const raids = rawCatalog.raids || {};
  const indexes = buildRaidCatalogIndexes(raids);

  BOSS_TO_RAID_GATE = new Map((rawCatalog.bossToRaidGate || []).map(([boss, target]) => [
    boss,
    { raidKey: target?.raidKey, gate: target?.gate },
  ]));
  RAID_LABELS = indexes.raidLabels;
  MODE_LABELS = indexes.modeLabels;
  RAID_MODE_LABELS = indexes.raidModeLabels;
  RAID_GATES = indexes.raidGates;
  RAID_MODE_ILVL = indexes.raidModeIlvl;
  RAID_MODE_BASE = indexes.raidModeBase;
  RAID_MODE_MANUAL_ONLY = indexes.raidModeManualOnly;
  RAID_ORDER = configuredOrder(rawCatalog.raidOrder, Object.keys(raids));
  MODE_ORDER = configuredOrder(rawCatalog.modeOrder, Object.keys(indexes.modeLabels));
  CLASS_BY_ID = rawCatalog.classesById || {};
  DIFFICULTY_TO_MODE_KEY = rawCatalog.difficultyToModeKey || {};
  catalogLoaded = true;
  return rawCatalog;
}

export function isSupportWhitelistEnabled() {
  return supportWhitelistEnabled;
}

export async function loadCatalog() {
  if (catalogLoaded) return;
  const resp = await globalThis.fetch("/api/local-sync/catalog");
  if (!resp?.ok) {
    throw new Error(`local-sync catalog failed: HTTP ${resp?.status || 0}`);
  }
  const data = await resp.json();
  supportWhitelistEnabled = data?.supportWhitelistEnabled === true;
  setCatalog(data?.catalog || data);
}

export function normalizeDifficulty(raw) {
  const text = String(raw || "").trim().toLowerCase();
  return Object.hasOwn(DIFFICULTY_TO_MODE_KEY, text) ? DIFFICULTY_TO_MODE_KEY[text] : null;
}

export function getRaidGateForBoss(bossName) {
  return BOSS_TO_RAID_GATE.get(bossName) || null;
}

function getGatesForRaid(raidKey) {
  return Object.hasOwn(RAID_GATES, raidKey) ? RAID_GATES[raidKey] : ["G1", "G2"];
}

function hasCatalogRaidMode(raidKey, modeKey) {
  return Object.prototype.hasOwnProperty.call(
    RAID_MODE_ILVL[raidKey] || {},
    modeKey
  );
}

function normalizeCharName(value) {
  return String(value || "").trim().toLowerCase();
}

export function makeBucketKey(charName, raidKey, modeKey) {
  return `${String(charName || "").trim().toLowerCase()}::${raidKey}::${modeKey}`;
}

function getClassInfoForChar(playersRaw, charName) {
  const target = normalizeCharName(charName);
  if (!target) return null;
  for (const item of String(playersRaw || "").split(",")) {
    const match = /^(\d+):(.*)$/.exec(item.trim());
    if (!match) continue;
    const [, classId, name] = match;
    if (normalizeCharName(name) !== target) continue;
    const classInfo = CLASS_BY_ID[classId];
    const iconName = classInfo?.icon || "";
    if (!iconName) return { classId, className: classInfo?.label || "" };
    return {
      classId,
      className: classInfo?.label || iconName,
      classIcon: `/sync/class-icons/${iconName}.png`,
    };
  }
  return null;
}

export function parseEncounterParticipantNames(playersRaw, localCharName = "") {
  const names = new Map();
  const appendName = (value) => {
    const charName = String(value || "").trim().slice(0, 128);
    const key = normalizeCharName(charName);
    if (!key || names.has(key) || names.size >= MAX_ENCOUNTER_PARTICIPANTS) return;
    names.set(key, charName);
  };

  // Keep the local player even when an older LOA Logs row has no `players`
  // payload. The remaining names come from the party snapshot attached to
  // that exact cleared encounter.
  appendName(localCharName);
  for (const item of String(playersRaw || "").split(",")) {
    const match = /^(\d+):(.*)$/.exec(item.trim());
    if (!match) continue;
    appendName(match[2]);
  }
  return [...names.values()];
}

export function expandPartyEncounterRows(rows) {
  const expanded = [];
  for (const row of rows || []) {
    if (!Array.isArray(row) || Number(row[2]) !== 1) continue;
    const participants = parseEncounterParticipantNames(row[6], row[3]);
    for (const charName of participants) {
      const participantRow = [...row];
      participantRow[3] = charName;
      participantRow[7] = String(row[3] || "").trim();
      expanded.push(participantRow);
    }
  }
  return expanded;
}

function parseClearedEncounter(row) {
  const [boss, difficulty, cleared, charName, , lastMs, playersRaw] = row;
  if (Number(cleared) !== 1 || !charName) return null;
  const gateInfo = getRaidGateForBoss(boss);
  if (!gateInfo) return null;
  const modeKey = normalizeDifficulty(difficulty);
  if (!modeKey || !hasCatalogRaidMode(gateInfo.raidKey, modeKey)) return null;
  const gates = getGatesForRaid(gateInfo.raidKey);
  const gateIndex = gates.indexOf(gateInfo.gate);
  if (gateIndex < 0) return null;
  return {
    boss,
    difficulty,
    charName,
    sourceCharName: String(row[7] || charName).trim(),
    classInfo: getClassInfoForChar(playersRaw, charName),
    gateIndex,
    gates,
    lastClearMs: Number(lastMs) || 0,
    modeKey,
    raidKey: gateInfo.raidKey,
  };
}

function createEncounterBucket(encounter) {
  const {
    boss,
    difficulty,
    charName,
    sourceCharName,
    classInfo,
    gateIndex,
    gates,
    lastClearMs,
    modeKey,
    raidKey,
  } = encounter;
  return {
    boss,
    difficulty,
    charName,
    sourceCharName,
    classId: classInfo?.classId || "",
    className: classInfo?.className || "",
    classIcon: classInfo?.classIcon || "",
    raidKey,
    modeKey,
    gateIndex,
    gates: gates.slice(0, gateIndex + 1),
    raidLabel: RAID_LABELS[raidKey] || raidKey,
    modeLabel: RAID_MODE_LABELS[raidKey]?.[modeKey] || MODE_LABELS[modeKey] || modeKey,
    lastClearMs,
  };
}

function refreshBucketClassInfo(bucket, classInfo) {
  if (bucket.classIcon || !classInfo?.classIcon) return;
  bucket.classId = classInfo.classId || "";
  bucket.className = classInfo.className || "";
  bucket.classIcon = classInfo.classIcon || "";
}

function mergeEncounterBucket(map, encounter) {
  const key = makeBucketKey(encounter.charName, encounter.raidKey, encounter.modeKey);
  const existing = map.get(key);
  if (!existing || encounter.gateIndex > existing.gateIndex) {
    map.set(key, createEncounterBucket(encounter));
    return;
  }
  if (encounter.gateIndex !== existing.gateIndex || encounter.lastClearMs <= existing.lastClearMs) {
    return;
  }
  existing.boss = encounter.boss;
  existing.difficulty = encounter.difficulty;
  existing.sourceCharName = encounter.sourceCharName;
  existing.lastClearMs = encounter.lastClearMs;
  refreshBucketClassInfo(existing, encounter.classInfo);
}

/**
 * Bucketize raw encounter rows into one entry per (char, raid, mode)
 * tuple, keeping the highest gate cleared. Mirror of
 * bot/services/local-sync/core/apply/apply-targets.js bucketize so the preview shows the
 * EXACT shape the server will receive (no surprise during sync).
 *
 * Input row shape (from sqlite3.exec callback):
 *   [boss, difficulty, cleared, charName, count, lastMs, players]
 *
 * Output: array of buckets:
 *   {
 *     charName, raidKey, modeKey, gateIndex,
 *     gates: ["G1", "G2"],          // cumulative expansion
 *     raidLabel: "Kazeros",         // for display
 *     modeLabel: "Normal",          // for display
 *     lastClearMs: 1700000000000,
 *   }
 */
export function bucketize(rows) {
  const map = new Map();
  for (const row of rows) {
    const encounter = parseClearedEncounter(row);
    if (encounter) mergeEncounterBucket(map, encounter);
  }
  return [...map.values()];
}

// ----- Roster diff (Phase 7: roster-grouped preview) -----

export function currentWeeklyResetStartMs(now = new Date()) {
  const cursor = new Date(now.getTime());
  for (let i = 0; i < 8; i += 1) {
    const day = cursor.getUTCDay();
    if (day === 3 && cursor.getUTCHours() >= 10) {
      return Date.UTC(
        cursor.getUTCFullYear(),
        cursor.getUTCMonth(),
        cursor.getUTCDate(),
        10, 0, 0, 0
      );
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    cursor.setUTCHours(23, 59, 59, 999);
  }
}

function getEligibleRaidModes(itemLevel) {
  const ilvl = Number(itemLevel) || 0;
  const list = [];
  for (const raidKey of RAID_ORDER) {
    for (const modeKey of MODE_ORDER) {
      const min = RAID_MODE_ILVL[raidKey]?.[modeKey];
      if (typeof min !== "number") continue;
      if (RAID_MODE_MANUAL_ONLY[raidKey]?.[modeKey]) continue;
      if (ilvl >= min) list.push({ raidKey, modeKey });
    }
  }
  return list;
}

function indexFileRaidModesByCharacter(fileBuckets) {
  const byCharacter = new Map();
  for (const bucket of fileBuckets || []) {
    const charName = normalizeCharName(bucket?.charName);
    if (!charName) continue;
    if (!byCharacter.has(charName)) byCharacter.set(charName, new Map());
    byCharacter.get(charName).set(
      `${bucket.raidKey}:${bucket.modeKey}`,
      { raidKey: bucket.raidKey, modeKey: bucket.modeKey }
    );
  }
  return byCharacter;
}

function getFileRaidModesForCharacter(fileModesByCharacter, charName, itemLevel) {
  const targetName = normalizeCharName(charName);
  const ilvl = Number(itemLevel) || 0;
  const modes = [];
  for (const entry of fileModesByCharacter.get(targetName)?.values() || []) {
    const minItemLevel = RAID_MODE_ILVL[entry.raidKey]?.[entry.modeKey];
    if (typeof minItemLevel !== "number" || ilvl < minItemLevel) continue;
    modes.push(entry);
  }
  return modes;
}

function dedupeRaidModes(entries) {
  const unique = new Map();
  for (const entry of entries || []) {
    unique.set(`${entry.raidKey}:${entry.modeKey}`, entry);
  }
  return [...unique.values()];
}

function normalizeDifficultyLabel(value) {
  return String(value || "").trim().toLowerCase();
}

/**
 * Resolve cell state for one (char, raid, mode, gate) tuple.
 *
 * Inputs:
 *   - assignedRaids: char's User.assignedRaids[raidKey] sub-doc (may be {})
 *     shape: { G1: { completedDate, difficulty }, G2: {...} }
 *   - fileGates: Set of gates the FILE (encounters.db) has cleared for
 *     this (char, raid, mode) - empty set if no clear
 *   - modeKey: target mode being evaluated
 *   - gate: target gate label ("G1", "G2", ...)
 *
 * State values:
 *   "synced"        DB cleared at this gate AND difficulty matches modeKey
 *   "pending"       file has clear, DB doesn't (or DB has it at THIS mode but
 *                   somehow file says newer - rare; treat as pending so the
 *                   user sees the upcoming write)
 *   "mode-conflict" DB cleared at a different difficulty than modeKey AND
 *                   file has a clear at modeKey - applyRaidSet will wipe
 *                   the old mode and write the new one
 *   "empty"         no actionable state for THIS mode (neither cleared at
 *                   this mode nor pending; OR cleared at a different mode
 *                   with no current-week activity at this mode - collapsed
 *                   into empty so chars who only do Hard don't pollute the
 *                   Normal raid card)
 */
const CELL_STATE_RULES = Object.freeze([
  {
    applies: ({ dbCleared, dbModeKey, targetModeLabel }) => dbCleared && (!dbModeKey || dbModeKey === targetModeLabel),
    state: "synced",
  },
  {
    applies: ({ dbRaidComplete, dbModeKey, targetModeLabel }) => (
      dbRaidComplete && Boolean(dbModeKey) && dbModeKey !== targetModeLabel
    ),
    state: "empty",
  },
  {
    applies: ({ dbCleared, dbModeKey, targetModeLabel, fileHas }) => (
      dbCleared && dbModeKey !== targetModeLabel && Boolean(fileHas)
    ),
    state: "mode-conflict",
  },
  {
    applies: ({ fileHas }) => Boolean(fileHas),
    state: "pending",
  },
]);

function resolveCellState({
  assignedRaids,
  fileGates,
  modeKey,
  gate,
  currentWeekStartMs = 0,
  dbRaidComplete = false,
}) {
  const dbEntry = assignedRaids?.[gate];
  const completedAt = Number(dbEntry?.completedDate);
  const dbCleared = completedAt > 0 && completedAt >= (Number(currentWeekStartMs) || 0);
  const dbModeKey = normalizeDifficultyLabel(dbEntry?.difficulty);
  const targetModeLabel = normalizeDifficultyLabel(modeKey);
  const fileHas = fileGates && fileGates.has(gate);
  const match = CELL_STATE_RULES.find((rule) => rule.applies({
    dbCleared,
    dbRaidComplete,
    dbModeKey,
    targetModeLabel,
    fileHas,
  }));
  return match?.state || "empty";
}

/**
 * Build a map keyed by `${charNameLower}::${raidKey}::${modeKey}` -> Set
 * of gates the FILE cleared. Used by resolveCellState. Cumulative gate
 * expansion already applied by bucketize, so a bucket with gates
 * ["G1","G2"] populates both gate entries in the set.
 */
function buildFileClearMap(buckets) {
  const map = new Map();
  for (const b of buckets) {
    const key = makeBucketKey(b.charName, b.raidKey, b.modeKey);
    map.set(key, new Set(b.gates));
  }
  return map;
}

export function buildActionableBucketKeySet(
  diffAccounts,
  { includeModeConflict = true } = {}
) {
  const keys = new Set();
  for (const account of diffAccounts || []) {
    for (const character of account?.characters || []) {
      for (const cell of character?.cells || []) {
        const gateStates = (cell.gates || []).map((gate) => cell.states?.[gate]);
        const hasConflict = Boolean(cell.hasOtherModeProgress) || gateStates.includes("mode-conflict");
        if (!includeModeConflict && hasConflict) continue;
        const hasAction = gateStates.some((state) => (
          state === "pending" || (includeModeConflict && state === "mode-conflict")
        ));
        if (hasAction) {
          keys.add(makeBucketKey(character.name, cell.raidKey, cell.modeKey));
          if (cell.sourceModeKey && cell.sourceModeKey !== cell.modeKey) {
            keys.add(makeBucketKey(character.name, cell.raidKey, cell.sourceModeKey));
          }
        }
      }
    }
  }
  return keys;
}

function normalizeAllowedModes(allowedModeKeys) {
  if (!Array.isArray(allowedModeKeys)) return null;
  return new Set(allowedModeKeys
    .map((modeKey) => String(modeKey || "").trim().toLowerCase())
    .filter(Boolean));
}

function preferStoredRaidMode(character, entry) {
  const preferredModeKey = character?.assignedRaids?.[entry.raidKey]?.modeKey;
  const preferredBase = RAID_MODE_BASE[entry.raidKey]?.[preferredModeKey];
  return preferredBase === entry.modeKey
    ? { raidKey: entry.raidKey, modeKey: preferredModeKey }
    : entry;
}

function getCharacterRaidModes(character, fileModesByCharacter, allowedModes) {
  const detectedModes = getFileRaidModesForCharacter(
    fileModesByCharacter,
    character?.name,
    character?.itemLevel
  );
  const modes = dedupeRaidModes([
    ...getEligibleRaidModes(character?.itemLevel),
    ...detectedModes,
  ].map((entry) => preferStoredRaidMode(character, entry)));
  return allowedModes
    ? modes.filter((entry) => allowedModes.has(entry.modeKey))
    : modes;
}

function resolveFileGates(fileClearMap, charName, raidKey, modeKey) {
  const directGates = fileClearMap.get(makeBucketKey(charName, raidKey, modeKey));
  const baseModeKey = RAID_MODE_BASE[raidKey]?.[modeKey];
  if (directGates || !baseModeKey) {
    return { sourceModeKey: modeKey, fileGates: directGates };
  }
  return {
    sourceModeKey: baseModeKey,
    fileGates: fileClearMap.get(makeBucketKey(charName, raidKey, baseModeKey)),
  };
}

function buildCharacterCell({
  character,
  charName,
  raidKey,
  modeKey,
  fileClearMap,
  currentWeekStartMs,
}) {
  const gates = getGatesForRaid(raidKey);
  const { sourceModeKey, fileGates } = resolveFileGates(
    fileClearMap,
    charName,
    raidKey,
    modeKey
  );
  const assignedRaids = character?.assignedRaids?.[raidKey];
  const weekFloor = Number(currentWeekStartMs) || 0;
  const isGateClearedThisWeek = (gate) => {
    const completedAt = Number(assignedRaids?.[gate]?.completedDate);
    return completedAt > 0 && completedAt >= weekFloor;
  };
  const dbRaidComplete = gates.length > 0 && gates.every(isGateClearedThisWeek);
  const storedModeKey = normalizeDifficulty(
    assignedRaids?.modeKey || gates.map((gate) => assignedRaids?.[gate]?.difficulty).find(Boolean)
  );
  const hasOtherModeProgress = Boolean(storedModeKey && storedModeKey !== modeKey)
    && gates.some(isGateClearedThisWeek);
  const states = Object.fromEntries(gates.map((gate) => [
    gate,
    resolveCellState({
      assignedRaids,
      fileGates,
      modeKey,
      gate,
      currentWeekStartMs,
      dbRaidComplete,
    }),
  ]));
  if (!Object.values(states).some((state) => state !== "empty")) return null;
  // The stored difficulty a sync of this cell would wipe, for the page's
  // difficulty-change warning.
  const conflictGate = gates.find((gate) => states[gate] === "mode-conflict");
  const replacedModeKey = conflictGate
    ? normalizeDifficulty(assignedRaids?.[conflictGate]?.difficulty)
    : null;
  return { raidKey, modeKey, sourceModeKey, gates, states, replacedModeKey, hasOtherModeProgress };
}

function buildCharacterProjection(character, context) {
  const charName = normalizeCharName(character?.name);
  const cells = [];
  const modes = getCharacterRaidModes(
    character,
    context.fileModesByCharacter,
    context.allowedModes
  );
  for (const { raidKey, modeKey } of modes) {
    const cell = buildCharacterCell({
      character,
      charName,
      raidKey,
      modeKey,
      fileClearMap: context.fileClearMap,
      currentWeekStartMs: context.currentWeekStartMs,
    });
    if (cell) cells.push(cell);
  }
  if (cells.length === 0) return null;
  return {
    name: character?.name || "",
    class: character?.class || "",
    itemLevel: Number(character?.itemLevel) || 0,
    cells,
  };
}

function compareCharacters(left, right) {
  return (right.itemLevel - left.itemLevel) || left.name.localeCompare(right.name);
}

function buildAccountDiff(account, context) {
  const characters = (account?.characters || [])
    .map((character) => buildCharacterProjection(character, context))
    .filter(Boolean)
    .sort(compareCharacters);
  if (characters.length === 0) return null;
  return {
    accountName: account?.accountName || "(unnamed)",
    characters,
  };
}

/**
 * Compare the file's clears with the stored roster, per (char, raid, mode,
 * gate). Cells with every gate empty are dropped, and so are characters and
 * accounts left with no cells.
 * @param {object[]} rosterAccounts - slim roster from GET /api/me/roster
 * @param {object[]} fileBuckets - output of bucketize()
 * @param {{allowedModeKeys?: string[]|null, currentWeekStartMs?: number}} [options]
 * @returns {Array<{accountName: string, characters: Array<{name: string, class: string,
 *   itemLevel: number, cells: Array<{raidKey: string, modeKey: string, sourceModeKey: string,
 *   gates: string[], states: object, replacedModeKey: string|null}>}>}>}
 */
export function buildDiff(
  rosterAccounts,
  fileBuckets,
  { allowedModeKeys = null, currentWeekStartMs = 0 } = {}
) {
  const buckets = fileBuckets || [];
  const context = {
    fileClearMap: buildFileClearMap(buckets),
    fileModesByCharacter: indexFileRaidModesByCharacter(buckets),
    allowedModes: normalizeAllowedModes(allowedModeKeys),
    currentWeekStartMs,
  };
  return (rosterAccounts || [])
    .map((account) => buildAccountDiff(account, context))
    .filter(Boolean);
}
