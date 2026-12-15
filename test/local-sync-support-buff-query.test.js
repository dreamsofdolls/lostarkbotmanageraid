const test = require("node:test");
const assert = require("node:assert/strict");

const BASE_ENTITY_COLS = Object.freeze([
  "encounter_id", "name", "class", "spec", "entity_type", "is_dead",
  "dps", "support_ap", "support_brand", "support_identity",
]);
const BARD_ENTITY_COLS = Object.freeze([...BASE_ENTITY_COLS, "damage_stats"]);
const DEFAULT_SCHEMA_COLS = Object.freeze({
  encounter: ["id", "misc"],
  encounter_preview: ["id", "current_boss", "fight_start", "difficulty", "cleared"],
});

function createSqliteStub({
  entityCols = BASE_ENTITY_COLS,
  encounterCols = DEFAULT_SCHEMA_COLS.encounter,
  previewCols = DEFAULT_SCHEMA_COLS.encounter_preview,
  previews = [],
  encounters = [],
  entities = [],
  damageStats = [],
  onSql = null,
} = {}) {
  const schemaCols = new Map([
    ["entity", entityCols],
    ["encounter", encounterCols],
    ["encounter_preview", previewCols],
  ]);
  // Ordered routes: the Bard damage_stats query also targets "entity", so it matches before generic entity rows.
  const queryRoutes = [
    { match: (sql) => sql.includes('FROM "encounter_preview"'), rows: previews },
    { match: (sql) => sql.includes('FROM "encounter" WHERE "id" IN'), rows: encounters },
    { match: (sql) => sql.includes('FROM "entity"') && sql.includes('"damage_stats"'), rows: damageStats },
    { match: (sql) => sql.includes('FROM "entity"'), rows: entities },
  ];
  return {
    async exec(_db, sql, onRow) {
      if (onSql) onSql(sql);
      const pragmaMatch = sql.match(/PRAGMA table_info\((\w+)\)/);
      if (pragmaMatch) {
        for (const col of schemaCols.get(pragmaMatch[1]) || []) {
          onRow([0, col, "TEXT", 0, null, 0]);
        }
        return;
      }
      const route = queryRoutes.find(({ match }) => match(sql));
      if (!route) return;
      for (const row of route.rows) onRow(row);
    },
  };
}

test("classifyPartyMemberRole separates support builds, DPS builds on support classes, and Unknown specs", async () => {
  const { classifyPartyMemberRole } = await import("../web/js/sync/support-buff-query.js");

  assert.deepEqual(classifyPartyMemberRole("Bard", "Desperate Salvation"), { role: "support", canonicalClass: "Bard" });
  assert.deepEqual(classifyPartyMemberRole("Paladin", "Blessed Aura"), { role: "support", canonicalClass: "Paladin" });
  assert.deepEqual(classifyPartyMemberRole("Artist", "Full Bloom"), { role: "support", canonicalClass: "Artist" });
  assert.deepEqual(classifyPartyMemberRole("Valkyrie", "Liberator"), { role: "support", canonicalClass: "Valkyrie" });

  assert.deepEqual(classifyPartyMemberRole("Paladin", "Judgment"), { role: "dps" });
  assert.deepEqual(classifyPartyMemberRole("Artist", "Recurrence"), { role: "dps" });
  assert.deepEqual(classifyPartyMemberRole("Valkyrie", "Shining Knight"), { role: "dps" });
  assert.deepEqual(classifyPartyMemberRole("Bard", "True Courage"), { role: "dps" });
  assert.deepEqual(classifyPartyMemberRole("Deathblade", "Surge"), { role: "dps" });

  assert.deepEqual(classifyPartyMemberRole("Bard", "Unknown"), { role: "ambiguous" });
  assert.deepEqual(classifyPartyMemberRole("Artist", ""), { role: "ambiguous" });
});

test("extractSupportCandidatesFromEncounter handles DPS Paladin beside a real support and skips Unknown support specs", async () => {
  const { extractSupportCandidatesFromEncounter } = await import("../web/js/sync/support-buff-query.js");

  const miscJson = JSON.stringify({
    partyInfo: {
      // Party 0: real Liberator Valkyrie + Judgment Paladin (counts as DPS) + 2 DPS.
      0: ["SupValk", "DpsPally", "DpsOne", "DpsTwo"],
      // Party 1: real Blessed Aura Paladin + Unknown Bard -> ambiguous, must be skipped.
      1: ["SupPally", "MysteryBard", "DpsThree", "DpsFour"],
    },
  });

  const candidates = extractSupportCandidatesFromEncounter({
    encounterId: 22251,
    raidKey: "kazeros",
    difficulty: "hard",
    gate: "G1",
    clearedAtMs: 1_765_000_000_000,
    miscJson,
    entities: [
      { name: "SupValk", className: "Valkyrie", spec: "Liberator", dps: 10_000_000, supportAp: 0.1, supportBrand: 0.1, supportIdentity: 0.1 },
      { name: "DpsPally", className: "Paladin", spec: "Judgment", dps: 120_000_000, supportAp: 0.9698, supportBrand: 0.9873, supportIdentity: 0.79 },
      { name: "DpsOne", className: "Deathblade", spec: "Surge", dps: 115_000_000, supportAp: 0.9737, supportBrand: 0.9899, supportIdentity: 0.8094 },
      { name: "DpsTwo", className: "Breaker", spec: "Asura", dps: 110_000_000, supportAp: 0.9713, supportBrand: 0.9801, supportIdentity: 0.8551 },
      { name: "SupPally", className: "Paladin", spec: "Blessed Aura", dps: 9_000_000, supportAp: 0.1, supportBrand: 0.1, supportIdentity: 0.1 },
      { name: "MysteryBard", className: "Bard", spec: "Unknown", dps: 90_000_000, supportAp: 0.95, supportBrand: 0.95, supportIdentity: 0.75 },
      { name: "DpsThree", className: "Sorceress", spec: "Igniter", dps: 95_000_000, supportAp: 0.95, supportBrand: 0.95, supportIdentity: 0.75 },
      { name: "DpsFour", className: "Soulfist", spec: "Energy Overflow", dps: 92_000_000, supportAp: 0.95, supportBrand: 0.95, supportIdentity: 0.75 },
    ],
  });

  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].support, {
    name: "SupValk",
    className: "Valkyrie",
    spec: "Liberator",
  });
  assert.equal(candidates[0].dpsRows.length, 3);
  assert.equal(candidates[0].dpsRows[0].brandFraction, 0.9873);
  assert.equal(candidates[0].dpsRows[0].buffAtkFraction, 0.9698);
  assert.equal(candidates[0].dpsRows[0].identityFraction, 0.79);
});

test("querySupportBuffCandidates skips older databases missing support_brand and extracts eligible Hard/NM encounters", async () => {
  const { querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");

  // Older DB without support_brand fails soft without querying encounter rows.
  const oldSqlite = createSqliteStub({
    entityCols: ["encounter_id", "name", "class", "spec", "entity_type", "dps"],
    encounterCols: [],
    previewCols: [],
  });
  const oldResult = await querySupportBuffCandidates(oldSqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "kazeros", difficulty: "hard", gate: "G1" }),
  });
  assert.equal(oldResult.supported, false);
  assert.match(oldResult.reason, /missing_entity_column:support_/);
  assert.deepEqual(oldResult.candidates, []);

  // Modern DB returns eligible Hard/NM candidates and drops Normal/zero-DPS rows.
  const queries = [];
  const modernSqlite = createSqliteStub({
    previews: [
      [22251, "Kazeros", "Hard", 2000],
      [22252, "Kazeros", "Normal", 2500],
    ],
    encounters: [
      [22251, JSON.stringify({ partyInfo: { 0: ["Aurelia", "D1", "D2", "D3"] } })],
    ],
    entities: [
      [22251, "Aurelia", "Paladin", "Blessed Aura", 5_000_000, 0.2, 0.2, 0.2],
      [22251, "D1", "Slayer", "Punisher", 100_000_000, 0.96, 0.98, 0.78],
      [22251, "D2", "Breaker", "Asura", 110_000_000, 0.97, 0.99, 0.81],
      [22251, "D3", "Souleater", "Night's Edge", 105_000_000, 0.95, 0.97, 0.80],
    ],
    onSql: (sql) => queries.push(sql),
  });

  const result = await querySupportBuffCandidates(modernSqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: (boss, diff) => (
      boss === "Kazeros" ? { raidKey: "kazeros", difficulty: diff.toLowerCase(), gate: "G2" } : null
    ),
  });

  assert.equal(result.supported, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].encounterId, 22251);
  assert.equal(result.candidates[0].gate, "G2");
  assert.equal(result.candidates[0].support.name, "Aurelia");
  assert.equal(result.candidates[0].dpsRows.length, 3);
  assert.ok(queries.some((sql) => sql.includes('FROM "encounter" WHERE "id" IN (22251)')));
  assert.ok(queries.some((sql) => sql.includes('AND "entity_type" = \'PLAYER\'')));
});

test("forwardSupportCandidatesInChunks posts all 88 candidates in 64-item chunks and stops early on capReached", async () => {
  const { forwardSupportCandidatesInChunks } = await import("../web/js/sync/support-buff-query.js");

  const candidates = Array.from({ length: 88 }, (_, idx) => ({
    encounterId: idx + 1,
    gate: idx % 2 === 0 ? "G1" : "G2",
    support: { name: `Sup${idx}` },
  }));
  const sent = [];
  await forwardSupportCandidatesInChunks(candidates, {
    weekKey: "2026-12-02",
    postJson: async (path, body) => {
      sent.push({ path, weekKey: body.weekKey, count: body.candidates.length, firstId: body.candidates[0].encounterId, lastId: body.candidates[body.candidates.length - 1].encounterId });
      return { ok: true, forwarded: true };
    },
  });
  assert.deepEqual(sent, [
    { path: "/api/local-sync/support-whitelist", weekKey: "2026-12-02", count: 64, firstId: 1, lastId: 64 },
    { path: "/api/local-sync/support-whitelist", weekKey: "2026-12-02", count: 24, firstId: 65, lastId: 88 },
  ]);

  const cappedSent = [];
  await forwardSupportCandidatesInChunks(candidates, {
    weekKey: "2026-12-02",
    postJson: async (_path, body) => {
      cappedSent.push(body.candidates.length);
      return { ok: true, forwarded: true, capReached: true };
    },
  });
  assert.deepEqual(cappedSent, [64]);
});

test("querySupportBuffCandidates decompresses gzipped damage_stats for Bard clears and attaches Z1/Z2 breakdowns", async () => {
  const zlib = require("node:zlib");
  const { querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");

  const makeGzipStats = (z1b2, z1b3, z2b2, z2b3) => zlib.gzipSync(Buffer.from(JSON.stringify({
    damageDealt: 1050,
    hyperAwakeningDamage: 50,
    buffedBy: {
      211400: 0,
      211410: z1b2,
      211420: z1b3,
      214022: 0,
      214025: z2b2,
      214028: z2b3,
    },
  })));

  const damageStatsByChar = {
    D1: makeGzipStats(185, 618, 12, 737),
    D2: makeGzipStats(100, 680, 50, 700),
    D3: makeGzipStats(150, 620, 40, 710),
  };

  const sqlite = createSqliteStub({
    entityCols: BARD_ENTITY_COLS,
    previews: [[22343, "Kazeros", "Hard", 2000]],
    encounters: [[22343, JSON.stringify({ partyInfo: { 0: ["Melody", "D1", "D2", "D3"] } })]],
    damageStats: Object.entries(damageStatsByChar).map(([name, blob]) => [22343, name, blob]),
    entities: [
      [22343, "Melody", "Bard", "Desperate Salvation", 5_000_000, 0.2, 0.2, 0.2],
      [22343, "D1", "Slayer", "Punisher", 100_000_000, 0.96, 0.98, 0.803],
      [22343, "D2", "Breaker", "Asura", 110_000_000, 0.97, 0.99, 0.78],
      [22343, "D3", "Souleater", "Night's Edge", 105_000_000, 0.95, 0.97, 0.77],
    ],
  });

  const result = await querySupportBuffCandidates(sqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "kazeros", difficulty: "hard", gate: "G1" }),
  });

  assert.equal(result.supported, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]._dpsNames, undefined);
  assert.deepEqual(result.candidates[0].dpsRows[0].bardZ, {
    effectiveDenom: 1000,
    z1: { b1: 0, b2: 185, b3: 618 },
    z2: { b1: 0, b2: 12, b3: 737 },
  });
});

test("querySupportBuffCandidates counts Belgardin Normal, and drops Act 4 Hard and Belgardin Solo", async () => {
  const { querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");
  const queries = [];
  const sqlite = createSqliteStub({
    previews: [
      [30001, "Belgardin, Arbiter of Death", "Normal", 2000],
      [30002, "Armoche, Sentinel of the Abyss", "Hard", 2100],
      [30003, "Belgardin, Arbiter of Death", "Solo", 2200],
    ],
    encounters: [
      [30001, JSON.stringify({ partyInfo: { 0: ["Aurelia", "D1", "D2", "D3"] } })],
    ],
    entities: [
      [30001, "Aurelia", "Paladin", "Blessed Aura", 5_000_000, 0.2, 0.2, 0.2],
      [30001, "D1", "Slayer", "Punisher", 100_000_000, 0.96, 0.98, 0.78],
      [30001, "D2", "Breaker", "Asura", 110_000_000, 0.97, 0.99, 0.81],
      [30001, "D3", "Souleater", "Night's Edge", 105_000_000, 0.95, 0.97, 0.80],
    ],
    onSql: (sql) => queries.push(sql),
  });
  const gates = {
    "Belgardin, Arbiter of Death": { raidKey: "belgardin", gate: "G1" },
    "Armoche, Sentinel of the Abyss": { raidKey: "armoche", gate: "G2" },
  };

  const result = await querySupportBuffCandidates(sqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: (boss, diff) => (gates[boss] ? { ...gates[boss], difficulty: diff.toLowerCase() } : null),
  });

  const listing = queries.find((sql) => sql.includes('FROM "encounter_preview"'));
  assert.ok(listing.includes("'normal'"), "the listing query reads Normal clears");
  assert.deepEqual(result.candidates.map((entry) => [entry.encounterId, entry.gate]), [[30001, "G1"]]);
});

test("Local Reader (Phase 1) and public extractor (Phase 2) agree on raid modes, support specs, and Bard Z1/Z2 overflow bounds", async () => {
  const {
    extractSupportCandidatesFromEncounter,
    querySupportBuffCandidates,
  } = await import("../web/js/sync/support-buff-query.js");
  const {
    extractPublicSupportCandidates,
  } = require("../bot/services/support-whitelist/public-support-extractor");

  const raidCases = [
    { boss: "KazerosBoss", raidKey: "kazeros", difficulty: "Hard", expected: true },
    { boss: "KazerosBoss", raidKey: "kazeros", difficulty: "Normal", expected: false },
    { boss: "SercaBoss", raidKey: "serca", difficulty: "Hard", expected: true },
    { boss: "SercaBoss", raidKey: "serca", difficulty: "Nightmare", expected: true },
    { boss: "SercaBoss", raidKey: "serca", difficulty: "Normal", expected: false },
    { boss: "HorizonBoss", raidKey: "horizon", difficulty: "Nightmare", expected: true },
    { boss: "HorizonBoss", raidKey: "horizon", difficulty: "Hard", expected: false },
    { boss: "BelgardinBoss", raidKey: "belgardin", difficulty: "Normal", expected: true },
    { boss: "BelgardinBoss", raidKey: "belgardin", difficulty: "Hard", expected: true },
    { boss: "BelgardinBoss", raidKey: "belgardin", difficulty: "Nightmare", expected: true },
    { boss: "BelgardinBoss", raidKey: "belgardin", difficulty: "Solo", expected: false },
    { boss: "ArmocheBoss", raidKey: "armoche", difficulty: "Hard", expected: false },
  ];

  for (const rc of raidCases) {
    const localOut = extractSupportCandidatesFromEncounter({
      encounterId: 1,
      raidKey: rc.raidKey,
      difficulty: rc.difficulty.toLowerCase(),
      gate: "G1",
      clearedAtMs: 1_765_000_000_000,
      miscJson: JSON.stringify({ partyInfo: { 0: ["Aurelia", "D1", "D2", "D3"] } }),
      entities: [
        { name: "Aurelia", className: "Paladin", spec: "Blessed Aura", dps: 10, supportAp: 0.2, supportBrand: 0.2, supportIdentity: 0.2 },
        { name: "D1", className: "Slayer", spec: "Punisher", dps: 100, supportAp: 0.96, supportBrand: 0.98, supportIdentity: 0.80 },
        { name: "D2", className: "Breaker", spec: "Asura", dps: 100, supportAp: 0.96, supportBrand: 0.98, supportIdentity: 0.80 },
        { name: "D3", className: "Souleater", spec: "Night's Edge", dps: 100, supportAp: 0.96, supportBrand: 0.98, supportIdentity: 0.80 },
      ],
    });
    const pubOut = extractPublicSupportCandidates({
      isBus: false,
      duplicate: false,
      isWeird: false,
      encounter: {
        currentBossName: rc.boss,
        difficulty: rc.difficulty,
        encounterDamageStats: { misc: { raidClear: true, partyInfo: { 0: ["Aurelia", "D1", "D2", "D3"] } } },
        entityList: [
          { name: "Aurelia", entityType: "PLAYER", class: "Paladin", spec: "Blessed Aura", damageStats: { damageDealt: 1000, hyperAwakeningDamage: 0, debuffedBySupport: 200, buffedBySupport: 200, buffedByIdentity: 200 } },
          { name: "D1", entityType: "PLAYER", class: "Slayer", spec: "Punisher", damageStats: { damageDealt: 1000, hyperAwakeningDamage: 0, debuffedBySupport: 980, buffedBySupport: 960, buffedByIdentity: 800 } },
          { name: "D2", entityType: "PLAYER", class: "Breaker", spec: "Asura", damageStats: { damageDealt: 1000, hyperAwakeningDamage: 0, debuffedBySupport: 980, buffedBySupport: 960, buffedByIdentity: 800 } },
          { name: "D3", entityType: "PLAYER", class: "Souleater", spec: "Night's Edge", damageStats: { damageDealt: 1000, hyperAwakeningDamage: 0, debuffedBySupport: 980, buffedBySupport: 960, buffedByIdentity: 800 } },
        ],
      },
    }, {
      encounterId: "enc1",
      resolveRaidGate: () => ({ raidKey: rc.raidKey, gate: "G1" }),
    });
    assert.equal(localOut.length === 1, rc.expected, `local ${rc.raidKey}::${rc.difficulty}`);
    assert.equal(pubOut.eligible && pubOut.candidates.length === 1, rc.expected, `public ${rc.raidKey}::${rc.difficulty}`);
  }

  // Overflowed Bard Z1 sum (b1 + b2 + b3 > effectiveDenom) is rejected by BOTH Phase 1 and Phase 2.
  const overflowDamageStats = {
    damageDealt: 1000,
    hyperAwakeningDamage: 200, // effectiveDenom = 800
    debuffedBySupport: 780,
    buffedBySupport: 780,
    buffedByIdentity: 600,
    buffedBy: { "211400": 400, "211410": 400, "211420": 50, "214022": 100, "214025": 100, "214028": 100 },
  };
  const pubOverflow = extractPublicSupportCandidates({
    isBus: false,
    duplicate: false,
    isWeird: false,
    encounter: {
      currentBossName: "KazerosBoss",
      difficulty: "Hard",
      encounterDamageStats: { misc: { raidClear: true, partyInfo: { 0: ["BardSup", "D1", "D2", "D3"] } } },
      entityList: [
        { name: "BardSup", entityType: "PLAYER", class: "Bard", spec: "Desperate Salvation", damageStats: { damageDealt: 100, hyperAwakeningDamage: 0 } },
        { name: "D1", entityType: "PLAYER", class: "Slayer", spec: "Punisher", damageStats: overflowDamageStats },
        { name: "D2", entityType: "PLAYER", class: "Breaker", spec: "Asura", damageStats: overflowDamageStats },
        { name: "D3", entityType: "PLAYER", class: "Souleater", spec: "Night's Edge", damageStats: overflowDamageStats },
      ],
    },
  }, {
    encounterId: "enc-overflow",
    resolveRaidGate: () => ({ raidKey: "kazeros", gate: "G1" }),
  });
  assert.equal(pubOverflow.candidates.length, 0);

  const overflowJson = JSON.stringify(overflowDamageStats);
  const sqliteOverflow = createSqliteStub({
    entityCols: BARD_ENTITY_COLS,
    previews: [[40001, "KazerosBoss", "Hard", 2000]],
    encounters: [[40001, JSON.stringify({ partyInfo: { 0: ["BardSup", "D1", "D2", "D3"] } })]],
    damageStats: [
      [40001, "D1", overflowJson],
      [40001, "D2", overflowJson],
      [40001, "D3", overflowJson],
    ],
    entities: [
      [40001, "BardSup", "Bard", "Desperate Salvation", 0, 5_000_000, 0.2, 0.2, 0.2],
      [40001, "D1", "Slayer", "Punisher", 0, 100_000_000, 0.975, 0.975, 0.75],
      [40001, "D2", "Breaker", "Asura", 0, 100_000_000, 0.975, 0.975, 0.75],
      [40001, "D3", "Souleater", "Night's Edge", 0, 100_000_000, 0.975, 0.975, 0.75],
    ],
  });
  const localOverflow = await querySupportBuffCandidates(sqliteOverflow, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "kazeros", difficulty: "hard", gate: "G1" }),
  });
  assert.equal(localOverflow.candidates.length, 0);
});

test("Bard damage_stats query filters SQL by DPS names only, escapes quotes, and strips internal name fields", async () => {
  const {
    hasEligibleSupportPreviewRow,
    querySupportBuffCandidates,
  } = await import("../web/js/sync/support-buff-query.js");

  const damageStatsSqls = [];
  const validStats = JSON.stringify({
    damageDealt: 1000,
    hyperAwakeningDamage: 0,
    buffedBy: { 211410: 100, 211420: 700, 214025: 50, 214028: 700 },
  });

  const sqlite = createSqliteStub({
    entityCols: BARD_ENTITY_COLS,
    previews: [[50001, "Kazeros", "Hard", 2000]],
    encounters: [[50001, JSON.stringify({
      partyInfo: {
        0: ["Melody", "D'Art", "D2", "D3"],
        1: ["OtherSup", "Other1", "Other2", "Other3"],
      },
    })]],
    damageStats: [
      [50001, "D'Art", validStats],
      [50001, "D2", validStats],
      [50001, "D3", validStats],
    ],
    entities: [
      [50001, "Melody", "Bard", "Desperate Salvation", 5_000_000, 0.2, 0.2, 0.2],
      [50001, "D'Art", "Slayer", "Punisher", 100_000_000, 0.96, 0.98, 0.80],
      [50001, "D2", "Breaker", "Asura", 110_000_000, 0.97, 0.99, 0.78],
      [50001, "D3", "Souleater", "Night's Edge", 105_000_000, 0.95, 0.97, 0.77],
      [50001, "OtherSup", "Paladin", "Blessed Aura", 5_000_000, 0.2, 0.2, 0.2],
      [50001, "Other1", "Slayer", "Punisher", 100_000_000, 0.96, 0.98, 0.80],
      [50001, "Other2", "Breaker", "Asura", 110_000_000, 0.97, 0.99, 0.78],
      [50001, "Other3", "Souleater", "Night's Edge", 105_000_000, 0.95, 0.97, 0.77],
    ],
    onSql: (sql) => {
      if (sql.includes('"damage_stats"')) damageStatsSqls.push(sql);
    },
  });

  const result = await querySupportBuffCandidates(sqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "kazeros", difficulty: "hard", gate: "G1" }),
  });

  assert.equal(damageStatsSqls.length, 1);
  assert.match(damageStatsSqls[0], /AND "name" IN \('D''Art', 'D2', 'D3'\)/);
  assert.doesNotMatch(damageStatsSqls[0], /Melody|OtherSup|Other1/);
  const bardCandidate = result.candidates.find((c) => c.support.className === "Bard");
  assert.ok(bardCandidate);
  assert.equal(bardCandidate._dpsNames, undefined);
  assert.equal(bardCandidate._dpsRawNames, undefined);

  const raidByBoss = { Kazeros: "kazeros", Belgardin: "belgardin", Armoche: "armoche" };
  const resolveGate = (boss, diff) => (
    raidByBoss[boss] ? { raidKey: raidByBoss[boss], difficulty: diff.toLowerCase(), gate: "G1" } : null
  );
  assert.equal(hasEligibleSupportPreviewRow([["Armoche", "Hard", 1]], resolveGate), false);
  assert.equal(hasEligibleSupportPreviewRow([["Kazeros", "Normal", 1]], resolveGate), false);
  assert.equal(hasEligibleSupportPreviewRow([["Kazeros", "Hard", 0]], resolveGate), false);
  assert.equal(hasEligibleSupportPreviewRow([["Belgardin", "Normal", 1]], resolveGate), true);
  assert.equal(hasEligibleSupportPreviewRow([["Kazeros", "Hard", 1]], resolveGate), true);
});

test("querySupportBuffCandidates skips encounter/preview PRAGMA queries when preloadedColumns are supplied", async () => {
  const { querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");
  const pragmaTables = [];
  const sqlite = {
    async exec(_db, sql, onRow) {
      const pragmaMatch = /PRAGMA table_info\((\w+)\)/.exec(sql);
      if (pragmaMatch) {
        pragmaTables.push(pragmaMatch[1]);
        if (pragmaMatch[1] === "entity") {
          for (const col of [
            "encounter_id", "name", "class", "spec", "entity_type", "is_dead",
            "dps", "support_ap", "support_brand", "support_identity", "damage_stats",
          ]) {
            onRow([0, col, "TEXT", 0, null, 0]);
          }
        }
        return;
      }
      if (sql.includes('FROM "encounter_preview"')) return;
    },
  };

  const result = await querySupportBuffCandidates(sqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => null,
    preloadedColumns: {
      encounterCols: new Set(["id", "misc"]),
      previewCols: new Set(["id", "current_boss", "fight_start", "difficulty", "cleared"]),
    },
  });

  assert.equal(result.supported, true);
  assert.deepEqual(pragmaTables, ["entity"]);
});

test("Local Reader classifyPartyMemberRole ignores prototype keys and Bard damage_stats without buffedBy fails closed", async () => {
  const { classifyPartyMemberRole, querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");
  assert.deepEqual(classifyPartyMemberRole("constructor", "Desperate Salvation"), { role: "dps" });
  assert.deepEqual(classifyPartyMemberRole("__proto__", ""), { role: "dps" });

  const sqlite = {
    async exec(_db, sql, onRow) {
      if (/PRAGMA table_info\(entity\)/.test(sql)) {
        for (const col of [
          "encounter_id", "name", "class", "spec", "entity_type",
          "dps", "support_ap", "support_brand", "support_identity", "damage_stats",
        ]) {
          onRow([0, col, "TEXT", 0, null, 0]);
        }
        return;
      }
      if (sql.includes('FROM "encounter_preview"')) {
        onRow([501, "Armoche", 2000, "Hard", 1]);
        return;
      }
      if (sql.includes('FROM "encounter" WHERE "id" IN')) {
        onRow([501, JSON.stringify({ partyInfo: { 0: ["SupBard", "DpsA", "DpsB", "DpsC"] } })]);
        return;
      }
      if (sql.includes('"damage_stats"')) {
        const noBuffedBy = JSON.stringify({ damageDealt: 1000, hyperAwakeningDamage: 0 });
        onRow([501, "DpsA", noBuffedBy]);
        onRow([501, "DpsB", noBuffedBy]);
        onRow([501, "DpsC", noBuffedBy]);
        return;
      }
      if (sql.includes('FROM "entity"')) {
        onRow([501, "SupBard", "Bard", "Desperate Salvation", 100, 0, 0, 0]);
        onRow([501, "DpsA", "Breaker", "Asura's Path", 500, 0.96, 0.96, 0.7]);
        onRow([501, "DpsB", "Breaker", "Asura's Path", 500, 0.96, 0.96, 0.7]);
        onRow([501, "DpsC", "Breaker", "Asura's Path", 500, 0.96, 0.96, 0.7]);
      }
    },
  };

  const res = await querySupportBuffCandidates(sqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "kazeros", difficulty: "hard", gate: "G1" }),
    preloadedColumns: {
      encounterCols: new Set(["id", "misc"]),
      previewCols: new Set(["id", "current_boss", "fight_start", "difficulty", "cleared"]),
    },
  });
  assert.equal(res.supported, true);
  assert.equal(res.candidates.length, 0, "Bard party with missing damageStats.buffedBy must fail closed");
});
