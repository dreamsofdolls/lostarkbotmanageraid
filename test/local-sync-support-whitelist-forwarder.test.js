"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_EVALUATE_TIMEOUT_MS,
  createSupportWhitelistForwarder,
} = require("../bot/services/support-whitelist/forwarder");

function fakeUserModel(docs) {
  return {
    find() {
      return {
        select() {
          return {
            lean: async () => docs,
          };
        },
      };
    },
  };
}

test("unconfigured forwarder skips cleanly without touching DB or network", async () => {
  let called = false;
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "too-short",
    fetchImpl: async () => {
      called = true;
      return new Response("{}");
    },
  });
  assert.equal(forwarder.isConfigured(), false);
  const out = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "PugSup" } }],
  });
  assert.deepEqual(out, { forwarded: false, reason: "not_configured", skippedGuildMembers: 0 });
  assert.equal(called, false);
});

test("strips registered RaidManage guild roster characters before forwarding to LoaLogs", async () => {
  const requests = [];
  const User = fakeUserModel([
    {
      accounts: [
        { characters: [{ name: "GuildBard" }, { name: "GuildAlt" }] },
      ],
    },
  ]);
  const forwarder = createSupportWhitelistForwarder({
    User,
    baseUrl: "https://loalogs.example/",
    secret: "shared-secret-value-1234567890",
    log: { warn() {} },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ ok: true, enabled: true, results: [{ status: "gate_recorded" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const out = await forwarder.forwardCandidates({
    source: "local",
    weekKey: "2026-12-02",
    candidates: [
      { support: { name: "guildbard" }, gate: "G1" },
      { support: { name: "PugPaladin" }, gate: "G1" },
    ],
  });
  assert.equal(out.forwarded, true);
  assert.equal(out.skippedGuildMembers, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://loalogs.example/internal/whitelist-sup-auto/evaluate");
  assert.equal(requests[0].options.headers.Authorization, "Bearer shared-secret-value-1234567890");
  const body = JSON.parse(requests[0].options.body);
  assert.deepEqual(body.candidates.map((c) => c.support.name), ["PugPaladin"]);

  // If every candidate belongs to a guild member, skip HTTP call completely.
  const allGuild = await forwarder.forwardCandidates({
    source: "local",
    candidates: [{ support: { name: "GuildAlt" } }],
  });
  assert.deepEqual(allGuild, { forwarded: false, reason: "all_guild_members", skippedGuildMembers: 1 });
  assert.equal(requests.length, 1);
});

test("fails soft on LoaLogs HTTP or network failure so Local Sync is never broken", async () => {
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    log: { warn() {} },
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  const out = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "PugArtist" } }],
  });
  assert.deepEqual(out, { forwarded: false, reason: "network_error", skippedGuildMembers: 0 });
});

test("rejects plaintext http for remote hosts and enforces per-user daily proposal cap", async () => {
  const remoteHttp = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "http://loalogs.example",
    secret: "shared-secret-value-1234567890",
  });
  assert.equal(remoteHttp.isConfigured(), false);

  for (const url of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    const loopbackHttp = createSupportWhitelistForwarder({
      User: fakeUserModel([]),
      baseUrl: url,
      secret: "shared-secret-value-1234567890",
    });
    assert.equal(loopbackHttp.isConfigured(), true, `expected loopback URL allowed: ${url}`);
  }

  let fetchCalls = 0;
  const sentBodies = [];
  let nowMs = Date.parse("2026-12-06T06:00:00Z");
  const capped = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    maxPerUserPerDay: 2,
    nowFn: () => nowMs,
    fetchImpl: async (_url, opts) => {
      fetchCalls += 1;
      sentBodies.push(JSON.parse(opts.body));
      const results = fetchCalls === 1
        ? [{ status: "proposed", tier: "pass" }, { status: "proposed", tier: "pass" }]
        : [{ status: "proposed", tier: "near" }];
      return new Response(JSON.stringify({
        ok: true,
        enabled: true,
        results,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const first = await capped.forwardCandidates({
    reportedByDiscordId: "123456789012345678",
    candidates: [{ support: { name: "SupA" } }, { support: { name: "SupB" } }],
  });
  assert.equal(first.forwarded, true);
  assert.equal(first.passProposedCount, 2);
  assert.equal(first.nearProposedCount, 0);
  assert.equal(first.passCapReached, true);
  assert.equal(first.capReached, false, "R2: chunking continues while near-miss budget may remain");
  assert.equal(fetchCalls, 1);

  // R2: once 2/2 passes are used, still forward with maxProposals: 0 so near-misses keep their own budget.
  const atCap = await capped.forwardCandidates({
    reportedByDiscordId: "123456789012345678",
    candidates: [{ support: { name: "SupC" } }],
  });
  assert.equal(atCap.forwarded, true);
  assert.equal(atCap.passCapReached, true);
  assert.equal(atCap.capReached, false);
  assert.equal(atCap.passProposedCount, 0);
  assert.equal(atCap.nearProposedCount, 1);
  assert.equal(fetchCalls, 2);
  assert.equal(sentBodies[1].maxProposals, 0);

  // Next VN calendar day resets the pass cap back to 2.
  nowMs = Date.parse("2026-12-07T06:00:00Z");
  const nextDay = await capped.forwardCandidates({
    reportedByDiscordId: "123456789012345678",
    candidates: [{ support: { name: "SupD" } }],
  });
  assert.equal(nextDay.forwarded, true);
  assert.equal(fetchCalls, 3);
  assert.equal(sentBodies[2].maxProposals, 2);
  assert.equal(nextDay.passProposedCount, 0);
  assert.equal(nextDay.nearProposedCount, 1);
  assert.equal(nextDay.passCapReached, false, "near-miss proposals must never consume the per-user pass cap");
  assert.equal(nextDay.capReached, false);
});

test("forwarder keeps capReached false past pass cap until near-miss budget exhausts, and two near proposals never touch pass cap of 1", async () => {
  const sentBodies = [];
  let callIndex = 0;
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    maxPerUserPerDay: 1,
    fetchImpl: async (_url, opts) => {
      callIndex += 1;
      sentBodies.push(JSON.parse(opts.body));
      const payloads = [
        // Call 1: 2 near-miss proposals must NOT decrement maxPerUserPerDay=1!
        { ok: true, enabled: true, passProposedCount: 0, nearProposedCount: 2, results: [{ status: "proposed", tier: "near" }, { status: "proposed", tier: "near" }] },
        // Call 2: 1 pass exhausts pass cap, near budget still open -> capReached stays false.
        { ok: true, enabled: true, passProposedCount: 1, nearProposedCount: 0, results: [{ status: "proposed", tier: "pass" }] },
        // Call 3: pass cap exhausted AND near_miss_budget_exhausted -> capReached becomes true!
        { ok: true, enabled: true, passProposedCount: 0, nearProposedCount: 0, results: [{ status: "deferred", reason: "near_miss_budget_exhausted" }] },
      ];
      return new Response(JSON.stringify(payloads[callIndex - 1]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const nearOnly = await forwarder.forwardCandidates({
    reportedByDiscordId: "u-1",
    candidates: [{ support: { name: "N1" } }, { support: { name: "N2" } }],
  });
  assert.equal(sentBodies[0].maxProposals, 1);
  assert.equal(nearOnly.passCapReached, false);
  assert.equal(nearOnly.capReached, false);

  const hitPassCap = await forwarder.forwardCandidates({
    reportedByDiscordId: "u-1",
    candidates: [{ support: { name: "P1" } }],
  });
  assert.equal(sentBodies[1].maxProposals, 1, "two prior near-miss proposals must leave pass cap at 1");
  assert.equal(hitPassCap.passCapReached, true);
  assert.equal(hitPassCap.capReached, false, "chunk loop keeps forwarding while near-miss slots may remain");

  const bothExhausted = await forwarder.forwardCandidates({
    reportedByDiscordId: "u-1",
    candidates: [{ support: { name: "N3" } }],
  });
  assert.equal(sentBodies[2].maxProposals, 0);
  assert.equal(bothExhausted.passCapReached, true);
  assert.equal(bothExhausted.capReached, true, "both pass and near-miss caps exhausted stops chunking");
});

test("forwarder forwards isHistorical and maxHistoricalProposals and separates pass vs near counts (G5/R2)", async () => {
  const sentBodies = [];
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    fetchImpl: async (_url, opts) => {
      sentBodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({
        ok: true,
        enabled: true,
        passProposedCount: 1,
        nearProposedCount: 1,
        results: [
          { status: "proposed", tier: "pass" },
          { status: "proposed", tier: "near" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const out = await forwarder.forwardCandidates({
    source: "public",
    weekKey: "2026-11-25",
    reportedByDiscordId: "123456789012345678",
    isHistorical: true,
    maxHistoricalProposals: 2,
    skipLocalDailyCap: true,
    candidates: [{ support: { name: "OldSupA" } }, { support: { name: "OldSupB" } }],
  });
  assert.equal(out.forwarded, true);
  assert.equal(out.passProposedCount, 1);
  assert.equal(out.nearProposedCount, 1);
  assert.equal(out.totalProposedCount, 2);
  assert.equal(sentBodies[0].isHistorical, true);
  assert.equal(sentBodies[0].maxHistoricalProposals, 2);
  assert.equal(sentBodies[0].maxProposals, 0);
});

test("forwarder sends remaining daily budget as maxProposals to LoaLogs", async () => {
  const sentBodies = [];
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    maxPerUserPerDay: 3,
    fetchImpl: async (_url, opts) => {
      sentBodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({
        ok: true,
        enabled: true,
        results: [{ status: "proposed" }, { status: "skipped" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  await forwarder.forwardCandidates({
    reportedByDiscordId: "123456789012345678",
    candidates: [{ support: { name: "SupA" } }, { support: { name: "SupB" } }],
  });
  await forwarder.forwardCandidates({
    reportedByDiscordId: "123456789012345678",
    candidates: [{ support: { name: "SupC" } }],
  });

  assert.equal(sentBodies[0].maxProposals, 3);
  assert.equal(sentBodies[1].maxProposals, 2);
});

test("fetchConfigStatus warns once per distinct failure kind and resets after recovery", async () => {
  const warnings = [];
  const responses = [
    () => new Response("not found", { status: 404 }),
    () => new Response("not found", { status: 404 }),
    () => Promise.reject(new Error("ECONNREFUSED")),
    () => Promise.reject(new Error("ECONNREFUSED")),
    () => new Response(JSON.stringify({ ok: false }), { status: 200, headers: { "Content-Type": "application/json" } }),
    () => new Response(JSON.stringify({ ok: true, enabled: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    () => new Response("not found", { status: 404 }),
  ];
  let idx = 0;
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    log: { warn: (...args) => warnings.push(args.join(" ")) },
    fetchImpl: async () => responses[idx++](),
  });

  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(warnings.length, 1, "repeat 404 is deduplicated");
  assert.match(warnings[0], /HTTP 404/);

  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(warnings.length, 2, "transition to network error warns once");
  assert.match(warnings[1], /ECONNREFUSED/);

  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(warnings.length, 3, "invalid JSON payload warns once");
  assert.match(warnings[2], /invalid response/i);

  assert.deepEqual(await forwarder.fetchConfigStatus(), { enabled: true, whitelistEnabled: true, blacklistEnabled: false });
  assert.equal(await forwarder.fetchConfigStatus(), null);
  assert.equal(warnings.length, 4, "recovery resets dedupe so a later 404 warns again");
  assert.match(warnings[3], /HTTP 404/);
});

test("forwardCandidates fails soft when guild roster lookup throws and rejects HTTP 200 without ok:true", async () => {
  const warnings = [];
  const candidate = {
    supportName: "GoodSup",
    className: "Bard",
    raidKey: "kazeros",
    difficulty: "Hard",
    gate: "G1",
    brandTenths: 970,
    buffAtkTenths: 980,
    identityTenths: 860,
  };

  const failingRosterForwarder = createSupportWhitelistForwarder({
    baseUrl: "https://loalogs.internal",
    secret: "a".repeat(32),
    User: {
      find: () => ({
        select: () => ({
          lean: async () => { throw new Error("mongo unavailable"); },
        }),
      }),
    },
    fetchImpl: async () => assert.fail("must not post when roster filter failed"),
    log: { warn: (...args) => warnings.push(args.join(" ")) },
  });
  const dbFail = await failingRosterForwarder.forwardCandidates({
    source: "local",
    weekKey: "2026-12-09",
    reportedByDiscordId: "u1",
    candidates: [candidate],
  });
  assert.deepEqual(dbFail, {
    forwarded: false,
    reason: "roster_lookup_failed",
    skippedGuildMembers: 0,
  });

  const invalidBodyForwarder = createSupportWhitelistForwarder({
    baseUrl: "https://loalogs.internal",
    secret: "a".repeat(32),
    User: {
      find: () => ({
        select: () => ({
          lean: async () => [],
        }),
      }),
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError("Unexpected token <"); },
    }),
    log: { warn: (...args) => warnings.push(args.join(" ")) },
  });
  const badBody = await invalidBodyForwarder.forwardCandidates({
    source: "local",
    weekKey: "2026-12-09",
    reportedByDiscordId: "u1",
    candidates: [candidate],
  });
  assert.deepEqual(badBody, {
    forwarded: false,
    reason: "invalid_body",
    skippedGuildMembers: 0,
  });
  assert.equal(warnings.length, 2);
});

test("forwarder caches registered guild character keys within TTL, dedupes concurrent loads, and skips caching errors", async () => {
  let nowMs = 1_000_000;
  let findCalls = 0;
  let shouldFail = false;
  let rosterNames = ["GuildBard"];

  const User = {
    find() {
      findCalls += 1;
      const snapshot = [...rosterNames];
      const failNow = shouldFail;
      return {
        select() {
          return {
            lean: async () => {
              if (failNow) throw new Error("transient mongo error");
              return [{ accounts: [{ characters: snapshot.map((name) => ({ name })) }] }];
            },
          };
        },
      };
    },
  };

  const forwarder = createSupportWhitelistForwarder({
    User,
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    rosterCacheTtlMs: 60_000,
    nowFn: () => nowMs,
    log: { warn() {} },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, enabled: true, results: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  });

  // Concurrent calls share one Mongo lookup.
  await Promise.all([
    forwarder.forwardCandidates({ candidates: [{ support: { name: "PugA" } }] }),
    forwarder.forwardCandidates({ candidates: [{ support: { name: "PugB" } }] }),
  ]);
  assert.equal(findCalls, 1);

  // Subsequent call within TTL reuses cached Set.
  nowMs += 30_000;
  const cachedRes = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "guildbard" } }],
  });
  assert.equal(cachedRes.reason, "all_guild_members");
  assert.equal(findCalls, 1);

  // Explicit invalidation forces fresh read.
  rosterNames = ["GuildPaladin"];
  forwarder.invalidateRosterCache();
  const afterInvalidate = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "guildbard" } }],
  });
  assert.equal(afterInvalidate.forwarded, true);
  assert.equal(findCalls, 2);

  // Expired TTL triggers fresh read; transient failure is not cached.
  nowMs += 61_000;
  shouldFail = true;
  const failed = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "PugC" } }],
  });
  assert.equal(failed.reason, "roster_lookup_failed");
  assert.equal(findCalls, 3);

  shouldFail = false;
  const recovered = await forwarder.forwardCandidates({
    candidates: [{ support: { name: "PugC" } }],
  });
  assert.equal(recovered.forwarded, true);
  assert.equal(findCalls, 4);
});

test("forwarder and public state store roll daily caps at Vietnam midnight (17:00 UTC)", async () => {
  const { createPublicSupportStateStore } = require("../bot/services/support-whitelist/public-state-store");
  let nowMs = Date.parse("2026-12-06T16:59:00Z");
  const sentBodies = [];
  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    maxPerUserPerDay: 1,
    nowFn: () => nowMs,
    fetchImpl: async (_url, opts) => {
      sentBodies.push(JSON.parse(opts.body));
      const allowPass = sentBodies.at(-1).maxProposals > 0;
      return new Response(JSON.stringify({
        ok: true,
        enabled: true,
        results: [{ status: allowPass ? "proposed" : "deferred", ...(allowPass ? { tier: "pass" } : {}) }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const budgets = new Map();
  const stateStore = createPublicSupportStateStore({
    SeenModel: { find: () => ({ select: () => ({ lean: async () => [] }) }), updateOne: async () => ({}) },
    DailyBudgetModel: {
      findOne: ({ dayKey }) => ({ select: () => ({ lean: async () => budgets.get(dayKey) || null }) }),
      findOneAndUpdate: ({ dayKey }, update) => ({
        lean: async () => {
          const next = { proposedCount: (budgets.get(dayKey)?.proposedCount || 0) + (update.$inc?.proposedCount || 0) };
          budgets.set(dayKey, next);
          return next;
        },
      }),
    },
    dailyCap: 2,
    nowFn: () => nowMs,
  });

  // 16:59 UTC is 23:59 Vietnam time on 2026-12-06.
  const first = await forwarder.forwardCandidates({
    reportedByDiscordId: "999",
    candidates: [{ support: { name: "SupA" } }],
  });
  assert.equal(first.forwarded, true);
  assert.equal(sentBodies[0].maxProposals, 1);
  assert.equal((await stateStore.getPublicDailyBudget()).dayKey, "2026-12-06");
  const atCap = await forwarder.forwardCandidates({
    reportedByDiscordId: "999",
    candidates: [{ support: { name: "SupB" } }],
  });
  assert.equal(atCap.forwarded, true);
  assert.equal(atCap.passCapReached, true);
  assert.equal(atCap.capReached, false);
  assert.equal(sentBodies[1].maxProposals, 0);

  // 17:01 UTC is still 2026-12-06 UTC, but 00:01 Vietnam time on 2026-12-07.
  nowMs = Date.parse("2026-12-06T17:01:00Z");
  assert.equal((await stateStore.getPublicDailyBudget()).dayKey, "2026-12-07");
  const afterMidnightVn = await forwarder.forwardCandidates({
    reportedByDiscordId: "999",
    candidates: [{ support: { name: "SupB" } }],
  });
  assert.equal(afterMidnightVn.forwarded, true);
  assert.equal(sentBodies[2].maxProposals, 1);
});

test("evaluate uses its own 25s default timeout separate from the 8s /config timeout", async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 8_000);
  assert.equal(DEFAULT_EVALUATE_TIMEOUT_MS, 25_000);

  const delayedFetch = (delayMs, body) => (_url, opts) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
    }, delayMs);
    opts?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(opts.signal.reason || new Error("aborted"));
    }, { once: true });
  });

  const forwarder = createSupportWhitelistForwarder({
    User: fakeUserModel([]),
    baseUrl: "https://loalogs.example",
    secret: "shared-secret-value-1234567890",
    timeoutMs: 30,
    evaluateTimeoutMs: 250,
    log: { warn: () => {} },
    fetchImpl: async (url, opts) => (
      url.endsWith("/config")
        ? delayedFetch(100, { ok: true, enabled: true })(url, opts)
        : delayedFetch(100, { ok: true, enabled: true, results: [{ status: "proposed", tier: "pass" }] })(url, opts)
    ),
  });

  assert.equal(await forwarder.fetchConfigStatus(), null, "/config aborts at its shorter timeoutMs");
  const evalRes = await forwarder.forwardCandidates({
    source: "public",
    weekKey: "2026-12-09",
    reportedByDiscordId: "u1",
    candidates: [{ support: { name: "SlowSup" } }],
  });
  assert.equal(evalRes.forwarded, true, "/evaluate succeeds under its longer evaluateTimeoutMs");
  assert.equal(evalRes.passProposedCount, 1);
});
