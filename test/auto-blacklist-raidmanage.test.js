"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { extractPublicSupportCandidates } = require("../bot/services/support-whitelist/public-support-extractor");
const { createSupportWhitelistForwarder } = require("../bot/services/support-whitelist/forwarder");
const { createPublicSupportWhitelistRunner } = require("../bot/services/support-whitelist/public-runner");
const { getRaidGateForBoss } = require("../bot/domain/raid-catalog");

function makePlayerDps(name, { deaths, deathTime } = {}) {
  return {
    name,
    class: "Wildsoul",
    spec: "Ferality",
    damageStats: {
      damageDealt: 500_000_000_000,
      hyperAwakeningDamage: 0,
      debuffedBySupport: 400_000_000_000,
      buffedBySupport: 400_000_000_000,
      buffedByIdentity: 200_000_000_000,
      ...(deaths !== undefined ? { deaths } : {}),
      ...(deathTime !== undefined ? { deathTime } : {}),
    },
    skills: {},
  };
}

function makeSupport(name, { deaths, deathTime } = {}) {
  return {
    name,
    class: "Paladin",
    spec: "Blessed Aura",
    damageStats: {
      damageDealt: 5_000_000_000,
      hyperAwakeningDamage: 0,
      ...(deaths !== undefined ? { deaths } : {}),
      ...(deathTime !== undefined ? { deathTime } : {}),
    },
    skills: {},
  };
}

function makePublicEncounter({ boss = "Abyss Lord Kazeros", difficulty = "Hard", parties, entityList }) {
  return {
    isBus: false,
    duplicate: false,
    isWeird: false,
    encounter: {
      difficulty,
      currentBossName: boss,
      fightStart: 1_766_700_000_000,
      encounterDamageStats: {
        misc: {
          raidClear: true,
          partyInfo: parties,
        },
      },
      entityList,
    },
  };
}

test("1. public deaths: 8-player shared death is subtracted, earlier death is kept, single death is shown, missing field is omitted", () => {
  const sharedMs = 1_766_700_467_000;

  // All 8 players share one scripted death within 5 seconds -> support deaths becomes 0.
  const sharedOnly = makePublicEncounter({
    parties: {
      0: ["SupOne", "Dps1", "Dps2", "Dps3"],
      1: ["SupTwo", "Dps4", "Dps5", "Dps6"],
    },
    entityList: [
      makeSupport("SupOne", { deaths: 1, deathTime: sharedMs }),
      makePlayerDps("Dps1", { deaths: 1, deathTime: sharedMs + 500 }),
      makePlayerDps("Dps2", { deaths: 1, deathTime: sharedMs + 1000 }),
      makePlayerDps("Dps3", { deaths: 1, deathTime: sharedMs + 1500 }),
      makeSupport("SupTwo", { deaths: 2, deathTime: sharedMs + 2000 }),
      makePlayerDps("Dps4", { deaths: 1, deathTime: sharedMs + 2500 }),
      makePlayerDps("Dps5", { deaths: 1, deathTime: sharedMs + 3000 }),
      makePlayerDps("Dps6", { deaths: 1, deathTime: sharedMs + 3500 }),
    ],
  });
  const sharedRes = extractPublicSupportCandidates(sharedOnly, {
    encounterId: "enc-shared",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(sharedRes.candidates.length, 2);
  assert.equal(sharedRes.candidates[0].support.deaths, 0, "single shared death must not be counted");
  assert.equal(sharedRes.candidates[1].support.deaths, 1, "earlier death before shared death must still be counted");

  // Solo support death -> deaths: 1.
  const soloDead = makePublicEncounter({
    parties: {
      0: ["SoloDeadSup", "Dps1", "Dps2", "Dps3"],
      1: ["AliveSup", "Dps4", "Dps5", "Dps6"],
    },
    entityList: [
      makeSupport("SoloDeadSup", { deaths: 1, deathTime: 1_766_700_120_000 }),
      makePlayerDps("Dps1", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps2", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps3", { deaths: 0, deathTime: 0 }),
      makeSupport("AliveSup", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps4", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps5", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps6", { deaths: 0, deathTime: 0 }),
    ],
  });
  const soloRes = extractPublicSupportCandidates(soloDead, {
    encounterId: "enc-solo",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(soloRes.candidates[0].support.deaths, 1);
  assert.equal(soloRes.candidates[1].support.deaths, 0);

  // Missing death data -> support.deaths omitted.
  const noDeathData = makePublicEncounter({
    parties: { 0: ["NoDataSup", "Dps1", "Dps2", "Dps3"] },
    entityList: [
      makeSupport("NoDataSup"),
      makePlayerDps("Dps1"),
      makePlayerDps("Dps2"),
      makePlayerDps("Dps3"),
    ],
  });
  const noDataRes = extractPublicSupportCandidates(noDeathData, {
    encounterId: "enc-nodata",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(Object.hasOwn(noDataRes.candidates[0].support, "deaths"), false);
});

test("2. public deaths in a 4-player raid (Serca): half (2 of 4) within 5s is shared; 1 of 4 is counted", () => {
  const sharedMs = 1_766_700_300_000;
  const sercaShared = makePublicEncounter({
    boss: "Serca",
    difficulty: "Hard",
    parties: { 0: ["SercaSup", "Dps1", "Dps2", "Dps3"] },
    entityList: [
      makeSupport("SercaSup", { deaths: 1, deathTime: sharedMs }),
      makePlayerDps("Dps1", { deaths: 1, deathTime: sharedMs + 4000 }),
      makePlayerDps("Dps2", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps3", { deaths: 0, deathTime: 0 }),
    ],
  });
  const resShared = extractPublicSupportCandidates(sercaShared, {
    encounterId: "serca-1",
    resolveRaidGate: () => ({ raidKey: "serca", gate: "G1" }),
  });
  assert.equal(resShared.candidates[0].support.deaths, 0);

  const sercaSingle = makePublicEncounter({
    boss: "Serca",
    difficulty: "Hard",
    parties: { 0: ["SercaSup", "Dps1", "Dps2", "Dps3"] },
    entityList: [
      makeSupport("SercaSup", { deaths: 1, deathTime: sharedMs }),
      makePlayerDps("Dps1", { deaths: 1, deathTime: sharedMs + 10_000 }),
      makePlayerDps("Dps2", { deaths: 0, deathTime: 0 }),
      makePlayerDps("Dps3", { deaths: 0, deathTime: 0 }),
    ],
  });
  const resSingle = extractPublicSupportCandidates(sercaSingle, {
    encounterId: "serca-2",
    resolveRaidGate: () => ({ raidKey: "serca", gate: "G1" }),
  });
  assert.equal(resSingle.candidates[0].support.deaths, 1);
});

test("3. local reader decodes support death damage_stats only when support has is_dead = 1 and keeps alive supports off death blob queries", async () => {
  const { querySupportBuffCandidates } = await import("../web/js/sync/support-buff-query.js");
  const misc = JSON.stringify({ partyInfo: { 0: ["LocalSup", "Dps1", "Dps2", "Dps3"] } });
  const dpsStats = JSON.stringify({
    damageDealt: 1000,
    hyperAwakeningDamage: 0,
    debuffedBySupport: 800,
    buffedBySupport: 800,
    buffedByIdentity: 400,
  });

  // Case A: alive non-Bard support (is_dead = 0) -> queries DPS damage_stats/skills only, zero support blob query.
  const aliveBlobSqls = [];
  const aliveSqlite = {
    async exec(_db, sql, onRow) {
      if (sql.includes("PRAGMA table_info(entity)")) {
        for (const col of [
          "encounter_id", "name", "class", "spec", "entity_type", "is_dead",
          "dps", "damage_stats", "skills",
        ]) onRow([0, col, "TEXT", 0, null, 0]);
        return;
      }
      if (sql.includes('FROM "encounter_preview"')) {
        onRow([101, "Serca", 5000, "Hard", 1]);
        return;
      }
      if (sql.includes('FROM "encounter" WHERE "id" IN')) {
        onRow([101, misc]);
        return;
      }
      if (sql.includes('"damage_stats"')) {
        aliveBlobSqls.push(sql);
        onRow([101, "Dps1", dpsStats, "{}"]);
        onRow([101, "Dps2", dpsStats, "{}"]);
        onRow([101, "Dps3", dpsStats, "{}"]);
        return;
      }
      if (sql.includes('FROM "entity"')) {
        onRow([101, "LocalSup", "Paladin", "Blessed Aura", 100, 0]);
        onRow([101, "Dps1", "Breaker", "Asura", 500, 0]);
        onRow([101, "Dps2", "Breaker", "Asura", 500, 0]);
        onRow([101, "Dps3", "Breaker", "Asura", 500, 0]);
      }
    },
  };
  const aliveRes = await querySupportBuffCandidates(aliveSqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "serca", difficulty: "Hard", gate: "G1" }),
    preloadedColumns: {
      encounterCols: new Set(["id", "misc"]),
      previewCols: new Set(["id", "current_boss", "fight_start", "difficulty", "cleared"]),
    },
  });
  assert.equal(aliveBlobSqls.length, 1);
  assert.doesNotMatch(aliveBlobSqls[0], /LocalSup/);
  assert.equal(Object.hasOwn(aliveRes.candidates[0].support, "deaths"), false);

  // Case B: dead support (is_dead = 1) -> decodes support death damage_stats (without skills) and filters shared deaths.
  const sharedMs = 1_766_700_467_000;
  const deadBlobSqls = [];
  const deadDps1Stats = JSON.stringify({
    damageDealt: 1000,
    hyperAwakeningDamage: 0,
    debuffedBySupport: 800,
    buffedBySupport: 800,
    buffedByIdentity: 400,
    deaths: 1,
    deathTime: sharedMs + 1000,
  });
  const aliveDpsStats = JSON.stringify({
    damageDealt: 1000,
    hyperAwakeningDamage: 0,
    debuffedBySupport: 800,
    buffedBySupport: 800,
    buffedByIdentity: 400,
    deaths: 0,
    deathTime: 0,
  });
  const deadSqlite = {
    async exec(_db, sql, onRow) {
      if (sql.includes("PRAGMA table_info(entity)")) {
        for (const col of [
          "encounter_id", "name", "class", "spec", "entity_type", "is_dead",
          "dps", "damage_stats", "skills",
        ]) onRow([0, col, "TEXT", 0, null, 0]);
        return;
      }
      if (sql.includes('FROM "encounter_preview"')) {
        onRow([102, "Serca", 5000, "Hard", 1]);
        return;
      }
      if (sql.includes('FROM "encounter" WHERE "id" IN')) {
        onRow([102, misc]);
        return;
      }
      if (sql.includes('"damage_stats"') && sql.includes('"skills"')) {
        deadBlobSqls.push(sql);
        onRow([102, "Dps1", deadDps1Stats, "{}"]);
        onRow([102, "Dps2", aliveDpsStats, "{}"]);
        onRow([102, "Dps3", aliveDpsStats, "{}"]);
        return;
      }
      if (sql.includes('"damage_stats"')) {
        deadBlobSqls.push(sql);
        onRow([102, "LocalSup", JSON.stringify({ deaths: 2, deathTime: sharedMs })]);
        return;
      }
      if (sql.includes('FROM "entity"')) {
        onRow([102, "LocalSup", "Paladin", "Blessed Aura", 100, 1]);
        onRow([102, "Dps1", "Breaker", "Asura", 500, 1]);
        onRow([102, "Dps2", "Breaker", "Asura", 500, 0]);
        onRow([102, "Dps3", "Breaker", "Asura", 500, 0]);
      }
    },
  };
  const deadRes = await querySupportBuffCandidates(deadSqlite, 1, {
    currentWeekStartMs: 1000,
    resolveRaidGate: () => ({ raidKey: "serca", difficulty: "Hard", gate: "G1" }),
    preloadedColumns: {
      encounterCols: new Set(["id", "misc"]),
      previewCols: new Set(["id", "current_boss", "fight_start", "difficulty", "cleared"]),
    },
  });
  assert.equal(deadBlobSqls.length, 2, "DPS blobs + support-only death damage_stats");
  assert.doesNotMatch(deadBlobSqls[1], /"skills"/, "death-only query must not read skills blobs");
  assert.match(deadBlobSqls[1], /LocalSup/);
  assert.doesNotMatch(deadBlobSqls[1], /Dps1/, "reuses DPS damage_stats already decoded in query 1");
  assert.equal(deadRes.candidates[0].support.deaths, 1, "shared death subtracted from 2 leaves 1");
});

test("4. blacklist-only setup sends current-week public logs, skips 30-day lookback, and marks no historical encounter seen", async () => {
  const weekResetStart = Date.UTC(2026, 11, 23, 10, 0, 0);
  const currentClearMs = weekResetStart + 60 * 60 * 1000;
  const seenMarked = [];
  const infoLogs = [];
  let lookbackFetched = 0;
  let lookbackMarked = 0;
  let forwardedCalls = 0;

  const forwarder = {
    isConfigured: () => true,
    fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: false, blacklistEnabled: true }),
    forwardCandidates: async () => {
      forwardedCalls += 1;
      return {
        forwarded: true,
        enabled: true,
        whitelistEnabled: false,
        blacklistEnabled: true,
        passProposedCount: 0,
        nearProposedCount: 0,
        blacklistProposedCount: 1,
        totalProposedCount: 0,
        results: [{ supportName: "PubBadSup", status: "proposed", listType: "black" }],
      };
    },
  };
  const encounterClient = {
    fetchEncounterInfo: async () => ({
      ok: true,
      encounterInfo: makePublicEncounter({
        parties: { 0: ["PubBadSup", "Dps1", "Dps2", "Dps3"] },
        entityList: [
          makeSupport("PubBadSup", { deaths: 0, deathTime: 0 }),
          makePlayerDps("Dps1"),
          makePlayerDps("Dps2"),
          makePlayerDps("Dps3"),
        ],
      }),
    }),
  };
  const stateStore = {
    filterUnseenEncounterIds: async (ids) => ids,
    markEncounterSeen: async (id, reason) => { seenMarked.push({ id, reason }); },
    getPublicDailyBudget: async () => ({ dayKey: "2026-12-26", remaining: 24 }),
    recordPublicDailyProposals: async () => {},
    getMonthlyLookbackBudget: async () => ({ monthKey: "2026-12", remaining: 2 }),
    hasCompletedLookbackForWeek: async () => false,
    markLookbackCompletedForWeek: async () => { lookbackMarked += 1; },
  };

  const runner = createPublicSupportWhitelistRunner({
    forwarder,
    encounterClient,
    stateStore,
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => {
      lookbackFetched += 1;
      return [];
    },
    encounterSpacingMs: 0,
    log: { log: (...args) => infoLogs.push(args.join(" ")), warn() {} },
  });

  const summary = await runner.handleAutoManageCollected({
    discordId: "user-1",
    weekResetStart,
    collected: [{
      logs: [{
        id: "curr-enc-1",
        boss: "Abyss Lord Kazeros",
        difficulty: "Hard",
        timestamp: currentClearMs,
        isBus: false,
      }],
    }],
  });

  assert.equal(summary.ran, true);
  assert.equal(summary.blacklistProposed, 1, "pass summary must propagate blacklistProposed count");
  assert.match(infoLogs[0] || "", /proposed=0 blacklistProposed=1/, "pass log line must include blacklistProposed");
  assert.equal(forwardedCalls, 1, "current-week encounter must still forward when only blacklist is on");
  assert.equal(lookbackFetched, 0, "lookback must not fetch Bible pages when whitelist is off");
  assert.equal(lookbackMarked, 0, "lookback week cursor must not be marked when whitelist is off");
  assert.deepEqual(seenMarked.map((x) => x.id), ["curr-enc-1"]);
});

test("5. forwarder keeps Local Reader chunking while blacklist still has daily slots even after whitelist budgets fill", async () => {
  const User = {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
  };
  let callIndex = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith("/config")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, enabled: true, whitelistEnabled: false, blacklistEnabled: true }),
      };
    }
    callIndex += 1;
    // Call 1: whitelist pass + near-miss budgets exhausted, blacklist still open.
    // Call 2: blacklist budget exhausted too.
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        enabled: true,
        whitelistEnabled: true,
        blacklistEnabled: true,
        passProposedCount: 8,
        nearProposedCount: 0,
        blacklistProposedCount: callIndex === 1 ? 1 : 0,
        blacklistBudgetExhausted: callIndex === 2,
        results: [
          { supportName: "NearSup", status: "deferred", reason: "near_miss_budget_exhausted" },
          ...(callIndex === 2 ? [{ supportName: "BadSup", status: "deferred", reason: "blacklist_budget_exhausted", listType: "black" }] : []),
        ],
      }),
    };
  };

  const forwarder = createSupportWhitelistForwarder({
    User,
    baseUrl: "https://loalogs.example",
    secret: "super-secret-token-12345",
    fetchImpl,
    maxPerUserPerDay: 8,
    log: { log() {}, warn() {} },
  });

  assert.equal(typeof forwarder.fetchConfigStatus, "function");
  assert.equal(Object.hasOwn(forwarder, "fetchConfigEnabled"), false);
  const cfg = await forwarder.fetchConfigStatus();
  assert.deepEqual(cfg, { enabled: true, whitelistEnabled: false, blacklistEnabled: true });

  const firstChunk = await forwarder.forwardCandidates({
    source: "local",
    weekKey: "2026-12-23",
    reportedByDiscordId: "u-1",
    candidates: [{ support: { name: "AnySup" } }],
  });
  assert.equal(firstChunk.capReached, false, "must keep chunking while blacklist still has room");
  assert.equal(Object.hasOwn(firstChunk, "blacklistBudgetExhausted"), false);

  const secondChunk = await forwarder.forwardCandidates({
    source: "local",
    weekKey: "2026-12-23",
    reportedByDiscordId: "u-1",
    candidates: [{ support: { name: "AnySup2" } }],
  });
  assert.equal(secondChunk.capReached, true, "must stop chunking once whitelist and blacklist budgets are both exhausted");
});
