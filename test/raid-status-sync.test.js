"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createRaidStatusSync,
} = require("../bot/handlers/raid-status/sync/sync");
const {
  createAutoManageSyncService,
} = require("../bot/services/auto-manage/runtime/sync");

function createSync(overrides = {}) {
  return createRaidStatusSync({
    User: {
      findOne: async () => {
        throw new Error("fresh read path must not query Mongo again");
      },
    },
    saveWithRetry: async (operation) => operation(),
    ensureFreshWeek: () => false,
    collectStaleAccountRefreshes: async () => [],
    applyStaleAccountRefreshes: () => false,
    waitWithBudget: async (promise) => ({ timedOut: false, value: await promise }),
    acquireAutoManageSyncSlot: async () => ({ acquired: false, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => null,
    applyAutoManageCollected: () => ({ perChar: [] }),
    commitAutoManageCollected: async () => ({
      status: "attempt-stamped",
      report: null,
      snapshot: null,
    }),
    applyAutoManageCollectedForStatus: async () => {},
    stampAutoManageAttempt: async () => {},
    weekResetStartMs: () => 0,
    STATUS_AUTO_MANAGE_PIGGYBACK_BUDGET_MS: 2500,
    ...overrides,
  });
}

test("raid-status fresh snapshot reuses the seed document without another Mongo read", async () => {
  let saveAttempts = 0;
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: false,
    toObject: () => ({
      discordId: "user-1",
      accounts: [{ accountName: "Roster", characters: [] }],
      autoManageEnabled: false,
    }),
  };
  const sync = createSync({
    saveWithRetry: async (operation) => {
      saveAttempts += 1;
      return operation();
    },
  });

  const result = await sync.loadStatusUserDoc("user-1", seedDoc);

  assert.equal(saveAttempts, 0);
  assert.deepEqual(result.userDoc, seedDoc.toObject());
  assert.equal(result.piggybackOutcome.outcome, "not-applicable");
});

test("raid-status changed week still enters the retry write path", async () => {
  let mongoReads = 0;
  let saves = 0;
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: false,
  };
  const freshDoc = {
    ...seedDoc,
    save: async () => {
      saves += 1;
    },
    toObject: () => ({ ...seedDoc }),
  };
  const sync = createSync({
    User: {
      findOne: async () => {
        mongoReads += 1;
        return freshDoc;
      },
    },
    ensureFreshWeek: () => true,
  });

  const result = await sync.loadStatusUserDoc("user-1", seedDoc);

  assert.equal(mongoReads, 1);
  assert.equal(saves, 1);
  assert.deepEqual(result.userDoc, seedDoc);
});

test("raid-status prepares a fresh render copy and starts sync lazily once", async () => {
  let refreshCollections = 0;
  const seedDoc = {
    discordId: "user-1",
    weeklyResetKey: "old",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: false,
  };
  const sync = createSync({
    ensureFreshWeek: (doc) => {
      doc.weeklyResetKey = "fresh";
      return false;
    },
    collectStaleAccountRefreshes: async () => {
      refreshCollections += 1;
      return [];
    },
  });

  const prepared = sync.prepareStatusUserDoc("user-1", seedDoc);

  assert.equal(prepared.userDoc.weeklyResetKey, "fresh");
  assert.equal(seedDoc.weeklyResetKey, "old");
  assert.equal(refreshCollections, 0);

  const first = prepared.startBackgroundRefresh();
  const second = prepared.startBackgroundRefresh();
  assert.equal(first, second);
  await first;
  assert.equal(refreshCollections, 1);
});

test("raid-status manual sync stamps and saves a successful report", async () => {
  let mongoReads = 0;
  let saves = 0;
  let fallbackStamps = 0;
  let releases = 0;
  let acquiredCallbacks = 0;
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = {
    ...seedDoc,
    save: async () => {
      saves += 1;
    },
  };
  const renderedDoc = {
    ...seedDoc,
    lastAutoManageAttemptAt: "persisted",
    lastAutoManageSyncAt: "persisted",
  };
  freshDoc.toObject = () => renderedDoc;
  const User = {
    findOne: () => {
      mongoReads += 1;
      if (mongoReads === 1) return Promise.resolve(seedDoc);
      if (mongoReads === 2) return Promise.resolve(freshDoc);
      return { lean: async () => renderedDoc };
    },
  };
  const applyAutoManageCollected = () => ({
    perChar: [{ error: null, applied: ["gate-1"] }],
  });
  const { commitAutoManageCollected } = createAutoManageSyncService({
    User,
    saveWithRetry: async (operation) => operation(),
    ensureFreshWeek: () => false,
    applyAutoManageCollected,
  });
  const sync = createSync({
    User,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => { releases += 1; } }),
    gatherAutoManageLogsForUserDoc: async () => ({ collected: true }),
    applyAutoManageCollected,
    commitAutoManageCollected,
    stampAutoManageAttempt: async () => {
      fallbackStamps += 1;
    },
  });

  const result = await sync.runManualStatusSync("user-1", {
    onAcquired: async () => {
      acquiredCallbacks += 1;
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.outcome.outcome, "applied");
  assert.equal(result.outcome.newGatesApplied, 1);
  assert.equal(result.userDoc, renderedDoc);
  assert.equal(saves, 1);
  assert.equal(fallbackStamps, 0);
  assert.equal(releases, 1);
  assert.equal(acquiredCallbacks, 1);
  assert.equal(mongoReads, 2);
  assert.equal(freshDoc.lastAutoManageAttemptAt, freshDoc.lastAutoManageSyncAt);
  assert.ok(Number.isFinite(freshDoc.lastAutoManageAttemptAt));
});

const ALL_FAILED_REPORT = () => ({ perChar: [{ error: "HTTP 429", applied: [] }] });

test("raid-status manual sync reports failed when every character failed", async () => {
  let mongoReads = 0;
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = { ...seedDoc, save: async () => {}, toObject: () => ({ ...seedDoc }) };
  const User = {
    findOne: () => {
      mongoReads += 1;
      if (mongoReads === 1) return Promise.resolve(seedDoc);
      if (mongoReads === 2) return Promise.resolve(freshDoc);
      return { lean: async () => ({ ...seedDoc }) };
    },
  };
  const { commitAutoManageCollected } = createAutoManageSyncService({
    User,
    saveWithRetry: async (operation) => operation(),
    ensureFreshWeek: () => false,
    applyAutoManageCollected: ALL_FAILED_REPORT,
  });
  const sync = createSync({
    User,
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ collected: true }),
    applyAutoManageCollected: ALL_FAILED_REPORT,
    commitAutoManageCollected,
  });

  const result = await sync.runManualStatusSync("user-1", {});

  assert.equal(result.outcome.outcome, "failed");
});

function createGatherFailureSync({ stampAutoManageAttempt }) {
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const counters = { commits: 0, releases: 0 };
  const sync = createSync({
    User: {
      findOne: () => {
        const read = Promise.resolve(seedDoc);
        read.lean = async () => ({ ...seedDoc });
        return read;
      },
    },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => { counters.releases += 1; } }),
    gatherAutoManageLogsForUserDoc: async () => {
      throw new Error("bible down");
    },
    commitAutoManageCollected: async () => {
      counters.commits += 1;
      return { status: "committed", report: null, snapshot: null };
    },
    stampAutoManageAttempt,
  });
  return { sync, counters };
}

test("raid-status manual sync starts the cooldown when the gather throws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const stamps = [];
  const { sync, counters } = createGatherFailureSync({
    stampAutoManageAttempt: async (discordId) => {
      stamps.push(discordId);
    },
  });

  const result = await sync.runManualStatusSync("user-1", {});

  assert.deepEqual(
    { outcome: result.outcome.outcome, stamps, commits: counters.commits, releases: counters.releases },
    { outcome: "failed", stamps: ["user-1"], commits: 0, releases: 1 }
  );
});

test("raid-status manual sync stamps a failed gather once even when the stamp rejects", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  let stampCalls = 0;
  const { sync } = createGatherFailureSync({
    stampAutoManageAttempt: async () => {
      stampCalls += 1;
      throw new Error("mongo down");
    },
  });

  const result = await sync.runManualStatusSync("user-1", {});

  assert.equal(result.outcome.outcome, "failed");
  assert.equal(stampCalls, 1);
});

test("raid-status manual sync answers failed when taking the sync slot throws", async (t) => {
  t.mock.method(console, "error", () => {});
  const stamps = [];
  const sync = createSync({
    User: { findOne: () => ({ lean: async () => ({ discordId: "user-1" }) }) },
    acquireAutoManageSyncSlot: async () => { throw new Error("slot lookup failed"); },
    stampAutoManageAttempt: async (discordId) => { stamps.push(discordId); },
  });

  const result = await sync.runManualStatusSync("user-1", {});

  assert.deepEqual([result.status, result.outcome.outcome, stamps], ["completed", "failed", ["user-1"]]);
});

test("raid-status card-open sync reports failed when every character failed", async () => {
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = { ...seedDoc, save: async () => {}, toObject: () => ({ ...seedDoc }) };
  const sync = createSync({
    User: { findOne: async () => freshDoc },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ collected: true }),
    applyAutoManageCollected: ALL_FAILED_REPORT,
  });

  const result = await sync.loadStatusUserDoc("user-1", seedDoc);

  assert.equal(result.piggybackOutcome.outcome, "failed");
});

test("raid-status card-open sync with no character to read is not a failure", async () => {
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = { ...seedDoc, save: async () => {}, toObject: () => ({ ...seedDoc }) };
  const sync = createSync({
    User: { findOne: async () => freshDoc },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ collected: true }),
    applyAutoManageCollected: () => ({ perChar: [] }),
  });

  const result = await sync.loadStatusUserDoc("user-1", seedDoc);

  assert.equal(result.piggybackOutcome.outcome, "synced-no-new");
});

test("raid-status card-open sync where every character has private logs is not a Bible failure", async () => {
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = { ...seedDoc, save: async () => {}, toObject: () => ({ ...seedDoc }) };
  const sync = createSync({
    User: { findOne: async () => freshDoc },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => ({ collected: true }),
    applyAutoManageCollected: () => ({ perChar: [{ error: "Logs not enabled", applied: [] }] }),
  });

  const result = await sync.loadStatusUserDoc("user-1", seedDoc);

  assert.equal(result.piggybackOutcome.outcome, "synced-no-new");
});

test("raid-status fast within-budget piggyback invokes onAutoManageCollected once", async () => {
  const hookPayloads = [];
  const collected = [{ logs: [{ id: "enc-fast-1" }] }];
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: true,
  };
  const freshDoc = { ...seedDoc, save: async () => {}, toObject: () => ({ ...seedDoc }) };
  const sync = createSync({
    User: { findOne: async () => freshDoc },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => collected,
    applyAutoManageCollected: () => ({ perChar: [{ applied: [] }] }),
    weekResetStartMs: () => 999,
    onAutoManageCollected: (payload) => hookPayloads.push(payload),
  });

  await sync.loadStatusUserDoc("user-1", seedDoc);
  await Promise.resolve();

  assert.deepEqual(hookPayloads, [
    { discordId: "user-1", weekResetStart: 999, collected },
  ]);
});

test("prepareStatusUserDoc skips background refresh when week, rosters, and auto-manage are already fresh", () => {
  const seedDoc = {
    discordId: "user-1",
    accounts: [{ accountName: "Roster", characters: [] }],
    autoManageEnabled: false,
    lastAutoManageAttemptAt: Date.now(),
  };
  const freshSync = createSync({
    ensureFreshWeek: () => false,
    hasStaleAccountRefreshes: () => false,
  });
  const preparedFresh = freshSync.prepareStatusUserDoc("user-1", seedDoc);
  assert.equal(preparedFresh.startBackgroundRefresh, null);

  const staleRosterSync = createSync({
    ensureFreshWeek: () => false,
    hasStaleAccountRefreshes: () => true,
  });
  assert.equal(typeof staleRosterSync.prepareStatusUserDoc("user-1", seedDoc).startBackgroundRefresh, "function");

  const weekRolloverSync = createSync({
    ensureFreshWeek: () => true,
    hasStaleAccountRefreshes: () => false,
  });
  assert.equal(typeof weekRolloverSync.prepareStatusUserDoc("user-1", seedDoc).startBackgroundRefresh, "function");

  const dueAutoSync = createSync({
    ensureFreshWeek: () => false,
    hasStaleAccountRefreshes: () => false,
  });
  const autoSeed = { ...seedDoc, autoManageEnabled: true, lastAutoManageAttemptAt: 0 };
  assert.equal(typeof dueAutoSync.prepareStatusUserDoc("user-1", autoSeed).startBackgroundRefresh, "function");
});
