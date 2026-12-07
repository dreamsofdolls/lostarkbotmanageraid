"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  AUTO_MANAGE_DAILY_BATCH_SIZE,
  DAILY_ROSTER_REFRESH_GAP_MS,
  applyOutcomeCounter,
  buildAutoManageDailyCandidateQuery,
  buildAutoManageDailyClaimQuery,
  createOutcomeCounters,
  createAutoManageDailySchedulerService: createSchedulerService,
  persistTransientDailyFailure,
} = require("../bot/services/raid/schedulers/auto-manage-daily-scheduler");
const {
  getAutoManageDailyContext,
  markRaidStatusOpenedDay,
} = require("../bot/services/auto-manage/runtime/support/daily-backfill");
const {
  AUTO_MANAGE_DAILY_LEASE_MS,
  AUTO_MANAGE_DAILY_RETRY_DELAYS_MS,
  AUTO_MANAGE_DAILY_OUTCOME,
  buildAutoManageDailyClaimUpdate,
  resetAutoManageDailyState,
} = require("../bot/services/auto-manage/runtime/support/daily-state");
const { createRosterRefreshService } = require("../bot/services/roster/refresh");

function createAutoManageDailySchedulerService(deps) {
  return createSchedulerService({
    collectAccountRefresh: async (userDoc, accountName) => {
      const account = userDoc?.accounts?.find(entry => entry.accountName === accountName);
      return account?.characters?.length ? {
        accountName, fetchedChars: [], resolvedSeed: null, attempted: true,
      } : null;
    },
    applyStaleAccountRefreshes: () => {},
    notifyDailyRosterSync: async () => {},
    waitFn: async () => {},
    ...deps,
  });
}

test("auto-manage daily counters route each outcome bucket by lookup", () => {
  const counters = createOutcomeCounters();
  for (const bucket of [
    "synced",
    "settled",
    "retry-scheduled",
    "retry-exhausted",
    "failed",
    "skipped",
    "unknown",
  ]) {
    applyOutcomeCounter(counters, bucket);
  }

  assert.deepEqual(counters, {
    syncedCount: 1,
    settledCount: 1,
    retryScheduledCount: 1,
    retryExhaustedCount: 1,
    skippedCount: 2,
    failedCount: 1,
  });
});

function createFindChain(candidates, onQuery) {
  return (query) => {
    onQuery?.(query);
    const chain = {
      sortArg: null,
      limitArg: null,
      selectArg: null,
      sort(arg) {
        this.sortArg = arg;
        return this;
      },
      limit(arg) {
        this.limitArg = arg;
        return this;
      },
      select(arg) {
        this.selectArg = arg;
        return this;
      },
      async lean() {
        return Number.isInteger(this.limitArg) ? candidates.slice(0, this.limitArg) : candidates;
      },
    };
    return chain;
  };
}

function createMetadataHarness({ seedDoc, freshDoc, collectAccountRefresh, applyStaleAccountRefreshes }) {
  const savedDocs = [];
  freshDoc.save = async function save() {
    savedDocs.push({
      ...this,
      accounts: this.accounts.map(account => ({
        ...account,
        characters: account.characters?.map(character => ({ ...character })),
      })),
    });
  };
  let reads = 0;
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: seedDoc.discordId }]),
      findOne: async () => reads++ === 0 ? seedDoc : freshDoc,
      updateOne: async (_query, update) => {
        Object.assign(freshDoc, update.$set);
        return { modifiedCount: 1 };
      },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => assert.fail("metadata-only mode must not gather clear logs"),
    applyAutoManageCollected: () => assert.fail("metadata-only mode must not apply raid progress"),
    collectAccountRefresh,
    applyStaleAccountRefreshes,
    processEnv: {},
  });
  return { service, savedDocs };
}

for (const gatherFails of [false, true]) {
  test(`old daily worker cannot settle a new same-day attempt after reset (gatherFails=${gatherFails})`, async () => {
    const now = new Date('2026-09-12T12:00:00Z');
    const day = getAutoManageDailyContext(now).targetDayKey;
    let nextToken;
    let saves = 0;
    let releases = 0;
    const doc = { discordId: 'owner', autoManageEnabled: true, accounts: [{ accountName: 'Main' }], save: async () => { saves += 1; } };
    const service = createAutoManageDailySchedulerService({
      User: {
        find: createFindChain([{ discordId: 'owner' }]), findOne: async () => doc,
        updateOne: async (_filter, update) => { Object.assign(doc, update.$set); return { modifiedCount: 1 }; },
      },
      saveWithRetry: operation => operation(), ensureFreshWeek: () => {}, weekResetStartMs: () => 0,
      acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => { releases += 1; } }),
      gatherAutoManageLogsForUserDoc: async () => {
        resetAutoManageDailyState(doc);
        const next = buildAutoManageDailyClaimUpdate({ targetDayKey: day, attemptCount: 1, nowMs: now.getTime() });
        nextToken = next.$set.autoManageDailyLeaseToken;
        Object.assign(doc, next.$set);
        if (gatherFails) throw new Error('Old gather failed after reset');
        return [];
      },
      applyAutoManageCollected: () => assert.fail('A replaced worker must not apply old logs'),
      processEnv: {},
    });
    await service.runAutoManageDailyTick({}, now);
    assert.equal(saves, 0);
    assert.equal(releases, 1);
    assert.equal(doc.autoManageDailyLeaseToken, nextToken);
    assert.equal(doc.lastAutoManageDailyOutcome, 'in-flight');
  });
}

test("a metadata worker cannot persist after its lease is superseded", async () => {
  const now = new Date("2026-09-12T12:00:00Z");
  const day = getAutoManageDailyContext(now).targetDayKey;
  let nextToken;
  let saves = 0;
  let releases = 0;
  let applyCalls = 0;
  const doc = {
    discordId: "metadata-owner",
    autoManageEnabled: false,
    accounts: [{
      accountName: "Main",
      lastRefreshedAt: 0,
      characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760, assignedRaids: { keep: true } }],
    }],
    save: async () => { saves += 1; },
  };
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: doc.discordId }]),
      findOne: async () => doc,
      updateOne: async (_query, update) => { Object.assign(doc, update.$set); return { modifiedCount: 1 }; },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => { releases += 1; } }),
    gatherAutoManageLogsForUserDoc: async () => assert.fail("auto-manage is disabled"),
    applyAutoManageCollected: () => assert.fail("a superseded worker must not apply raid progress"),
    collectAccountRefresh: async () => {
      resetAutoManageDailyState(doc);
      const next = buildAutoManageDailyClaimUpdate({ targetDayKey: day, attemptCount: 1, nowMs: now.getTime() });
      nextToken = next.$set.autoManageDailyLeaseToken;
      Object.assign(doc, next.$set);
      return { accountName: "Main", fetchedChars: [], resolvedSeed: null, attempted: true };
    },
    applyStaleAccountRefreshes: () => { applyCalls += 1; },
    processEnv: {},
  });

  await service.runAutoManageDailyTick({}, now);

  assert.equal(saves, 0);
  assert.equal(applyCalls, 0);
  assert.equal(releases, 1);
  assert.equal(doc.autoManageDailyLeaseToken, nextToken);
  assert.equal(doc.lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.inFlight);
  assert.deepEqual(doc.accounts[0].characters[0].assignedRaids, { keep: true });
});

test("auto-manage daily scheduler selects every unfinished registered roster", () => {
  const dailyContext = {
    currentDayKey: "2026-07-14",
    targetDayKey: "2026-07-13",
  };
  const nowMs = Date.parse("2026-07-13T17:05:00.000Z");
  const query = buildAutoManageDailyCandidateQuery(dailyContext, nowMs);

  assert.equal(Object.hasOwn(query, "autoManageEnabled"), false);
  assert.equal(Object.hasOwn(query, "localSyncEnabled"), false);
  assert.deepEqual(query["accounts.0"], { $exists: true });
  assert.deepEqual(query.lastAutoManageDailyFinishedDayKey, { $ne: "2026-07-13" });
  assert.equal(JSON.stringify(query).includes("lastRaidStatusOpenedDayKey"), false);
  assert.deepEqual(buildAutoManageDailyClaimQuery("100", dailyContext, nowMs), {
    discordId: "100",
    ...query,
  });
});

test("auto-manage daily context rolls over at midnight Asia/Ho_Chi_Minh", () => {
  assert.deepEqual(
    getAutoManageDailyContext(new Date("2026-07-13T16:59:59.000Z")),
    {
      currentDayKey: "2026-07-13",
      targetDayKey: "2026-07-12",
    }
  );
  assert.deepEqual(
    getAutoManageDailyContext(new Date("2026-07-13T17:00:00.000Z")),
    {
      currentDayKey: "2026-07-14",
      targetDayKey: "2026-07-13",
    }
  );
});

test("a 23:59 tick refreshes yesterday's roster but a same-day retry skips fresh metadata", async () => {
  const now = new Date("2026-07-13T16:59:00.000Z");
  const dailyContext = getAutoManageDailyContext(now);
  const boundary = Date.parse(`${dailyContext.currentDayKey}T00:00:00+07:00`);
  for (const scenario of [
    { name: "old", lastRefreshedAt: boundary - 1, expectedCalls: 1 },
    { name: "same-day retry", lastRefreshedAt: boundary, expectedCalls: 0, retry: true },
  ]) {
    const account = {
      accountName: "Main",
      lastRefreshedAt: scenario.lastRefreshedAt,
      characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760 }],
    };
    const retryState = scenario.retry ? {
      lastAutoManageDailyAttemptDayKey: dailyContext.targetDayKey,
      lastAutoManageDailyOutcome: AUTO_MANAGE_DAILY_OUTCOME.retryScheduled,
      autoManageDailyAttemptCount: 1,
      autoManageDailyNextAttemptAt: now.getTime() - 1,
    } : {};
    const seedDoc = {
      discordId: `boundary-${scenario.name}`,
      autoManageEnabled: false,
      accounts: [JSON.parse(JSON.stringify(account))],
      ...retryState,
    };
    const freshDoc = {
      discordId: seedDoc.discordId,
      autoManageEnabled: false,
      accounts: [JSON.parse(JSON.stringify(account))],
    };
    let calls = 0;
    const { service, savedDocs } = createMetadataHarness({
      seedDoc,
      freshDoc,
      collectAccountRefresh: async (_doc, accountName) => {
        calls += 1;
        return { accountName, fetchedChars: [{ charName: "Qiylyn", className: "Aeromancer", itemLevel: 1760 }],
          resolvedSeed: null, attempted: true };
      },
      applyStaleAccountRefreshes: (doc, collected) => {
        if (collected.length) doc.accounts[0].lastRefreshedAt = Date.now();
      },
    });

    await service.runAutoManageDailyTick({}, now);

    assert.equal(calls, scenario.expectedCalls, scenario.name);
    assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey, dailyContext.targetDayKey, scenario.name);
  }
});

test("raid-status activity stamp writes the VN day key idempotently", async () => {
  const calls = [];
  const dayKey = await markRaidStatusOpenedDay({
    User: {
      updateOne: async (query, update) => calls.push({ query, update }),
    },
    discordId: "100",
    now: new Date("2026-07-13T17:05:00.000Z"),
  });

  assert.equal(dayKey, "2026-07-14");
  assert.deepEqual(calls, [
    {
      query: {
        discordId: "100",
        lastRaidStatusOpenedDayKey: { $ne: "2026-07-14" },
      },
      update: {
        $set: { lastRaidStatusOpenedDayKey: "2026-07-14" },
      },
    },
  ]);

  await markRaidStatusOpenedDay({
    User: {
      updateOne: async () => {
        throw new Error("same-day status open should reuse the loaded day key");
      },
    },
    discordId: "100",
    lastOpenedDayKey: "2026-07-14",
    now: new Date("2026-07-13T18:05:00.000Z"),
  });
});

test("auto-manage daily scheduler skips DB work when deploy killswitch is on", async () => {
  let findCalls = 0;
  const service = createAutoManageDailySchedulerService({
    User: {
      find: () => {
        findCalls += 1;
        throw new Error("should not query");
      },
    },
    saveWithRetry: async (fn) => fn(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({}),
    applyAutoManageCollected: () => ({ perChar: [] }),
    processEnv: { AUTO_MANAGE_DAILY_DISABLED: "true" },
  });

  await service.runAutoManageDailyTick({});

  assert.equal(findCalls, 0);
});

test("auto-manage daily scheduler notifies after an empty tick", async () => {
  const calls = [];
  const client = { id: "client" };
  const now = new Date("2026-07-13T17:05:00.000Z");
  const service = createAutoManageDailySchedulerService({
    User: { find: createFindChain([]) },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => assert.fail("an empty tick has no candidate"),
    gatherAutoManageLogsForUserDoc: async () => assert.fail("an empty tick cannot gather"),
    applyAutoManageCollected: () => assert.fail("an empty tick cannot apply"),
    notifyDailyRosterSync: async (...args) => calls.push(args),
    processEnv: {},
  });

  await service.runAutoManageDailyTick(client, now);

  assert.deepEqual(calls, [[client, getAutoManageDailyContext(now)]]);
});

test("auto-manage daily scheduler syncs one absent user and releases the slot", async () => {
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);
  try {
    const savedDocs = [];
    const releases = [];
    const seedDoc = {
      discordId: "100",
      autoManageEnabled: true,
      accounts: [{ accountName: "Main" }],
    };
    const freshDoc = {
      discordId: "100",
      autoManageEnabled: true,
      accounts: [{ accountName: "Main" }],
      autoManageDailyLeaseDayKey: "2026-07-13",
      autoManageDailyAttemptCount: 1,
      async save() {
        savedDocs.push({ ...this });
      },
      toObject() {
        return { discordId: this.discordId, accounts: this.accounts };
      },
    };
    const findOneDocs = [seedDoc, freshDoc];
    let querySeen = null;
    const claims = [];
    const User = {
      find: createFindChain([{ discordId: "100" }], (query) => {
        querySeen = query;
      }),
      findOne: async () => findOneDocs.shift() || null,
      updateOne: async (query, update) => {
        claims.push({ query, update });
        freshDoc.autoManageDailyLeaseToken = update.$set.autoManageDailyLeaseToken;
        return { modifiedCount: 1 };
      },
    };
    const service = createAutoManageDailySchedulerService({
      User,
      saveWithRetry: async (fn) => fn(),
      ensureFreshWeek: () => {},
      weekResetStartMs: () => 777,
      acquireAutoManageSyncSlot: async (discordId) => ({ acquired: true, release: () => releases.push(discordId) }),
      gatherAutoManageLogsForUserDoc: async () => ({ source: "bible" }),
      applyAutoManageCollected: () => ({
        perChar: [{ charName: "Qiylyn", applied: ["G1"] }],
      }),
      processEnv: {},
    });

    await service.runAutoManageDailyTick(
      { clientId: "bot" },
      new Date("2026-07-13T17:05:00.000Z")
    );

    assert.equal(Object.hasOwn(querySeen, "autoManageEnabled"), false);
    assert.equal(Object.hasOwn(querySeen, "localSyncEnabled"), false);
    assert.equal(
      JSON.stringify(querySeen).includes("lastRaidStatusOpenedDayKey"),
      false
    );
    assert.equal(claims.length, 1);
    assert.equal(
      claims[0].update.$set.lastAutoManageDailyAttemptDayKey,
      "2026-07-13"
    );
    assert.equal(claims[0].update.$set.autoManageDailyAttemptCount, 1);
    assert.equal(
      claims[0].update.$set.autoManageDailyLeaseUntil,
      Date.parse("2026-07-13T17:05:00.000Z") + AUTO_MANAGE_DAILY_LEASE_MS
    );
    assert.equal(savedDocs.length, 1);
    assert.equal(savedDocs[0].lastDailyRosterAttemptAt, Date.parse("2026-07-13T17:05:00.000Z"));
    assert.equal(typeof savedDocs[0].lastAutoManageAttemptAt, "number");
    assert.equal(typeof savedDocs[0].lastAutoManageSyncAt, "number");
    assert.equal(
      savedDocs[0].lastAutoManageDailyFinishedDayKey,
      "2026-07-13"
    );
    assert.equal(
      savedDocs[0].lastAutoManageDailyOutcome,
      AUTO_MANAGE_DAILY_OUTCOME.success
    );
    assert.equal(savedDocs[0].autoManageDailyLeaseUntil, null);
    assert.deepEqual(releases, ["100"]);
    assert.match(logs[0], /1 candidate\(s\).*synced 1/);
  } finally {
    console.log = originalLog;
  }
});

test("Bible progress applies under saved names before metadata canonicalizes the roster", async () => {
  const now = new Date("2026-07-13T17:05:00.000Z");
  const oldAccountName = "Legacy roster";
  const oldCharacterName = "qiylyn";
  const seedDoc = {
    discordId: "rename-owner",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: oldAccountName,
      lastRefreshedAt: 0,
      characters: [{ name: oldCharacterName, class: "Aeromancer", itemLevel: 1760, assignedRaids: {} }],
    }],
  };
  const freshDoc = JSON.parse(JSON.stringify(seedDoc));
  const savedDocs = [];
  freshDoc.save = async function save() {
    savedDocs.push(JSON.parse(JSON.stringify(this)));
  };
  let reads = 0;
  const gathered = { accountName: oldAccountName, characterName: oldCharacterName, cleared: ["G1"] };
  const refresh = {
    accountName: oldAccountName,
    fetchedChars: [{ charName: "Qiylyn", className: "Aeromancer", itemLevel: 1770 }],
    resolvedSeed: "Qiylyn",
    attempted: true,
  };
  const order = [];
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: seedDoc.discordId }]),
      findOne: async () => reads++ === 0 ? seedDoc : freshDoc,
      updateOne: async (_query, update) => { Object.assign(freshDoc, update.$set); return { modifiedCount: 1 }; },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    collectAccountRefresh: async () => refresh,
    gatherAutoManageLogsForUserDoc: async () => gathered,
    applyAutoManageCollected: (doc, _weekResetStart, collected) => {
      order.push("progress");
      assert.equal(doc.accounts[0].accountName, collected.accountName);
      assert.equal(doc.accounts[0].characters[0].name, collected.characterName);
      doc.accounts[0].characters[0].assignedRaids.kazeros = { G1: true };
      return { perChar: [{ charName: collected.characterName, error: null, applied: collected.cleared }] };
    },
    applyStaleAccountRefreshes: (doc, collected) => {
      order.push("metadata");
      assert.deepEqual(doc.accounts[0].characters[0].assignedRaids, { kazeros: { G1: true } });
      assert.deepEqual(collected, [refresh]);
      doc.accounts[0].accountName = refresh.resolvedSeed;
      doc.accounts[0].characters[0].name = refresh.fetchedChars[0].charName;
      doc.accounts[0].characters[0].itemLevel = refresh.fetchedChars[0].itemLevel;
      doc.accounts[0].lastRefreshedAt = Date.now();
    },
    processEnv: {},
  });

  await service.runAutoManageDailyTick({}, now);

  assert.deepEqual(order, ["progress", "metadata"]);
  assert.equal(savedDocs.length, 1);
  assert.deepEqual({
    accountName: savedDocs[0].accounts[0].accountName,
    characterName: savedDocs[0].accounts[0].characters[0].name,
    itemLevel: savedDocs[0].accounts[0].characters[0].itemLevel,
    assignedRaids: savedDocs[0].accounts[0].characters[0].assignedRaids,
  }, {
    accountName: "Qiylyn",
    characterName: "Qiylyn",
    itemLevel: 1770,
    assignedRaids: { kazeros: { G1: true } },
  });
});

test("a fresh manual roster refresh wins over metadata collected before Bible gathering", async () => {
  const now = new Date("2026-07-13T17:05:00.000Z");
  const manualRefreshAt = Date.parse("2026-07-13T17:02:00.000Z");
  const seedDoc = {
    discordId: "concurrent-manual-refresh",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: "Main",
      lastRefreshedAt: 0,
      characters: [{ name: "Qiylyn", class: "Seed class", itemLevel: 1700, assignedRaids: {} }],
    }],
  };
  const freshDoc = {
    discordId: seedDoc.discordId,
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: "Main",
      lastRefreshedAt: manualRefreshAt,
      characters: [{ name: "Qiylyn", class: "Manual class", itemLevel: 1800, assignedRaids: {} }],
    }],
  };
  const staleRefresh = {
    accountName: "Main",
    fetchedChars: [{ charName: "Qiylyn", className: "Collected class", itemLevel: 1750 }],
    resolvedSeed: null,
    attempted: true,
  };
  const normalizeName = value => String(value || "").trim().toLowerCase();
  const rosterRefresh = createRosterRefreshService({
    normalizeName,
    foldName: normalizeName,
    getCharacterName: character => character.name,
    formatNextCooldownRemaining: () => "",
    buildFetchedRosterIndexes: fetched => fetched,
    findFetchedRosterMatchForCharacter: (character, fetched) => {
      const match = fetched.find(entry => normalizeName(entry.charName) === normalizeName(character.name));
      return match ? { match } : null;
    },
    fetchRosterCharacters: async () => assert.fail("the collected refresh is injected"),
  });
  const savedDocs = [];
  freshDoc.save = async function save() {
    savedDocs.push(JSON.parse(JSON.stringify(this)));
  };
  const events = [];
  let reads = 0;
  let refreshesApplied = null;
  const gathered = { accountName: "Main", characterName: "Qiylyn", cleared: ["G1"] };
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: seedDoc.discordId }]),
      findOne: async () => reads++ === 0 ? seedDoc : freshDoc,
      updateOne: async (_query, update) => { Object.assign(freshDoc, update.$set); return { modifiedCount: 1 }; },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    collectAccountRefresh: async () => { events.push("collect"); return staleRefresh; },
    gatherAutoManageLogsForUserDoc: async () => { events.push("gather"); return gathered; },
    applyAutoManageCollected: (doc, _weekResetStart, collected) => {
      events.push("progress");
      assert.equal(collected, gathered);
      doc.accounts[0].characters[0].assignedRaids.kazeros = { G1: true };
      return { perChar: [{ charName: "Qiylyn", error: null, applied: ["G1"] }] };
    },
    applyStaleAccountRefreshes: (doc, collected) => {
      events.push("metadata");
      refreshesApplied = collected;
      return rosterRefresh.applyStaleAccountRefreshes(doc, collected);
    },
    processEnv: {},
  });

  await service.runAutoManageDailyTick({}, now);

  assert.deepEqual(refreshesApplied, []);
  assert.deepEqual(events, ["collect", "gather", "progress", "metadata"]);
  assert.equal(savedDocs.length, 1);
  assert.deepEqual(savedDocs[0].accounts[0], {
    accountName: "Main",
    lastRefreshedAt: manualRefreshAt,
    characters: [{
      name: "Qiylyn",
      class: "Manual class",
      itemLevel: 1800,
      assignedRaids: { kazeros: { G1: true } },
    }],
  });
  assert.equal(savedDocs[0].lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.success);
});

test("metadata-only modes refresh multiple accounts sequentially without changing raid progress", async () => {
  const now = new Date("2026-07-13T17:05:00.000Z");
  for (const mode of [
    { name: "auto-manage off", autoManageEnabled: false, localSyncEnabled: false },
    { name: "local sync on", autoManageEnabled: true, localSyncEnabled: true },
  ]) {
    const progress = { kazeros: { gates: [true, false] } };
    const accounts = ["Main", "Alt"].map((accountName, index) => ({
      accountName,
      lastRefreshedAt: 0,
      characters: [{
        name: `Char${index}`,
        class: "Old class",
        itemLevel: 1700 + index,
        assignedRaids: JSON.parse(JSON.stringify(progress)),
      }],
    }));
    const cloneAccounts = () => JSON.parse(JSON.stringify(accounts));
    const settings = { autoManageEnabled: mode.autoManageEnabled, localSyncEnabled: mode.localSyncEnabled };
    const seedDoc = { discordId: `owner-${mode.name.replace(/\s/g, "-")}`, ...settings, accounts: cloneAccounts() };
    const freshDoc = {
      discordId: seedDoc.discordId,
      ...settings,
      accounts: cloneAccounts(),
      lastAutoManageAttemptAt: 111,
      lastAutoManageSyncAt: 222,
    };
    const events = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const { service, savedDocs } = createMetadataHarness({
      seedDoc,
      freshDoc,
      collectAccountRefresh: async (_doc, accountName) => {
        events.push(`start:${accountName}`);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        inFlight -= 1;
        events.push(`end:${accountName}`);
        return {
          accountName,
          fetchedChars: [{
            charName: accountName === "Main" ? "Char0" : "Char1",
            className: "Refreshed class",
            itemLevel: accountName === "Main" ? 1800 : 1801,
          }],
          resolvedSeed: null,
          attempted: true,
        };
      },
      applyStaleAccountRefreshes: (doc, collected) => {
        events.push("apply");
        for (const refresh of collected) {
          const account = doc.accounts.find(entry => entry.accountName === refresh.accountName);
          account.characters[0].class = refresh.fetchedChars[0].className;
          account.characters[0].itemLevel = refresh.fetchedChars[0].itemLevel;
          account.lastRefreshedAt = Date.now();
        }
      },
    });

    await service.runAutoManageDailyTick({}, now);

    assert.equal(maxInFlight, 1, mode.name);
    assert.deepEqual(events, ["start:Main", "end:Main", "start:Alt", "end:Alt", "apply"], mode.name);
    assert.equal(savedDocs.length, 1, mode.name);
    assert.equal(savedDocs[0].lastDailyRosterAttemptAt, now.getTime(), mode.name);
    assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey, "2026-07-13", mode.name);
    assert.equal(savedDocs[0].lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.success, mode.name);
    assert.equal(savedDocs[0].lastAutoManageAttemptAt, 111, mode.name);
    assert.equal(savedDocs[0].lastAutoManageSyncAt, 222, mode.name);
    assert.deepEqual(savedDocs[0].accounts.map(account => account.characters[0].class),
      ["Refreshed class", "Refreshed class"], mode.name);
    assert.deepEqual(savedDocs[0].accounts.map(account => account.characters[0].assignedRaids),
      [progress, progress], mode.name);
  }
});

test("auto-manage daily scheduler finishes metadata-only configuration changes after collection", async () => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    const now = new Date("2026-07-13T17:05:00.000Z");
    const nowMs = now.getTime();
    for (const {
      name,
      docOverrides,
      expectedOutcome,
      expectedFinished,
    } of [
      {
        name: "auto-manage disabled",
        docOverrides: { autoManageEnabled: false },
        expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.noActionable,
        expectedFinished: true,
      },
      {
        name: "local sync enabled",
        docOverrides: { localSyncEnabled: true },
        expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.noActionable,
        expectedFinished: true,
      },
      {
        name: "roster removed",
        docOverrides: { accounts: [] },
        expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.noRoster,
        expectedFinished: false,
      },
    ]) {
      const savedDocs = [];
      const seedDoc = {
        discordId: "100",
        autoManageEnabled: true,
        accounts: [{ accountName: "Main" }],
      };
      const freshDoc = {
        discordId: "100",
        autoManageEnabled: true,
        localSyncEnabled: false,
        accounts: [{ accountName: "Main" }],
        autoManageDailyLeaseDayKey: "2026-07-13",
        autoManageDailyLeaseUntil: Date.parse("2026-07-13T17:25:00.000Z"),
        autoManageDailyAttemptCount: 1,
        ...docOverrides,
        async save() {
          savedDocs.push({ ...this });
        },
      };
      const findOneDocs = [seedDoc, freshDoc];
      const service = createAutoManageDailySchedulerService({
        User: {
          find: createFindChain([{ discordId: "100" }]),
          findOne: async () => findOneDocs.shift() || null,
          updateOne: async (_query, update) => { freshDoc.autoManageDailyLeaseToken = update.$set.autoManageDailyLeaseToken; return { modifiedCount: 1 }; },
        },
        saveWithRetry: async (fn) => fn(),
        ensureFreshWeek: () => {},
        weekResetStartMs: () => 777,
        acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
        gatherAutoManageLogsForUserDoc: async () => ({ source: "bible" }),
        applyAutoManageCollected: () => {
          throw new Error("configuration drift must settle before apply");
        },
        processEnv: {},
      });

      await service.runAutoManageDailyTick({}, now);

      assert.equal(savedDocs.length, 1, name);
      assert.equal(savedDocs[0].lastDailyRosterAttemptAt, nowMs, name);
      assert.equal(savedDocs[0].lastAutoManageAttemptAt, nowMs, name);
      assert.equal(savedDocs[0].lastAutoManageSyncAt, undefined, name);
      assert.equal(savedDocs[0].lastAutoManageDailyOutcome, expectedOutcome, name);
      assert.equal(savedDocs[0].autoManageDailyLeaseDayKey, "", name);
      assert.equal(savedDocs[0].autoManageDailyLeaseUntil, null, name);
      assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey,
        expectedFinished ? "2026-07-13" : undefined, name);
    }
  } finally {
    console.log = originalLog;
  }
});

test("auto-manage daily scheduler skips a candidate leased or finished after scan", async () => {
  let gatherCalls = 0;
  const releases = [];
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: "100" }]),
      findOne: async () => ({
        discordId: "100",
        autoManageEnabled: true,
        accounts: [{ accountName: "Main" }],
      }),
      updateOne: async () => ({ modifiedCount: 0 }),
    },
    saveWithRetry: async (fn) => fn(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async (discordId) => ({ acquired: true, release: () => releases.push(discordId) }),
    gatherAutoManageLogsForUserDoc: async () => {
      gatherCalls += 1;
      return {};
    },
    applyAutoManageCollected: () => ({ perChar: [] }),
    processEnv: {},
  });

  await service.runAutoManageDailyTick(
    {},
    new Date("2026-07-13T17:05:00.000Z")
  );

  assert.equal(gatherCalls, 0);
  assert.deepEqual(releases, ["100"]);
});

test("auto-manage daily scheduler retries a partial transient report without stamping success", async () => {
  const savedDocs = [];
  const seedDoc = {
    discordId: "100",
    autoManageEnabled: true,
    accounts: [{ accountName: "Main" }],
  };
  const freshDoc = {
    discordId: "100",
    autoManageEnabled: true,
    accounts: [{ accountName: "Main" }],
    autoManageDailyLeaseDayKey: "2026-07-13",
    autoManageDailyAttemptCount: 1,
    async save() {
      savedDocs.push({ ...this });
    },
  };
  const findOneDocs = [seedDoc, freshDoc];
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: "100" }]),
      findOne: async () => findOneDocs.shift() || null,
      updateOne: async (_query, update) => { freshDoc.autoManageDailyLeaseToken = update.$set.autoManageDailyLeaseToken; return { modifiedCount: 1 }; },
    },
    saveWithRetry: async (fn) => fn(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 777,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ source: "bible" }),
    applyAutoManageCollected: () => ({
      perChar: [
        { charName: "Qiylyn", error: null, applied: [] },
        { charName: "Bori", error: "HTTP 503", applied: [] },
      ],
    }),
    processEnv: {},
  });

  await service.runAutoManageDailyTick(
    {},
    new Date("2026-07-13T17:05:00.000Z")
  );

  assert.equal(savedDocs.length, 1);
  assert.equal(
    savedDocs[0].lastAutoManageDailyOutcome,
    AUTO_MANAGE_DAILY_OUTCOME.retryScheduled
  );
  assert.equal(
    savedDocs[0].autoManageDailyNextAttemptAt,
    Date.parse("2026-07-13T17:05:00.000Z") +
      AUTO_MANAGE_DAILY_RETRY_DELAYS_MS[0]
  );
  assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey, undefined);
  assert.equal(savedDocs[0].lastAutoManageSyncAt, undefined);
  assert.equal(savedDocs[0].autoManageDailyLeaseDayKey, "");
  assert.equal(savedDocs[0].autoManageDailyLeaseUntil, null);
});

test("failed account metadata schedules a bounded retry even when auto-manage is off", async () => {
  const now = new Date("2026-07-13T17:05:00.000Z");
  const account = {
    accountName: "Main",
    lastRefreshedAt: 0,
    characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760, assignedRaids: { kazeros: { G1: true } } }],
  };
  const seedDoc = { discordId: "metadata-failure", autoManageEnabled: false, accounts: [JSON.parse(JSON.stringify(account))] };
  const freshDoc = { discordId: seedDoc.discordId, autoManageEnabled: false, accounts: [JSON.parse(JSON.stringify(account))] };
  let collectCalls = 0;
  const { service, savedDocs } = createMetadataHarness({
    seedDoc,
    freshDoc,
    collectAccountRefresh: async () => { collectCalls += 1; return null; },
    applyStaleAccountRefreshes: () => {},
  });

  await service.runAutoManageDailyTick({}, now);

  assert.equal(collectCalls, 1);
  assert.equal(savedDocs.length, 1);
  assert.equal(savedDocs[0].lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.retryScheduled);
  assert.equal(savedDocs[0].autoManageDailyNextAttemptAt,
    now.getTime() + AUTO_MANAGE_DAILY_RETRY_DELAYS_MS[0]);
  assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey, undefined);
  assert.equal(savedDocs[0].lastDailyRosterAttemptAt, now.getTime());
  assert.equal(savedDocs[0].lastAutoManageAttemptAt, undefined);
  assert.deepEqual(savedDocs[0].accounts[0].characters[0].assignedRaids, { kazeros: { G1: true } });
});

test("auto-manage daily scheduler settles all-private reports silently", async () => {
  const savedDocs = [];
  const discordAccess = [];
  const seedDoc = {
    discordId: "100",
    autoManageEnabled: true,
    accounts: [{ accountName: "Main" }],
  };
  const freshDoc = {
    discordId: "100",
    autoManageEnabled: true,
    accounts: [{ accountName: "Main" }],
    autoManageDailyLeaseDayKey: "2026-07-13",
    autoManageDailyAttemptCount: 1,
    async save() {
      savedDocs.push({ ...this });
    },
  };
  const findOneDocs = [seedDoc, freshDoc];
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: "100" }]),
      findOne: async () => findOneDocs.shift() || null,
      updateOne: async (_query, update) => { freshDoc.autoManageDailyLeaseToken = update.$set.autoManageDailyLeaseToken; return { modifiedCount: 1 }; },
    },
    saveWithRetry: async (fn) => fn(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 777,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ source: "bible" }),
    applyAutoManageCollected: () => ({
      perChar: [
        { charName: "Qiylyn", error: "Logs not enabled", applied: [] },
      ],
    }),
    processEnv: {},
  });

  const client = new Proxy({}, {
    get(_target, property) { discordAccess.push(property); return undefined; },
  });
  await service.runAutoManageDailyTick(
    client,
    new Date("2026-07-13T17:05:00.000Z")
  );

  assert.equal(savedDocs.length, 1);
  assert.equal(
    savedDocs[0].lastAutoManageDailyFinishedDayKey,
    "2026-07-13"
  );
  assert.equal(
    savedDocs[0].lastAutoManageDailyOutcome,
    AUTO_MANAGE_DAILY_OUTCOME.allPrivate
  );
  assert.deepEqual(discordAccess, [], "a silent sync must not access Discord channels or users");
});

test("auto-manage daily scheduler persists retry state when gather throws", async () => {
  const warnings = [];
  const events = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const savedDocs = [];
    const seedDoc = {
      discordId: "100",
      autoManageEnabled: true,
      accounts: [{ accountName: "Main" }],
    };
    const retryDoc = {
      discordId: "100",
      autoManageEnabled: true,
      accounts: [{ accountName: "Main" }],
      autoManageDailyLeaseDayKey: "2026-07-13",
      autoManageDailyAttemptCount: 1,
      async save() {
        await Promise.resolve();
        events.push("persist");
        savedDocs.push({ ...this });
      },
    };
    const findOneDocs = [seedDoc, retryDoc];
    const service = createAutoManageDailySchedulerService({
      User: {
        find: createFindChain([{ discordId: "100" }]),
        findOne: async () => findOneDocs.shift() || null,
        updateOne: async (_query, update) => { retryDoc.autoManageDailyLeaseToken = update.$set.autoManageDailyLeaseToken; return { modifiedCount: 1 }; },
      },
      saveWithRetry: async (fn) => fn(),
      ensureFreshWeek: () => {},
      weekResetStartMs: () => 777,
      acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => events.push("release") }),
      gatherAutoManageLogsForUserDoc: async () => {
        throw new Error("upstream unavailable");
      },
      applyAutoManageCollected: () => {
        throw new Error("apply must not run after gather failure");
      },
      processEnv: {},
    });

    await service.runAutoManageDailyTick(
      {},
      new Date("2026-07-13T17:05:00.000Z")
    );

    assert.equal(savedDocs.length, 1);
    assert.equal(
      savedDocs[0].lastAutoManageDailyOutcome,
      AUTO_MANAGE_DAILY_OUTCOME.retryScheduled
    );
    assert.equal(
      savedDocs[0].autoManageDailyNextAttemptAt,
      Date.parse("2026-07-13T17:05:00.000Z") +
        AUTO_MANAGE_DAILY_RETRY_DELAYS_MS[0]
    );
    assert.equal(savedDocs[0].lastDailyRosterAttemptAt, Date.parse("2026-07-13T17:05:00.000Z"));
    assert.equal(savedDocs[0].lastAutoManageAttemptAt, Date.parse("2026-07-13T17:05:00.000Z"));
    assert.equal(savedDocs[0].lastAutoManageSyncAt, undefined);
    assert.match(warnings.join("\n"), /upstream unavailable/);
    assert.deepEqual(events, ["persist", "release"]);
  } finally {
    console.warn = originalWarn;
  }
});

test("transient failure persistence keeps metadata retries enabled across configuration changes", async () => {
  for (const {
    name,
    docOverrides,
    expectedBucket,
    expectedOutcome,
  } of [
    {
      name: "auto-manage disabled",
      docOverrides: { autoManageEnabled: false },
      expectedBucket: "retry-scheduled",
      expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.retryScheduled,
    },
    {
      name: "local sync enabled",
      docOverrides: { localSyncEnabled: true },
      expectedBucket: "retry-scheduled",
      expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.retryScheduled,
    },
    {
      name: "roster removed",
      docOverrides: { accounts: [] },
      expectedBucket: "skipped",
      expectedOutcome: AUTO_MANAGE_DAILY_OUTCOME.noRoster,
    },
  ]) {
    const savedDocs = [];
    const freshDoc = {
      discordId: "100",
      autoManageEnabled: true,
      localSyncEnabled: false,
      accounts: [{ accountName: "Main" }],
      autoManageDailyLeaseDayKey: "2026-07-13",
      autoManageDailyLeaseUntil: Date.parse("2026-07-13T17:25:00.000Z"),
      autoManageDailyAttemptCount: 1,
      ...docOverrides,
      async save() {
        savedDocs.push({ ...this });
      },
    };

    const transition = await persistTransientDailyFailure({
      User: {
        findOne: async () => freshDoc,
      },
      saveWithRetry: async (fn) => fn(),
      discordId: "100",
      dailyContext: { targetDayKey: "2026-07-13" },
      attemptCount: 1,
      nowMs: Date.parse("2026-07-13T17:05:00.000Z"),
    });

    assert.equal(transition.bucket, expectedBucket, name);
    assert.equal(transition.outcome, expectedOutcome, name);
    assert.equal(savedDocs.length, 1, name);
    assert.equal(savedDocs[0].lastAutoManageDailyOutcome, expectedOutcome, name);
    assert.equal(savedDocs[0].autoManageDailyNextAttemptAt,
      expectedBucket === "retry-scheduled"
        ? Date.parse("2026-07-13T17:05:00.000Z") + AUTO_MANAGE_DAILY_RETRY_DELAYS_MS[0]
        : null, name);
    assert.equal(savedDocs[0].lastDailyRosterAttemptAt, Date.parse("2026-07-13T17:05:00.000Z"), name);
    assert.equal(savedDocs[0].autoManageDailyLeaseDayKey, "", name);
    assert.equal(savedDocs[0].autoManageDailyLeaseUntil, null, name);
    assert.equal(savedDocs[0].lastAutoManageDailyFinishedDayKey, undefined, name);
  }
});

test("auto-manage daily scheduler processes candidates sequentially in batches of six", async () => {
  let chain = null;
  let inFlight = 0;
  let maxInFlight = 0;
  const seen = [];
  const candidates = Array.from({ length: 8 }, (_, index) => ({ discordId: `owner-${index}` }));
  const User = {
    find: (query) => {
      chain = createFindChain(candidates, () => {})(query);
      return chain;
    },
  };
  const service = createAutoManageDailySchedulerService({
    User,
    saveWithRetry: async (fn) => fn(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async (discordId) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      seen.push(discordId);
      inFlight -= 1;
      return { acquired: false, release: () => {} };
    },
    gatherAutoManageLogsForUserDoc: async () => ({}),
    applyAutoManageCollected: () => ({ perChar: [] }),
    processEnv: {},
  });

  await service.runAutoManageDailyTick({});

  assert.equal(chain.limitArg, AUTO_MANAGE_DAILY_BATCH_SIZE);
  assert.equal(AUTO_MANAGE_DAILY_BATCH_SIZE, 6);
  assert.deepEqual(chain.sortArg, { lastDailyRosterAttemptAt: 1 });
  assert.equal(chain.selectArg, "discordId");
  assert.equal(maxInFlight, 1);
  assert.deepEqual(seen, candidates.slice(0, 6).map(candidate => candidate.discordId));
});

// Metadata-only users (auto-manage off), each with one stale roster.
function createRosterBatchHarness({ ids, collectAccountRefresh, ...deps }) {
  const docs = new Map(ids.map(discordId => [discordId, {
    discordId,
    autoManageEnabled: false,
    accounts: [{ accountName: `${discordId}-main`, lastRefreshedAt: 0, characters: [{ name: `${discordId}-char` }] }],
    async save() { this.saves = (this.saves || 0) + 1; },
  }]));
  const slots = [];
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain(ids.map(discordId => ({ discordId }))),
      findOne: async ({ discordId }) => docs.get(discordId),
      updateOne: async (filter, update) => {
        Object.assign(docs.get(filter.discordId), update.$set);
        return { modifiedCount: 1 };
      },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async (discordId) => { slots.push(discordId); return { acquired: true, release: () => {} }; },
    gatherAutoManageLogsForUserDoc: async () => assert.fail("metadata-only users gather no clear logs"),
    applyAutoManageCollected: () => assert.fail("metadata-only users apply no raid progress"),
    collectAccountRefresh,
    processEnv: {},
    ...deps,
  });
  return { service, docs, slots };
}

const failedRefresh = (accountName, failureKind) => ({
  accountName, fetchedChars: null, resolvedSeed: null, attempted: true, failureKind,
});

test("a roster Bible no longer has settles the day instead of retrying", async () => {
  const now = new Date("2026-10-02T17:05:00.000Z");
  const { service, docs } = createRosterBatchHarness({
    ids: ["gone"],
    collectAccountRefresh: async (_userDoc, accountName) => failedRefresh(accountName, "notFound"),
  });

  await service.runAutoManageDailyTick({}, now);

  const doc = docs.get("gone");
  assert.equal(doc.lastAutoManageDailyFinishedDayKey, getAutoManageDailyContext(now).targetDayKey);
  assert.equal(doc.lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.noActionable);
});

test("a rate-limited refresh hands its attempt back and stops the batch", async () => {
  const now = new Date("2026-10-02T17:05:00.000Z");
  let backoffMs = 0;
  const { service, docs, slots } = createRosterBatchHarness({
    ids: ["first", "second"],
    // A 429 opens the shared limiter's backoff, as BibleRequestLimiter does.
    collectAccountRefresh: async (_userDoc, accountName) => {
      backoffMs = 60_000;
      return failedRefresh(accountName, "rateLimit");
    },
    getBibleBackoffRemainingMs: () => backoffMs,
  });

  await service.runAutoManageDailyTick({}, now);

  assert.deepEqual(slots, ["first"], "the rest of the batch waits for the next tick");
  const doc = docs.get("first");
  assert.equal(doc.saves, 1);
  assert.equal(doc.autoManageDailyAttemptCount, 0, "a Bible throttle does not use up a retry");
  assert.equal(doc.lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.rateLimited);
  assert.equal(doc.autoManageDailyNextAttemptAt, now.getTime() + 15 * 60 * 1000);
  assert.equal(doc.autoManageDailyRateLimitDeferCount, 1);
  assert.equal(doc.autoManageDailyLeaseToken, "");
  assert.equal(doc.lastAutoManageDailyFinishedDayKey, undefined);
});

test("a user that always hits HTTP 429 backs off and stops being claimed after the daily defer cap", async () => {
  const startMs = Date.parse("2026-10-02T17:05:00.000Z");
  const targetDayKey = getAutoManageDailyContext(new Date(startMs)).targetDayKey;
  const doc = {
    discordId: "throttled",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{ accountName: "Imissherbro", lastRefreshedAt: startMs, characters: [{ name: "Imissherbro" }] }],
    async save() { this.saves = (this.saves || 0) + 1; },
  };
  let claims = 0;
  const isAvailable = (nowMs) =>
    doc.lastAutoManageDailyFinishedDayKey !== targetDayKey
    && (!doc.autoManageDailyLeaseUntil || doc.autoManageDailyLeaseUntil <= nowMs)
    && (!doc.autoManageDailyNextAttemptAt || doc.autoManageDailyNextAttemptAt <= nowMs);

  let currentNowMs = startMs;
  const dynamicUser = {
    find: () => createFindChain(isAvailable(currentNowMs) ? [{ discordId: "throttled" }] : [])(),
    findOne: async () => doc,
    updateOne: async (_filter, update) => {
      if (!isAvailable(currentNowMs)) return { modifiedCount: 0 };
      claims += 1;
      Object.assign(doc, update.$set);
      return { modifiedCount: 1 };
    },
  };
  const liveService = createAutoManageDailySchedulerService({
    User: dynamicUser,
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 0,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => [{ error: "Bible logs API returned HTTP 429" }],
    applyAutoManageCollected: () => ({ perChar: [{ error: "Bible logs API returned HTTP 429" }] }),
    collectAccountRefresh: async () => assert.fail("fresh account should not refresh"),
    applyStaleAccountRefreshes: () => {},
    processEnv: {},
  });

  // 1st attempt at T+0 -> deferred 15m
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 1);
  assert.equal(doc.autoManageDailyNextAttemptAt, startMs + 15 * 60 * 1000);

  // T+10m (before 15m) -> not claimed
  currentNowMs = startMs + 10 * 60 * 1000;
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 1);

  // 2nd attempt at T+15m -> deferred 30m
  currentNowMs = startMs + 15 * 60 * 1000;
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 2);
  assert.equal(doc.autoManageDailyNextAttemptAt, currentNowMs + 30 * 60 * 1000);

  // 3rd attempt at T+45m -> deferred 60m
  currentNowMs += 30 * 60 * 1000;
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 3);
  assert.equal(doc.autoManageDailyNextAttemptAt, currentNowMs + 60 * 60 * 1000);

  // 4th attempt at T+105m -> hits daily cap and settles as rate-limited
  currentNowMs += 60 * 60 * 1000;
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 4);
  assert.equal(doc.lastAutoManageDailyFinishedDayKey, targetDayKey);
  assert.equal(doc.lastAutoManageDailyOutcome, AUTO_MANAGE_DAILY_OUTCOME.rateLimited);
  assert.equal(doc.autoManageDailyNextAttemptAt, null);

  // Later ticks the same day never claim this user again
  currentNowMs += 2 * 60 * 60 * 1000;
  await liveService.runAutoManageDailyTick({}, new Date(currentNowMs));
  assert.equal(claims, 4);
});

test("a tick starts no roster while the Bible backoff is active", async () => {
  let notified = 0;
  const { service, slots } = createRosterBatchHarness({
    ids: ["waiting"],
    collectAccountRefresh: async () => assert.fail("no Bible request while the backoff is active"),
    getBibleBackoffRemainingMs: () => 30_000,
    notifyDailyRosterSync: async () => { notified += 1; },
  });

  await service.runAutoManageDailyTick({}, new Date("2026-10-02T17:05:00.000Z"));

  assert.deepEqual(slots, []);
  assert.equal(notified, 1, "the completion check needs no Bible request");
});

test("daily roster refreshes are spaced out so the midnight run does not trip Bible's limit", async () => {
  const events = [];
  const { service } = createRosterBatchHarness({
    ids: ["one", "two"],
    collectAccountRefresh: async (_userDoc, accountName) => {
      events.push(`refresh:${accountName}`);
      return failedRefresh(accountName, "other");
    },
    waitFn: async (ms) => { events.push(`wait:${ms}`); },
  });

  await service.runAutoManageDailyTick({}, new Date("2026-10-02T17:05:00.000Z"));

  assert.deepEqual(events, [
    `wait:${DAILY_ROSTER_REFRESH_GAP_MS}`, "refresh:one-main",
    `wait:${DAILY_ROSTER_REFRESH_GAP_MS}`, "refresh:two-main",
  ]);
});

test("daily auto-manage log gathering passes sequential pacing options to gatherAutoManageLogsForUserDoc", async () => {
  const now = new Date("2026-10-02T17:05:00.000Z");
  const gatherCalls = [];
  const waitFn = async () => {};
  const doc = {
    discordId: "paced-user",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{ accountName: "Main", lastRefreshedAt: now.getTime(), characters: [{ name: "Main" }] }],
    async save() { this.saves = (this.saves || 0) + 1; },
  };
  const service = createAutoManageDailySchedulerService({
    User: {
      find: createFindChain([{ discordId: "paced-user" }]),
      findOne: async () => doc,
      updateOne: async (_filter, update) => {
        Object.assign(doc, update.$set);
        return { modifiedCount: 1 };
      },
    },
    saveWithRetry: operation => operation(),
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 1234,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async (seedDoc, weekResetStart, options) => {
      gatherCalls.push({ seedDoc, weekResetStart, options });
      return [];
    },
    applyAutoManageCollected: () => ({ perChar: [{ error: null, applied: [] }] }),
    collectAccountRefresh: async () => assert.fail("fresh account should not refresh"),
    applyStaleAccountRefreshes: () => {},
    waitFn,
    processEnv: {},
  });

  await service.runAutoManageDailyTick({}, now);

  assert.equal(gatherCalls.length, 1);
  assert.deepEqual(gatherCalls[0].options, {
    concurrency: 1,
    requestGapMs: DAILY_ROSTER_REFRESH_GAP_MS,
    waitFn,
  });
});
