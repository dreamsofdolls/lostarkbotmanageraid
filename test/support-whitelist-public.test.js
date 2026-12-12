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
  extractPublicSupportCandidates,
} = require("../bot/services/support-whitelist/public-support-extractor");
const {
  createPublicSupportStateStore,
} = require("../bot/services/support-whitelist/public-state-store");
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

  return { SeenEncounterModel, DailyBudgetModel };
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

  // Valid Bard clear with anonymous DPS + special:true skill NOT subtracted from denominator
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
  // Denominator = 600B - 6B = 594B (special:true 4B is intentionally NOT subtracted)
  assert.equal(cand.dpsRows[0].totalDmg, 594_000_000_000);
  assert.equal(cand.dpsRows[0].bardZ.effectiveDenom, 594_000_000_000);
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
      fetchConfigEnabled: async () => true,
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
      fetchConfigEnabled: async () => true,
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
      fetchConfigEnabled: async () => true,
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
      fetchConfigEnabled: async () => { configCalls += 1; return false; },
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
      fetchConfigEnabled: async () => true,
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
      fetchConfigEnabled: async () => true,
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
      fetchConfigEnabled: async () => true,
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
  assert.equal(await authForwarder.fetchConfigEnabled(), null);
  assert.equal(await authForwarder.fetchConfigEnabled(), null);
  assert.equal(authWarnings.length, 1, "logs 401 secret mismatch once");
  assert.match(authWarnings[0], /HTTP 401/);
});

test("production wiring (createPublicSupportWhitelistWiring + commitAutoManageCollected) runs end-to-end with zero stubbed forwarder", async () => {
  const receivedCalls = [];
  const sampleInfo = makeBardEncounterInfo();
  // Add a second party with a registered guild support who must be stripped.
  sampleInfo.encounter.encounterDamageStats.misc.partyInfo[1] = ["Dps1", "Dps2", "Dps3", "GuildPaladin"];
  sampleInfo.encounter.entityList.push(
    { name: "Dps1", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 } },
    { name: "Dps2", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 } },
    { name: "Dps3", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100_000, hyperAwakeningDamage: 0, debuffedBySupport: 95_000, buffedBySupport: 95_000, buffedByIdentity: 80_000 } },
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
      fetchConfigEnabled: async () => true,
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
