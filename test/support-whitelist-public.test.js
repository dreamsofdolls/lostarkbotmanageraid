"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const {
  hydrateDevalueIndex,
  extractEncounterInfoFromDataJson,
} = require("../bot/services/support-whitelist/devalue-hydrate");
const {
  createPublicEncounterClient,
} = require("../bot/services/support-whitelist/public-encounter-client");
const {
  computeRaidWeekKey,
  validatePublicSupportName,
  selectEligiblePublicEncounterIds,
  selectHistoricalPublicEncounters,
  extractPublicSupportCandidates,
} = require("../bot/services/support-whitelist/public-support-extractor");
const {
  createPublicSupportStateStore,
  DEFAULT_SEEN_ENCOUNTER_TTL_DAYS,
} = require("../bot/services/support-whitelist/public-state-store");
const {
  createBibleClient,
} = require("../bot/services/auto-manage/bible/client");
const {
  createPublicSupportWhitelistRunner,
  createPublicSupportWhitelistWiring,
} = require("../bot/services/support-whitelist/public-runner");
const {
  BibleRequestLimiter,
} = require("../bot/services/auto-manage/bible/rate-limit");
const {
  createAutoManageSyncService,
} = require("../bot/services/auto-manage/runtime/sync");
const { getRaidGateForBoss } = require("../bot/domain/raid-catalog");

// Build a valid SvelteKit __data.json devalue payload from a plain JS object.
function encodeDevalueDataJson(encounterInfo) {
  const data = [];
  function add(value) {
    if (value === undefined) return -1;
    const idx = data.length;
    if (value === null || typeof value !== "object") {
      data.push(value);
      return idx;
    }
    if (Array.isArray(value)) {
      const placeholder = [];
      data.push(placeholder);
      for (const item of value) placeholder.push(add(item));
      return idx;
    }
    const placeholder = {};
    data.push(placeholder);
    for (const [k, v] of Object.entries(value)) {
      placeholder[k] = add(v);
    }
    return idx;
  }
  const root = { encounterInfo: 0 };
  data.push(root);
  root.encounterInfo = add(encounterInfo);
  return {
    type: "data",
    nodes: [{ type: "data", data: [{ userData: -1 }], uses: {} }, null, { type: "data", data, uses: {} }],
  };
}

function makeBardEncounterInfo(overrides = {}) {
  const makeDps = (name, dmg, ha, brand, atk, z1_2, z1_3, z2_2, z2_3) => ({
    name,
    class: "Wildsoul",
    spec: "Ferality",
    damageStats: {
      damageDealt: dmg,
      hyperAwakeningDamage: ha,
      debuffedBySupport: brand,
      buffedBySupport: atk,
      buffedByIdentity: z1_2 + z1_3,
      buffedBy: {
        "211410": z1_2,
        "211420": z1_3,
        "214025": z2_2,
        "214028": z2_3,
      },
    },
    skills: [
      { name: "Thunder Charge", totalDamage: 4_000_000_000, special: true },
    ],
  });

  return {
    isBus: false,
    duplicate: false,
    isWeird: false,
    encounter: {
      difficulty: "Nightmare",
      currentBossName: "Corvus Tul Rak",
      encounterDamageStats: {
        misc: {
          raidClear: true,
          partyInfo: {
            0: ["Sharpshooter #1", "Artillerist #2", "Trùmfighter", "Zukiee"],
          },
        },
      },
      entityList: [
        makeDps("Sharpshooter #1", 600_000_000_000, 6_000_000_000, 580_000_000_000, 570_000_000_000, 100_000_000_000, 350_000_000_000, 100_000_000_000, 340_000_000_000),
        makeDps("Artillerist #2", 500_000_000_000, 5_000_000_000, 480_000_000_000, 470_000_000_000, 80_000_000_000, 300_000_000_000, 80_000_000_000, 290_000_000_000),
        makeDps("Trùmfighter", 400_000_000_000, 4_000_000_000, 390_000_000_000, 380_000_000_000, 70_000_000_000, 250_000_000_000, 70_000_000_000, 240_000_000_000),
        {
          name: "Zukiee",
          class: "Bard",
          spec: "Desperate Salvation",
          damageStats: { damageDealt: 5_000_000_000, hyperAwakeningDamage: 0 },
        },
      ],
    },
    ...overrides,
  };
}

// In-memory Mongoose-like collection doubles that survive across new store instances.
function createInMemoryMongoModels() {
  const seenDocs = new Map();
  const budgetDocs = new Map();
  const monthlyBudgetDocs = new Map();
  const lookbackCursorDocs = new Map();

  const SeenEncounterModel = {
    _docs: seenDocs,
    find(query) {
      const ids = query?.encounterId?.$in || [];
      const now = query?.expiresAt?.$gt || new Date(0);
      const matched = [];
      for (const id of ids) {
        const doc = seenDocs.get(id);
        if (doc && doc.expiresAt > now) matched.push({ encounterId: doc.encounterId });
      }
      return { select: () => ({ lean: async () => matched }) };
    },
    async updateOne(filter, update) {
      const id = filter.encounterId;
      seenDocs.set(id, {
        encounterId: id,
        outcome: update.$set.outcome,
        expiresAt: update.$set.expiresAt,
      });
    },
  };

  const DailyBudgetModel = {
    _docs: budgetDocs,
    findOne(query) {
      const doc = budgetDocs.get(query.dayKey) || null;
      return { select: () => ({ lean: async () => (doc ? { proposedCount: doc.proposedCount } : null) }) };
    },
    findOneAndUpdate(filter, update) {
      const dayKey = filter.dayKey;
      const prev = budgetDocs.get(dayKey) || { dayKey, proposedCount: 0, expiresAt: update.$set.expiresAt };
      const next = {
        dayKey,
        proposedCount: prev.proposedCount + (update.$inc?.proposedCount || 0),
        expiresAt: update.$set.expiresAt,
      };
      budgetDocs.set(dayKey, next);
      return { lean: async () => ({ ...next }) };
    },
  };

  const MonthlyLookbackBudgetModel = {
    _docs: monthlyBudgetDocs,
    findOne(query) {
      const doc = monthlyBudgetDocs.get(query.monthKey) || null;
      return { select: () => ({ lean: async () => (doc ? { proposedCount: doc.proposedCount } : null) }) };
    },
    findOneAndUpdate(filter, update) {
      const monthKey = filter.monthKey;
      const prev = monthlyBudgetDocs.get(monthKey) || { monthKey, proposedCount: 0, expiresAt: update.$set.expiresAt };
      const next = {
        monthKey,
        proposedCount: prev.proposedCount + (update.$inc?.proposedCount || 0),
        expiresAt: update.$set.expiresAt,
      };
      monthlyBudgetDocs.set(monthKey, next);
      return { lean: async () => ({ ...next }) };
    },
  };

  const LookbackCursorModel = {
    _docs: lookbackCursorDocs,
    findOne(query) {
      const doc = lookbackCursorDocs.get(query.discordId) || null;
      return { select: () => ({ lean: async () => (doc ? { ...doc } : null) }) };
    },
    async updateOne(filter, update) {
      lookbackCursorDocs.set(filter.discordId, {
        discordId: filter.discordId,
        lastPublicLookbackWeekKey: update.$set.lastPublicLookbackWeekKey,
        expiresAt: update.$set.expiresAt,
      });
    },
  };

  return { SeenEncounterModel, DailyBudgetModel, MonthlyLookbackBudgetModel, LookbackCursorModel };
}

function makeUserModel(registeredNames = []) {
  return {
    find: () => ({
      select: () => ({
        lean: async () => [
          { accounts: [{ characters: registeredNames.map((name) => ({ name })) }] },
        ],
      }),
    }),
  };
}

test("devalue hydrator resolves nested encounterInfo and fails closed on cycles and depth limits", () => {
  const sample = makeBardEncounterInfo();
  const encoded = encodeDevalueDataJson(sample);
  const hydrated = extractEncounterInfoFromDataJson(encoded);
  assert.equal(hydrated.encounter.currentBossName, "Corvus Tul Rak");
  assert.equal(hydrated.encounter.entityList.length, 4);
  assert.equal(hydrated.encounter.entityList[3].name, "Zukiee");

  // Cycle guard
  const cyclic = [{ a: 1 }, { b: 0 }];
  assert.throws(() => hydrateDevalueIndex(cyclic, 0), /Cycle detected/);

  // Depth guard
  const deep = [];
  for (let i = 0; i < 40; i += 1) deep.push({ next: i + 1 });
  deep.push("leaf");
  assert.throws(() => hydrateDevalueIndex(deep, 0, { maxDepth: 10 }), /Max devalue hydration depth/);

  // Negative sentinel (-1 -> undefined) & out-of-bounds fail closed
  assert.equal(hydrateDevalueIndex([{ missing: -1 }], 0).missing, undefined);
  assert.throws(() => hydrateDevalueIndex([{ bad: 99 }], 0), /Out-of-bounds/);
});

test("public encounter client enforces body size cap and fails closed on 403, non-JSON, and 429", async () => {
  const limiter = new BibleRequestLimiter(2);

  // Oversized streaming body aborted cleanly
  const oversizedClient = createPublicEncounterClient({
    bibleLimiter: limiter,
    maxBytes: 128,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.alloc(200, 65));
          controller.close();
        },
      }),
    }),
  });
  const overRes = await oversizedClient.fetchEncounterInfo("TB0zuGl");
  assert.equal(overRes.ok, false);
  assert.equal(overRes.kind, "oversized");

  // Cloudflare 403 -> blocked_or_non_json
  const blockedClient = createPublicEncounterClient({
    bibleLimiter: limiter,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: { get: () => "text/html" },
      body: { cancel: async () => {} },
    }),
  });
  const blockedRes = await blockedClient.fetchEncounterInfo("TB0zuGl");
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.kind, "blocked_or_non_json");

  // HTML challenge page with 200 -> blocked_or_non_json
  const challengeClient = createPublicEncounterClient({
    bibleLimiter: limiter,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "text/html; charset=utf-8" },
      body: { cancel: async () => {} },
    }),
  });
  const challengeRes = await challengeClient.fetchEncounterInfo("TB0zuGl");
  assert.equal(challengeRes.ok, false);
  assert.equal(challengeRes.kind, "blocked_or_non_json");

  // HTTP 429 opens real BibleRequestLimiter backoff and returns rate_limited
  const rateLimitLimiter = new BibleRequestLimiter(2, {
    log: { warn: () => {} },
    defaultBackoffMs: 5_000,
  });
  const rateLimitedClient = createPublicEncounterClient({
    bibleLimiter: rateLimitLimiter,
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === "retry-after" ? "5" : null) },
      body: { cancel: async () => {} },
    }),
  });
  const rlRes = await rateLimitedClient.fetchEncounterInfo("TB0zuGl");
  assert.equal(rlRes.ok, false);
  assert.equal(rlRes.kind, "rate_limited");
  assert.ok(rateLimitLimiter.getBackoffRemainingMs() > 0, "global Bible 429 backoff opened");
});

test("public support extractor validates flags, support names, anonymous DPS, and exact LOA Logs denominator", () => {
  // Support name validation
  assert.equal(validatePublicSupportName("Zukiee"), "Zukiee");
  assert.equal(validatePublicSupportName("Trùmfighter"), "Trùmfighter");
  assert.equal(validatePublicSupportName("Paladin #1"), "");
  assert.equal(validatePublicSupportName("<@123456789012345678>"), "");
  assert.equal(validatePublicSupportName("[bad](https://x.com)"), "");
  assert.equal(validatePublicSupportName("Name With Spaces"), "");
  assert.equal(validatePublicSupportName("A".repeat(25)), "");

  // Fail-closed encounter flags
  for (const [field, expected] of [["isBus", "is_bus"], ["duplicate", "duplicate"], ["isWeird", "is_weird"]]) {
    const res = extractPublicSupportCandidates(makeBardEncounterInfo({ [field]: true }), {
      encounterId: "TB0zuGl",
      resolveRaidGate: getRaidGateForBoss,
    });
    assert.equal(res.eligible, false);
    assert.equal(res.reason, expected);
  }
  const notCleared = makeBardEncounterInfo();
  notCleared.encounter.encounterDamageStats.misc.raidClear = false;
  assert.equal(
    extractPublicSupportCandidates(notCleared, { encounterId: "TB0zuGl", resolveRaidGate: getRaidGateForBoss }).reason,
    "not_cleared"
  );

  // Valid Bard clear with anonymous DPS + special:true skill subtracted from denominator (matching Bible)
  const extracted = extractPublicSupportCandidates(makeBardEncounterInfo(), {
    encounterId: "TB0zuGl",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(extracted.eligible, true);
  assert.equal(extracted.candidates.length, 1);
  const cand = extracted.candidates[0];
  assert.equal(cand.support.name, "Zukiee");
  assert.equal(cand.support.className, "Bard");
  assert.equal(cand.logsUrl, "https://lostark.bible/logs/TB0zuGl");
  // Denominator = 600B - 6B (HA) - 4B (special:true) = 590B
  assert.equal(cand.dpsRows[0].totalDmg, 590_000_000_000);
  assert.equal(cand.dpsRows[0].bardZ.effectiveDenom, 590_000_000_000);
  assert.deepEqual(cand.dpsRows[0].bardZ.z1, { b1: 0, b2: 100_000_000_000, b3: 350_000_000_000 });
  assert.deepEqual(cand.dpsRows[0].bardZ.z2, { b1: 0, b2: 100_000_000_000, b3: 340_000_000_000 });

  // Anonymous support is dropped
  const anonSup = makeBardEncounterInfo();
  anonSup.encounter.encounterDamageStats.misc.partyInfo[0][3] = "Bard #1";
  anonSup.encounter.entityList[3].name = "Bard #1";
  const anonRes = extractPublicSupportCandidates(anonSup, {
    encounterId: "TB0zuGl",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(anonRes.eligible, true);
  assert.equal(anonRes.candidates.length, 0);

  // Pre-filter skips bus, prior week, Solo/Normal, and dedupes IDs
  const weekResetMs = Date.UTC(2026, 11, 2, 10, 0, 0); // Wed 2026-12-02 10:00 UTC
  const inWeekMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const priorWeekMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const selected = selectEligiblePublicEncounterIds(
    [{
      logs: [
        { id: "enc1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false },
        { id: "enc1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false },
        { id: "encBus", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: true },
        { id: "encOld", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: priorWeekMs, isBus: false },
        { id: "encNormal", boss: "Corvus Tul Rak", difficulty: "Normal", timestamp: inWeekMs, isBus: false },
      ],
    }],
    { weekResetStartMs: weekResetMs, resolveRaidGate: getRaidGateForBoss }
  );
  assert.equal(selected.weekKey, computeRaidWeekKey(weekResetMs));
  assert.deepEqual(selected.encounterIds, ["enc1"]);
});

test("Phase 2 runner enforces single-flight, abort on 429/403 without marking seen, and Mongo-persisted cap across restarts", async () => {
  const weekResetMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const inWeekMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const collected = [{
    logs: [
      { id: "encA", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false },
      { id: "encB", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false },
      { id: "encC", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false },
    ],
  }];

  // 1. Single-flight: overlapping second trigger skips immediately
  const models1 = createInMemoryMongoModels();
  let releaseFetch;
  let resolveFetchStarted;
  const fetchStarted = new Promise((resolve) => { resolveFetchStarted = resolve; });
  const runner1 = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: true, enabled: true, proposedCount: 0, skippedGuildMembers: 0 }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => {
        resolveFetchStarted();
        await new Promise((r) => { releaseFetch = r; });
        return { ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 };
      },
    },
    stateStore: createPublicSupportStateStore({ ...models1, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    log: { warn: () => {} },
  });

  const first = runner1.handleAutoManageCollected({
    discordId: "111",
    weekResetStart: weekResetMs,
    collected: [{ logs: [collected[0].logs[0]] }],
  });
  await fetchStarted;
  const second = await runner1.handleAutoManageCollected({
    discordId: "222",
    weekResetStart: weekResetMs,
    collected,
  });
  assert.equal(second.ran, false);
  assert.equal(second.reason, "already_running");
  releaseFetch();
  const firstResult = await first;
  assert.equal(firstResult.ran, true);
  assert.equal(firstResult.fetched, 1);

  // 2. Abort on 429: logs once, stops batch, does NOT mark seen so retry works
  const models2 = createInMemoryMongoModels();
  const warnings = [];
  const fetchedIds = [];
  const runner429 = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: true, enabled: true, proposedCount: 0 }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => {
        fetchedIds.push(id);
        return { ok: false, kind: "rate_limited", status: 429, message: "HTTP 429" };
      },
    },
    stateStore: createPublicSupportStateStore({ ...models2, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    log: { warn: (msg) => warnings.push(msg) },
  });
  const res429 = await runner429.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected });
  assert.equal(res429.abortedReason, "rate_limited");
  assert.deepEqual(fetchedIds, ["encA"]);
  assert.equal(warnings.length, 1);
  assert.equal(models2.SeenEncounterModel._docs.size, 0, "429 encounter must NOT be marked seen");

  // 3. Mongo-persisted daily cap survives a simulated process restart
  const models3 = createInMemoryMongoModels();
  const forwardedBudgets = [];
  const makeRestartedRunner = () => createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async (req) => {
        forwardedBudgets.push(req.maxProposalsOverride);
        const proposed = req.maxProposalsOverride > 0 ? 1 : 0;
        return { forwarded: true, enabled: true, proposedCount: proposed };
      },
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => ({
        ok: true,
        encounterId: id,
        encounterInfo: makeBardEncounterInfo(),
        bytes: 100,
      }),
    },
    stateStore: createPublicSupportStateStore({ ...models3, dailyCap: 2, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    maxEncountersPerPass: 5,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    log: { warn: () => {} },
  });

  // Process instance 1 consumes 2 of 2 daily proposals (encA + encB), encC gets maxProposalsOverride=0
  const r1 = makeRestartedRunner();
  const out1 = await r1.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected });
  assert.equal(out1.proposed, 2);
  assert.deepEqual(forwardedBudgets, [2, 1, 0]);
  assert.equal(models3.SeenEncounterModel._docs.size, 3);

  // Process instance 2 (fresh runner after restart) still sees 0 remaining budget for a new encD
  const r2 = makeRestartedRunner();
  await r2.handleAutoManageCollected({
    discordId: "111",
    weekResetStart: weekResetMs,
    collected: [{ logs: [{ id: "encD", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false }] }],
  });
  // 4. Feature disabled (/config enabled=false) makes ZERO __data.json calls and caches for TTL
  const models4 = createInMemoryMongoModels();
  let configCalls = 0;
  let encFetchCalls = 0;
  let now = inWeekMs;
  const runnerOff = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => { configCalls += 1; return { enabled: false, whitelistEnabled: false, blacklistEnabled: false }; },
      forwardCandidates: async () => { throw new Error("must not forward when disabled"); },
    },
    encounterClient: {
      fetchEncounterInfo: async () => { encFetchCalls += 1; return { ok: true, encounterInfo: makeBardEncounterInfo() }; },
    },
    stateStore: createPublicSupportStateStore({ ...models4, nowFn: () => now }),
    resolveRaidGate: getRaidGateForBoss,
    configCacheTtlMs: 60_000,
    nowFn: () => now,
    log: { warn: () => {} },
  });
  const off1 = await runnerOff.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected });
  const off2 = await runnerOff.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected });
  assert.equal(off1.reason, "feature_disabled");
  assert.equal(off2.reason, "feature_disabled");
  assert.equal(configCalls, 1, "config result cached for TTL");
  assert.equal(encFetchCalls, 0, "zero __data.json calls when disabled");

  // 5. Abort on 403 does NOT mark seen + maxEncountersPerPass=5 enforces 1500ms spacing
  const models5 = createInMemoryMongoModels();
  const waits = [];
  const sevenLogs = [{
    logs: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"].map((id) => ({
      id,
      boss: "Corvus Tul Rak",
      difficulty: "Nightmare",
      timestamp: inWeekMs,
      isBus: false,
    })),
  }];
  const seenFetchOrder = [];
  const runnerCap = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: true, enabled: true, proposedCount: 0 }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => {
        seenFetchOrder.push(id);
        return { ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 };
      },
    },
    stateStore: createPublicSupportStateStore({ ...models5, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    maxEncountersPerPass: 5,
    encounterSpacingMs: 1500,
    waitFn: async (ms) => { waits.push(ms); },
    log: { warn: () => {} },
  });
  const capOut = await runnerCap.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected: sevenLogs });
  assert.equal(capOut.fetched, 5);
  assert.deepEqual(seenFetchOrder, ["e1", "e2", "e3", "e4", "e5"]);
  assert.deepEqual(waits, [1500, 1500, 1500, 1500]);

  // 5b. Default maxEncountersPerPass is 12 (even count so G1+G2 pairs stay together)
  const modelsDefaultCap = createInMemoryMongoModels();
  const fourteenLogs = [{
    logs: Array.from({ length: 14 }, (_, idx) => ({
      id: `d${idx + 1}`,
      boss: "Corvus Tul Rak",
      difficulty: "Nightmare",
      timestamp: inWeekMs,
      isBus: false,
    })),
  }];
  const defaultFetchOrder = [];
  const runnerDefaultCap = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: true, enabled: true, proposedCount: 0 }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => {
        defaultFetchOrder.push(id);
        return { ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 };
      },
    },
    stateStore: createPublicSupportStateStore({ ...modelsDefaultCap, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    encounterSpacingMs: 0,
    log: { log: () => {}, warn: () => {} },
  });
  const defaultCapOut = await runnerDefaultCap.handleAutoManageCollected({
    discordId: "111",
    weekResetStart: weekResetMs,
    collected: fourteenLogs,
  });
  assert.equal(defaultCapOut.fetched, 12);
  assert.equal(defaultFetchOrder.length, 12);

  const models6 = createInMemoryMongoModels();
  const runner403 = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: true, enabled: true, proposedCount: 0 }),
    },
    encounterClient: {
      fetchEncounterInfo: async () => ({ ok: false, kind: "blocked_or_non_json", status: 403, message: "HTTP 403" }),
    },
    stateStore: createPublicSupportStateStore({ ...models6, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    log: { warn: () => {} },
  });
  const res403 = await runner403.handleAutoManageCollected({ discordId: "111", weekResetStart: weekResetMs, collected });
  assert.equal(res403.abortedReason, "blocked_or_non_json");
  assert.equal(models6.SeenEncounterModel._docs.size, 0, "403 encounter must NOT be marked seen");

  // 6. Forwarder logs once on /config HTTP 401 so a secret mismatch never stays silent
  const { createSupportWhitelistForwarder } = require("../bot/services/support-whitelist/forwarder");
  const authWarnings = [];
  const authForwarder = createSupportWhitelistForwarder({
    User: makeUserModel([]),
    baseUrl: "https://loalogs.example.com",
    secret: "valid-secret-at-least-16-chars",
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) }),
    log: { warn: (msg) => authWarnings.push(msg) },
  });
  assert.equal(await authForwarder.fetchConfigStatus(), null);
  assert.equal(await authForwarder.fetchConfigStatus(), null);
  assert.equal(authWarnings.length, 1, "logs 401 secret mismatch once");
  assert.match(authWarnings[0], /HTTP 401/);
});

test("production wiring (createPublicSupportWhitelistWiring + commitAutoManageCollected) runs end-to-end with zero stubbed forwarder", async () => {
  const receivedCalls = [];
  const sampleInfo = makeBardEncounterInfo();
  // Add a second party with a registered guild support who must be stripped.
  sampleInfo.encounter.encounterDamageStats.misc.partyInfo[1] = ["Dps1", "Dps2", "Dps3", "GuildPaladin"];
  sampleInfo.encounter.entityList.push(
    { name: "Dps1", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 }, skills: {} },
    { name: "Dps2", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 }, skills: {} },
    { name: "Dps3", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 }, skills: {} },
    { name: "GuildPaladin", class: "Paladin", spec: "Blessed Aura", damageStats: { damageDealt: 1_000, hyperAwakeningDamage: 0 } }
  );
  const devalueJson = JSON.stringify(encodeDevalueDataJson(sampleInfo));

  const routes = Object.freeze({
    "/logs/TB0zuGl/__data.json": () => devalueJson,
    "/internal/whitelist-sup-auto/config": (req) => {
      receivedCalls.push({ path: req.url, auth: req.headers.authorization });
      return JSON.stringify({ ok: true, enabled: true });
    },
    "/internal/whitelist-sup-auto/evaluate": (req, bodyStr) => {
      const parsed = JSON.parse(bodyStr);
      receivedCalls.push({ path: req.url, auth: req.headers.authorization, body: parsed });
      return JSON.stringify({
        ok: true,
        enabled: true,
        results: parsed.candidates.map((c) => ({ supportName: c.support.name, status: "proposed" })),
      });
    },
  });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (!Object.hasOwn(routes, req.url)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(routes[req.url](req, bodyStr));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const secret = "phase2-production-wiring-secret-32chars";
  const models = createInMemoryMongoModels();
  const weekResetMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const inWeekMs = Date.UTC(2026, 11, 6, 12, 0, 0);

  try {
    const User = {
      ...makeUserModel(["GuildPaladin"]),
      findOne: async () => ({
        discordId: "998877665544332211",
        autoManageEnabled: true,
        localSyncEnabled: false,
        accounts: [],
        save: async () => {},
        toObject: () => ({ discordId: "998877665544332211" }),
      }),
    };

    const runner = createPublicSupportWhitelistWiring({
      User,
      bibleLimiter: new BibleRequestLimiter(2),
      resolveRaidGate: getRaidGateForBoss,
      env: {
        LOALOGS_AUTO_WHITELIST_URL: baseUrl,
        INTERNAL_API_SECRET: secret,
      },
      bibleOrigin: baseUrl,
      SeenEncounterModel: models.SeenEncounterModel,
      DailyBudgetModel: models.DailyBudgetModel,
      MonthlyLookbackBudgetModel: models.MonthlyLookbackBudgetModel,
      LookbackCursorModel: models.LookbackCursorModel,
      encounterSpacingMs: 0,
      waitFn: async () => {},
      nowFn: () => inWeekMs,
      log: { warn: () => {}, log: () => {} },
    });

    let hookDone;
    const hookPromise = new Promise((resolve) => { hookDone = resolve; });
    const { commitAutoManageCollected } = createAutoManageSyncService({
      User,
      saveWithRetry: (fn) => fn(),
      ensureFreshWeek: () => {},
      applyAutoManageCollected: () => ({ perChar: [{ ok: true, applied: 1 }] }),
      onAutoManageCollected: (payload) => runner.handleAutoManageCollected(payload).then(hookDone),
    });

    const collected = [{
      logs: [{ id: "TB0zuGl", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false }],
    }];
    const committed = await commitAutoManageCollected("998877665544332211", weekResetMs, collected);
    assert.ok(committed.status === "synced-with-delta" || committed.status === "synced-no-delta");

    const passOutcome = await hookPromise;
    assert.equal(passOutcome.ran, true);
    assert.equal(passOutcome.fetched, 1);
    assert.equal(passOutcome.proposed, 1);

    assert.equal(receivedCalls.length, 2);
    assert.equal(receivedCalls[0].path, "/internal/whitelist-sup-auto/config");
    assert.equal(receivedCalls[0].auth, `Bearer ${secret}`);
    assert.equal(receivedCalls[1].path, "/internal/whitelist-sup-auto/evaluate");
    assert.equal(receivedCalls[1].auth, `Bearer ${secret}`);
    assert.equal(receivedCalls[1].body.source, "public");
    assert.equal(receivedCalls[1].body.reportedByDiscordId, "998877665544332211");
    assert.equal(receivedCalls[1].body.maxProposals, 24);
    assert.equal(receivedCalls[1].body.candidates.length, 1, "GuildPaladin stripped, Zukiee kept");
    assert.equal(receivedCalls[1].body.candidates[0].gate, "G2");
    assert.equal(receivedCalls[1].body.candidates[0].support.name, "Zukiee");
    assert.equal(receivedCalls[1].body.candidates[0].logsUrl, "https://lostark.bible/logs/TB0zuGl");
    assert.equal(models.SeenEncounterModel._docs.get("TB0zuGl")?.outcome, "forwarded");
    assert.equal(models.DailyBudgetModel._docs.get("2026-12-06")?.proposedCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Phase 2 pre-filter counts Belgardin Normal, and drops Act 4 Hard and Belgardin Solo", () => {
  const weekResetMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const inWeekMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const selected = selectEligiblePublicEncounterIds(
    [{
      logs: [
        { id: "belNor", boss: "Belgardin, Arbiter of Death", difficulty: "Normal", timestamp: inWeekMs, isBus: false },
        { id: "act4Hard", boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard", timestamp: inWeekMs, isBus: false },
        { id: "belSolo", boss: "Phaetus An Kragma", difficulty: "Solo", timestamp: inWeekMs, isBus: false },
        { id: "belHard", boss: "Phaetus An Kragma", difficulty: "Hard", timestamp: inWeekMs, isBus: false },
      ],
    }],
    { weekResetStartMs: weekResetMs, resolveRaidGate: getRaidGateForBoss }
  );
  assert.deepEqual(selected.encounterIds, ["belNor", "belHard"]);
});

test("Phase 2 runner emits one concise pass summary log with backlog and guild-member skip counts", async () => {
  const weekResetMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const inWeekMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const models = createInMemoryMongoModels();
  const infoLogs = [];
  const forwardResponses = [
    { forwarded: true, enabled: true, proposedCount: 1, skippedGuildMembers: 1 },
    { forwarded: false, reason: "all_guild_members", skippedGuildMembers: 2 },
    { forwarded: true, enabled: true, proposedCount: 0, skippedGuildMembers: 0 },
    { forwarded: true, enabled: true, proposedCount: 0, skippedGuildMembers: 0 },
  ];
  let forwardIdx = 0;

  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => forwardResponses[forwardIdx++],
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => {
        if (id === "eNoCand") {
          const anon = makeBardEncounterInfo();
          anon.encounter.encounterDamageStats.misc.partyInfo[0][3] = "Bard #1";
          anon.encounter.entityList[3].name = "Bard #1";
          return { ok: true, encounterId: id, encounterInfo: anon, bytes: 100 };
        }
        return { ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 };
      },
    },
    stateStore: createPublicSupportStateStore({ ...models, nowFn: () => inWeekMs }),
    resolveRaidGate: getRaidGateForBoss,
    maxEncountersPerPass: 5,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => inWeekMs,
    log: {
      log: (...args) => infoLogs.push(args.join(" ")),
      warn: () => {},
    },
  });

  // 1. no_eligible_logs stays silent so daily 00:00 syncs do not spam logs
  await runner.handleAutoManageCollected({
    discordId: "998877665544332211",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(infoLogs.length, 0);

  // 2. 7 unseen eligible encounters capped to batch=5 with mixed outcomes
  const sevenCollected = [{
    logs: ["e1", "e2", "eNoCand", "e4", "e5", "e6", "e7"].map((id) => ({
      id,
      boss: "Corvus Tul Rak",
      difficulty: "Nightmare",
      timestamp: inWeekMs,
      isBus: false,
    })),
  }];
  await runner.handleAutoManageCollected({
    discordId: "998877665544332211",
    weekResetStart: weekResetMs,
    collected: sevenCollected,
  });
  assert.equal(infoLogs.length, 1);
  assert.match(infoLogs[0], /\[support-whitelist-public\] pass outcome=completed/);
  assert.match(infoLogs[0], /eligible=7 unseen=7 batch=5/);
  assert.match(infoLogs[0], /fetched=5 forwarded=3 proposed=1/);
  assert.match(infoLogs[0], /allGuildMembers=1 skippedGuildMembers=3/);
  assert.match(infoLogs[0], /noCandidates=1/);
  assert.equal(infoLogs[0].includes("998877665544332211"), false, "never log Discord IDs");

  // 3. Re-running with only already-seen encounters logs all_seen
  await runner.handleAutoManageCollected({
    discordId: "998877665544332211",
    weekResetStart: weekResetMs,
    collected: [{ logs: sevenCollected[0].logs.slice(0, 5) }],
  });
  assert.equal(infoLogs.length, 2);
  assert.match(infoLogs[1], /\[support-whitelist-public\] pass outcome=all_seen eligible=5 unseen=0 batch=0/);
});

test("public support extractor ignores non-PLAYER entities sharing a player name", () => {
  const info = makeBardEncounterInfo();
  info.encounter.entityList.unshift({
    name: "Zukiee",
    entityType: "ESTHER",
    class: "Esther",
    classId: 0,
    spec: "",
    damageStats: { damageDealt: 10 },
  });
  const res = extractPublicSupportCandidates(info, {
    encounterId: "TB0zuGl",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(res.eligible, true);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].support.name, "Zukiee");
});

test("G7/R3: seen TTL is 35 days, fetchBibleLogsSince stops at sinceMs/maxPages, and selectHistoricalPublicEncounters tags per-encounter weekKey", async () => {
  assert.equal(DEFAULT_SEEN_ENCOUNTER_TTL_DAYS, 35);

  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const sinceMs = nowMs - 30 * 24 * 60 * 60 * 1000;

  // fetchBibleLogsSince stops early once a page contains an entry older than sinceMs.
  const fetchedPages = [];
  const bibleClient = createBibleClient({
    bibleLimiter: new BibleRequestLimiter(2),
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      fetchedPages.push(body.page);
      const pageLogs = body.page === 1
        ? Array.from({ length: 25 }, (_, i) => ({ id: `p1-${i}`, timestamp: nowMs - i * 3600_000 }))
        : Array.from({ length: 25 }, (_, i) => ({
            id: `p2-${i}`,
            timestamp: i === 24 ? sinceMs - 1000 : nowMs - 20 * 24 * 3600_000,
          }));
      return new Response(JSON.stringify(pageLogs), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const paged = await bibleClient.fetchBibleLogsSince({
    serial: "sn1",
    cid: "1",
    rid: "2",
    className: "Paladin",
    sinceMs,
    maxPages: 5,
  });
  assert.deepEqual(fetchedPages, [1, 2], "stops after page containing entry older than sinceMs");
  assert.equal(paged.length, 50);

  // selectHistoricalPublicEncounters excludes current-week and >30d logs, keeps 1..30d logs with own weekKey.
  const prevWeekMs = Date.UTC(2026, 11, 5, 12, 0, 0); // week 2026-12-02
  const twoWeeksAgoMs = Date.UTC(2026, 10, 28, 12, 0, 0); // week 2026-11-25
  const tooOldMs = nowMs - 31 * 24 * 60 * 60 * 1000;
  const selected = selectHistoricalPublicEncounters(
    [{
      logs: [
        { id: "curr", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: nowMs, isBus: false },
        { id: "prev1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs, isBus: false },
        { id: "older1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: twoWeeksAgoMs, isBus: false },
        { id: "busOld", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs, isBus: true },
        { id: "tooOld", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: tooOldMs, isBus: false },
      ],
    }],
    { weekResetStartMs: weekResetMs, nowMs, resolveRaidGate: getRaidGateForBoss }
  );
  assert.deepEqual(selected.encounters, [
    { encounterId: "prev1", weekKey: "2026-12-02" },
    { encounterId: "older1", weekKey: "2026-11-25" },
  ]);
});

test("G5/G7/R2/R3: near-miss skips 24/day pass cap, deferred stays unseen, and weekly lookback obeys 2/month cap before Bible paging", async () => {
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const prevWeekMs = Date.UTC(2026, 11, 5, 12, 0, 0);
  const models = createInMemoryMongoModels();
  const stateStore = createPublicSupportStateStore({ ...models, nowFn: () => nowMs });

  const forwardCalls = [];
  let lookbackFetches = 0;

  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async (batch) => {
        forwardCalls.push(batch);
        const logsUrl = String(batch.candidates[0]?.logsUrl || "");
        if (batch.isHistorical) {
          if (logsUrl.endsWith("/hist1")) {
            return {
              forwarded: true, enabled: true, proposedCount: 1, passProposedCount: 1, nearProposedCount: 0, totalProposedCount: 1,
              results: [{ status: "proposed", tier: "pass" }],
            };
          }
          if (logsUrl.endsWith("/hist2")) {
            return {
              forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 1, totalProposedCount: 1,
              results: [{ status: "proposed", tier: "near" }],
            };
          }
          return {
            forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 0, totalProposedCount: 0,
            results: [{ status: "deferred", reason: "historical_budget_exhausted" }],
          };
        }
        if (logsUrl.endsWith("/currNear")) {
          return {
            forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 1, totalProposedCount: 1,
            results: [{ status: "proposed", tier: "near" }],
          };
        }
        return {
          forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 0, totalProposedCount: 0,
          results: [{ status: "deferred", reason: "proposal_budget_exhausted" }],
        };
      },
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => ({ ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 }),
    },
    stateStore,
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => {
      lookbackFetches += 1;
      return [{
        logs: [
          { id: "hist1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs, isBus: false },
          { id: "hist2", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs - 1000, isBus: false },
          { id: "hist3", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs - 2000, isBus: false },
        ],
      }];
    },
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => nowMs,
    log: { log: () => {}, warn: () => {} },
  });

  await runner.handleAutoManageCollected({
    discordId: "member-1",
    weekResetStart: weekResetMs,
    collected: [{
      logs: [
        { id: "currNear", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: nowMs, isBus: false },
        { id: "currDef", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: nowMs - 1000, isBus: false },
      ],
    }],
  });

  // 1. Current-week near-miss did NOT increment the 24/day public pass budget.
  const dailyBudget = await stateStore.getPublicDailyBudget();
  assert.equal(dailyBudget.used, 0, "R2: near-miss must not consume 24/day public pass budget");

  // 2. Deferred current-week encounter stays unseen!
  assert.equal(models.SeenEncounterModel._docs.has("currNear"), true);
  assert.equal(models.SeenEncounterModel._docs.has("currDef"), false, "R3: deferred encounter must stay unseen");

  // 3. Lookback ran once, forwarded hist1 (pass) + hist2 (near) = 2/2 monthly cap, and stopped BEFORE touching hist3!
  assert.equal(lookbackFetches, 1);
  const histCalls = forwardCalls.filter((c) => c.isHistorical);
  assert.equal(histCalls.length, 2, "R3: stops immediately once monthly budget reaches 0");
  assert.equal(histCalls[0].weekKey, "2026-12-02");
  assert.equal(histCalls[0].maxHistoricalProposals, 2);
  assert.equal(histCalls[1].maxHistoricalProposals, 1);
  assert.equal(models.SeenEncounterModel._docs.has("hist3"), false, "R3: unprocessed hist3 stays unseen");
  assert.equal((await stateStore.getMonthlyLookbackBudget()).remaining, 0);

  // 4. Another member syncing in the same month triggers ZERO Bible lookback fetches because monthly remaining is 0!
  await runner.handleAutoManageCollected({
    discordId: "member-2",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(lookbackFetches, 1, "R3: monthly remaining 0 checked BEFORE any Bible paging");
});

test("review follow-ups: 35d stored expiresAt, maxPages=5 cap, weekly cursor skips repeat, 429 aborts without stamping cursor, mixed pass+near counts 1 pass, and default fetcher reads User.class", async () => {
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const prevWeekMs = Date.UTC(2026, 11, 5, 12, 0, 0);
  const models = createInMemoryMongoModels();
  const stateStore = createPublicSupportStateStore({ ...models, nowFn: () => nowMs });

  // 1. Stored seen-encounter expiresAt is 35 days from nowMs.
  await stateStore.markEncounterSeen("ttlCheck", "forwarded");
  assert.equal(
    models.SeenEncounterModel._docs.get("ttlCheck").expiresAt.getTime(),
    nowMs + 35 * 24 * 60 * 60 * 1000,
  );

  // 2. fetchBibleLogsSince stops strictly at maxPages=5 even when all pages stay within sinceMs.
  const maxPagesFetched = [];
  const capClient = createBibleClient({
    bibleLimiter: new BibleRequestLimiter(2),
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      maxPagesFetched.push(body.page);
      const logs = Array.from({ length: 25 }, (_, i) => ({
        id: `mp-${body.page}-${i}`,
        timestamp: nowMs - ((body.page - 1) * 25 + i) * 60_000,
      }));
      return new Response(JSON.stringify(logs), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await capClient.fetchBibleLogsSince({
    serial: "sn1",
    cid: "1",
    rid: "2",
    className: "Paladin",
    sinceMs: nowMs - 30 * 24 * 60 * 60 * 1000,
    maxPages: 5,
  });
  assert.deepEqual(maxPagesFetched, [1, 2, 3, 4, 5]);

  // 3. Weekly cursor skips repeat same-week lookback while monthly budget > 0; 429 abort does NOT stamp cursor;
  //    mixed pass+near current-week result increments daily public budget by 1 pass only.
  const lookbackArgs = [];
  let shouldThrow429 = true;
  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({
        forwarded: true,
        enabled: true,
        proposedCount: 1,
        passProposedCount: 1,
        nearProposedCount: 1,
        totalProposedCount: 2,
        results: [
          { status: "proposed", tier: "pass" },
          { status: "proposed", tier: "near" },
        ],
      }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => ({ ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 }),
    },
    stateStore,
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async (args) => {
      lookbackArgs.push(args);
      if (shouldThrow429) {
        const err = new Error("Bible logs API returned HTTP 429");
        err.status = 429;
        throw err;
      }
      return [{ logs: [] }];
    },
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => nowMs,
    log: { log: () => {}, warn: () => {} },
  });

  // First sync: mixed pass+near current-week encounter + 429 on lookback -> daily budget +1 only, cursor NOT stamped.
  await runner.handleAutoManageCollected({
    discordId: "member-cursor",
    weekResetStart: weekResetMs,
    collected: [{
      logs: [{ id: "mixedEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: nowMs, isBus: false }],
    }],
  });
  assert.equal((await stateStore.getPublicDailyBudget()).used, 1, "mixed pass+near counts only 1 pass into 24/day cap");
  assert.equal(lookbackArgs.length, 1);
  assert.equal(lookbackArgs[0].maxPages, 5);
  assert.equal(lookbackArgs[0].sinceMs, nowMs - 30 * 24 * 60 * 60 * 1000);
  assert.equal(await stateStore.hasCompletedLookbackForWeek("member-cursor", "2026-12-09"), false, "429 abort must not stamp weekly cursor");

  // Second sync: 429 cleared -> lookback retries and stamps cursor.
  shouldThrow429 = false;
  await runner.handleAutoManageCollected({
    discordId: "member-cursor",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(lookbackArgs.length, 2);
  assert.equal(await stateStore.hasCompletedLookbackForWeek("member-cursor", "2026-12-09"), true);

  // Third sync in same week (monthly budget still 2/2 remaining) -> ZERO lookback fetches!
  await runner.handleAutoManageCollected({
    discordId: "member-cursor",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(lookbackArgs.length, 2, "weekly cursor suppresses repeat same-week lookback");

  // 4. Default lookback fetcher in createPublicSupportWhitelistWiring reads User.class first, sends maxPages=5, and rethrows 429.
  const bibleRequests = [];
  let failWith429 = false;
  const FakeUser = {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
    findOne: () => ({
      select: () => ({
        lean: async () => ({
          accounts: [{
            characters: [{
              bibleSerial: "sn-user",
              bibleCid: 42,
              bibleRid: 99,
              class: "Paladin",
              className: "StaleClass",
            }],
          }],
        }),
      }),
    }),
  };
  const wiredModels = createInMemoryMongoModels();
  const wiredRunner = createPublicSupportWhitelistWiring({
    User: FakeUser,
    bibleLimiter: new BibleRequestLimiter(2),
    resolveRaidGate: getRaidGateForBoss,
    env: {
      LOALOGS_AUTO_WHITELIST_URL: "https://loalogs.example",
      INTERNAL_API_SECRET: "shared-secret-value-1234567890",
    },
    fetchImpl: async (url, opts) => {
      if (String(url).includes("/config")) {
        return new Response(JSON.stringify({ ok: true, enabled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (String(url).includes("/api/character/logs")) {
        bibleRequests.push(JSON.parse(opts.body));
        if (failWith429) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(JSON.stringify([
          { id: "oldFromDefault", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs, isBus: false },
        ]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, enabled: true, results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    SeenEncounterModel: wiredModels.SeenEncounterModel,
    DailyBudgetModel: wiredModels.DailyBudgetModel,
    MonthlyLookbackBudgetModel: wiredModels.MonthlyLookbackBudgetModel,
    LookbackCursorModel: wiredModels.LookbackCursorModel,
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => nowMs,
    log: { log: () => {}, warn: () => {} },
  });

  failWith429 = true;
  const abortedRun = await wiredRunner.handleAutoManageCollected({
    discordId: "wired-member",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(abortedRun.abortedReason, "rate_limited");
  assert.equal(bibleRequests.length, 1);
  assert.equal(bibleRequests[0].className, "Paladin", "reads character.class before stale className");
  assert.equal(wiredModels.LookbackCursorModel._docs.has("wired-member"), false, "default fetcher 429 aborts without stamping cursor");

  // 5. In-loop encounter rate_limited abort inside lookback loop must NOT stamp weekly cursor (pins :339 guard).
  const loopModels = createInMemoryMongoModels();
  const loopStore = createPublicSupportStateStore({ ...loopModels, nowFn: () => nowMs });
  let loopLookbackCalls = 0;
  let encounterRateLimited = true;
  const loopRunner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({
        forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 0, totalProposedCount: 0, results: [],
      }),
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => (encounterRateLimited
        ? { ok: false, kind: "rate_limited", message: "HTTP 429" }
        : { ok: true, encounterId: id, encounterInfo: makeBardEncounterInfo(), bytes: 100 }),
    },
    stateStore: loopStore,
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => {
      loopLookbackCalls += 1;
      return [{
        logs: [{ id: "inLoopEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: prevWeekMs, isBus: false }],
      }];
    },
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => nowMs,
    log: { log: () => {}, warn: () => {} },
  });

  const inLoopAborted = await loopRunner.handleAutoManageCollected({
    discordId: "loop-member",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(inLoopAborted.abortedReason, "rate_limited");
  assert.equal(loopLookbackCalls, 1);
  assert.equal(await loopStore.hasCompletedLookbackForWeek("loop-member", "2026-12-09"), false, "in-loop 429 abort must not stamp weekly cursor");

  // Next sync retries lookback cleanly and stamps the cursor once it succeeds.
  encounterRateLimited = false;
  await loopRunner.handleAutoManageCollected({
    discordId: "loop-member",
    weekResetStart: weekResetMs,
    collected: [{ logs: [] }],
  });
  assert.equal(loopLookbackCalls, 2);
  assert.equal(await loopStore.hasCompletedLookbackForWeek("loop-member", "2026-12-09"), true);
});

test("public selector, extractor, and runner forward clearedAtMs for current-week and lookback logs", async () => {
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const currentClearMs = Date.UTC(2026, 11, 14, 15, 30, 0);
  const lookbackClearMs = Date.UTC(2026, 11, 5, 11, 15, 0);

  const selectedCurr = selectEligiblePublicEncounterIds(
    [{ logs: [{ id: "currEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: currentClearMs, isBus: false }] }],
    { weekResetStartMs: weekResetMs, resolveRaidGate: getRaidGateForBoss }
  );
  assert.equal(selectedCurr.encounterTimestamps.currEnc, currentClearMs);

  const selectedHist = selectHistoricalPublicEncounters(
    [{ logs: [{ id: "histEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: lookbackClearMs, isBus: false }] }],
    { weekResetStartMs: weekResetMs, nowMs: currentClearMs, resolveRaidGate: getRaidGateForBoss }
  );
  assert.equal(selectedHist.encounterTimestamps.histEnc, lookbackClearMs);

  const fromOption = extractPublicSupportCandidates(makeBardEncounterInfo(), {
    encounterId: "currEnc",
    resolveRaidGate: getRaidGateForBoss,
    clearedAtMs: currentClearMs,
  });
  assert.equal(fromOption.candidates[0].clearedAtMs, currentClearMs);

  const fallbackCreatedAt = new Date(lookbackClearMs);
  const fromEncounterInfo = extractPublicSupportCandidates(
    makeBardEncounterInfo({ createdAt: fallbackCreatedAt }),
    { encounterId: "histEnc", resolveRaidGate: getRaidGateForBoss }
  );
  assert.equal(fromEncounterInfo.candidates[0].clearedAtMs, lookbackClearMs);

  const forwardedBatches = [];
  const models = createInMemoryMongoModels();
  const stateStore = createPublicSupportStateStore({ ...models, nowFn: () => currentClearMs });
  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async (payload) => {
        forwardedBatches.push(payload);
        return {
          forwarded: true, enabled: true, proposedCount: 0, passProposedCount: 0, nearProposedCount: 0, totalProposedCount: 0, results: [],
        };
      },
    },
    encounterClient: {
      fetchEncounterInfo: async (id) => ({
        ok: true,
        encounterId: id,
        encounterInfo: makeBardEncounterInfo(),
        bytes: 100,
      }),
    },
    stateStore,
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => [{
      logs: [{ id: "histEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: lookbackClearMs, isBus: false }],
    }],
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => currentClearMs,
    log: { log: () => {}, warn: () => {} },
  });

  await runner.handleAutoManageCollected({
    discordId: "date-member",
    weekResetStart: weekResetMs,
    collected: [{
      logs: [{ id: "currEnc", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: currentClearMs, isBus: false }],
    }],
  });

  assert.equal(forwardedBatches.length, 2);
  assert.equal(forwardedBatches[0].candidates[0].clearedAtMs, currentClearMs);
  assert.equal(forwardedBatches[1].candidates[0].clearedAtMs, lookbackClearMs);
});

test("public extractor rejects prototype-key class names safely and rejects duplicate party member names", () => {
  const protoInfo = makeBardEncounterInfo();
  protoInfo.encounter.entityList[0] = {
    ...protoInfo.encounter.entityList[0],
    class: "constructor",
    spec: "Desperate Salvation",
  };
  const protoRes = extractPublicSupportCandidates(protoInfo, {
    encounterId: "proto1",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(protoRes.eligible, true);
  assert.equal(protoRes.candidates.length, 1);

  const dupInfo = makeBardEncounterInfo();
  dupInfo.encounter.encounterDamageStats.misc.partyInfo = {
    0: ["Trùmfighter", "Trùmfighter", "Artillerist #2", "Zukiee"],
  };
  const dupRes = extractPublicSupportCandidates(dupInfo, {
    encounterId: "dup1",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(dupRes.eligible, true);
  assert.equal(dupRes.candidates.length, 0, "duplicate member names in partyInfo must fail closed");
});

test("public extractor matches Bible buff and Bard Z1/Z2 denominator by subtracting special skill damage", () => {
  // Real-shaped DPS figures from live Bible logs zEn59i4 (Gunslinger #1) and TB0zuGl (Breaker #1).
  const info = {
    isBus: false,
    duplicate: false,
    isWeird: false,
    encounter: {
      difficulty: "Hard",
      currentBossName: "Abyss Lord Kazeros",
      encounterDamageStats: {
        misc: {
          raidClear: true,
          partyInfo: {
            0: ["Gunslinger #1", "Breaker #1", "DpsThree", "Canameo"],
          },
        },
      },
      entityList: [
        {
          name: "Gunslinger #1",
          entityType: "PLAYER",
          class: "Gunslinger",
          spec: "Time to Hunt",
          damageStats: {
            damageDealt: 187_948_951_624,
            hyperAwakeningDamage: 0,
            debuffedBySupport: 181_739_728_791,
            buffedBySupport: 178_676_416_248,
            buffedByIdentity: 125_133_045_598,
            buffedBy: {
              "211410": 21_597_017_286,
              "211420": 103_536_028_312,
              "214025": 21_586_927_481,
              "214028": 109_091_067_600,
            },
          },
          skills: {
            "170000706": { id: 170000706, name: "Broadwave", totalDamage: 4_044_242_565, special: true, isHyperAwakening: false },
            "38040": { id: 38040, name: "Focused Shot", totalDamage: 45_000_000_000, isHyperAwakening: false },
          },
        },
        {
          name: "Breaker #1",
          entityType: "PLAYER",
          class: "Breaker",
          spec: "Brawl King Storm",
          damageStats: {
            damageDealt: 511_512_491_589,
            hyperAwakeningDamage: 3_688_884_800,
            debuffedBySupport: 494_307_692_926,
            buffedBySupport: 481_431_949_750,
            buffedByIdentity: 379_234_537_003,
            buffedBy: {
              "211410": 113_497_233_770,
              "211420": 265_737_303_233,
              "214025": 111_025_962_624,
              "214028": 260_134_161_294,
            },
          },
          skills: {
            "171000907": { id: 171000907, name: "Thunder Charge", totalDamage: 5_420_609_680, special: true, isHyperAwakening: false },
            "47999": { id: 47999, name: "Hyper Skill", totalDamage: 3_688_884_800, special: true, isHyperAwakening: true },
          },
        },
        {
          name: "DpsThree",
          entityType: "PLAYER",
          class: "Slayer",
          spec: "Predator",
          damageStats: {
            damageDealt: 200_000_000_000,
            hyperAwakeningDamage: 0,
            debuffedBySupport: 196_000_000_000,
            buffedBySupport: 190_000_000_000,
            buffedByIdentity: 140_000_000_000,
            buffedBy: { "211420": 140_000_000_000, "214028": 135_000_000_000 },
          },
          skills: {},
        },
        {
          name: "Canameo",
          entityType: "PLAYER",
          class: "Bard",
          spec: "Desperate Salvation",
          damageStats: { damageDealt: 1_000_000_000, hyperAwakeningDamage: 0 },
          skills: {},
        },
      ],
    },
  };

  const res = extractPublicSupportCandidates(info, {
    encounterId: "zEn59i4",
    resolveRaidGate: getRaidGateForBoss,
  });
  assert.equal(res.eligible, true);
  assert.equal(res.candidates.length, 1);

  // Gunslinger #1: 187,948,951,624 - 0 - 4,044,242,565 = 183,904,709,059
  const gs = res.candidates[0].dpsRows[0];
  assert.equal(gs.totalDmg, 183_904_709_059);
  assert.equal(gs.bardZ.effectiveDenom, 183_904_709_059);
  assert.equal(((gs.brandDmg / gs.totalDmg) * 100).toFixed(1), "98.8");
  assert.equal(((gs.buffAtkDmg / gs.totalDmg) * 100).toFixed(1), "97.2");
  assert.equal(((gs.identityDmg / gs.totalDmg) * 100).toFixed(1), "68.0");
  assert.deepEqual(gs.bardZ.z1, { b1: 0, b2: 21_597_017_286, b3: 103_536_028_312 });
  assert.deepEqual(gs.bardZ.z2, { b1: 0, b2: 21_586_927_481, b3: 109_091_067_600 });

  // Breaker #1: 511,512,491,589 - 3,688,884,800 (HA) - 5,420,609,680 (special) = 502,402,997,109
  // The special+isHyperAwakening entry must NOT be double-subtracted.
  const br = res.candidates[0].dpsRows[1];
  assert.equal(br.totalDmg, 502_402_997_109);
  assert.equal(br.bardZ.effectiveDenom, 502_402_997_109);
  assert.equal(((br.brandDmg / br.totalDmg) * 100).toFixed(1), "98.4");
  assert.equal(((br.buffAtkDmg / br.totalDmg) * 100).toFixed(1), "95.8");
  assert.equal(((br.identityDmg / br.totalDmg) * 100).toFixed(1), "75.5");

  // Empty skills map succeeds cleanly with specialDmg = 0.
  assert.equal(res.candidates[0].dpsRows[2].totalDmg, 200_000_000_000);
  assert.equal(res.candidates[0].dpsRows[2].bardZ.effectiveDenom, 200_000_000_000);
});

test("public extractor fails closed on missing or malformed skills so bad input can never inflate scores", () => {
  const badSkillCases = [
    ["undefined skills", undefined],
    ["null skills", null],
    ["string skills", "corrupt"],
    ["number skills", 123],
    ["Date object skills", new Date()],
    ["null skill entry", { "1": null }],
    ["non-object skill entry", { "1": "bad" }],
    ["non-boolean special flag", { "1": { totalDamage: 1000, special: "true" } }],
    ["negative special totalDamage", { "1": { totalDamage: -500, special: true } }],
    ["fractional special totalDamage", { "1": { totalDamage: 123.5, special: true } }],
    ["missing special totalDamage", { "1": { special: true } }],
    ["non-numeric special totalDamage", { "1": { totalDamage: "bad", special: true } }],
    ["special damage collapses denom <= 0", { "1": { totalDamage: 600_000_000_000, special: true } }],
    ["special damage pushes debuffedBySupport above denom", { "1": { totalDamage: 20_000_000_000, special: true } }],
  ];

  for (const [label, badSkills] of badSkillCases) {
    const info = makeBardEncounterInfo();
    info.encounter.entityList[0].skills = badSkills;
    const res = extractPublicSupportCandidates(info, {
      encounterId: "bad-skills",
      resolveRaidGate: getRaidGateForBoss,
    });
    assert.equal(res.eligible, true, label);
    assert.equal(res.candidates.length, 0, `${label}: must fail closed`);
  }
});
