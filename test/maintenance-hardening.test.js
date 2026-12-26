"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { hasRaidMode, isSelectableMode, getRaidGateForBoss } = require("../bot/domain/raid-catalog");
const { normalizeDifficulty } = require("../bot/services/local-sync/core/catalog");
const { parseGoldModeValues } = require("../bot/handlers/raid-status/gold/gold-actions");
const {
  RAID_CHECK_BUTTON_HANDLER,
  getRaidCheckButtonRoute,
} = require("../bot/handlers/raid-check/button-routes");
const { getRosterPickerRoute } = require("../bot/handlers/roster/picker/picker-routes");
const { handleRosterPickerNavigationAction } = require("../bot/handlers/roster/picker/button-flow");
const { getClassName, getClassInfoByNumericId } = require("../bot/models/Class");
const { resolveCurrentWeekStartMs } = require("../bot/services/local-sync/core/apply/apply-targets");
const { createNonOverlappingIntervalRunner } = require("../bot/services/raid/schedulers/scheduler-runner");
const {
  createPublicSupportWhitelistRunner,
  createPublicSupportWhitelistWiring,
} = require("../bot/services/support-whitelist/public-runner");
const {
  createAutoManageDailySchedulerService,
} = require("../bot/services/raid/schedulers/auto-manage-daily-scheduler");
const { postWeeklyResetAnnouncements } = require("../bot/services/raid/schedulers/weekly-reset");
const { finishPreviewJob } = require("../bot/services/local-sync/core/preview-jobs");
const {
  createWorldEventReminderSchedulerService,
} = require("../bot/services/raid/schedulers/world-event-reminder-scheduler");

test("catalog, gold, class, and button route helpers reject Object.prototype keys", async () => {
  assert.equal(hasRaidMode("kazeros", "constructor"), false);
  assert.equal(hasRaidMode("constructor", "normal"), false);
  assert.equal(isSelectableMode("kazeros", "constructor"), false);
  assert.equal(isSelectableMode("__proto__", "hard"), false);

  assert.equal(normalizeDifficulty("constructor"), null);
  assert.equal(normalizeDifficulty("__proto__"), null);

  const webPreviewUtils = await import("../web/js/sync/preview-utils.js");
  assert.equal(webPreviewUtils.normalizeDifficulty("constructor"), null);
  assert.equal(webPreviewUtils.normalizeDifficulty("toString"), null);

  const gold = parseGoldModeValues(["kazeros::constructor"]);
  assert.equal(gold.invalid, true);

  const raidCheckRoute = getRaidCheckButtonRoute("raid-check:constructor:123");
  assert.equal(raidCheckRoute.handler, RAID_CHECK_BUTTON_HANDLER.unsupported);

  assert.equal(getRosterPickerRoute("roster:toString:sess1"), null);

  const handledNav = await handleRosterPickerNavigationAction({
    context: { action: "constructor", sessionId: "s1", session: {} },
    interaction: {},
    lang: "en",
    editInteractionReply: async () => assert.fail("must not handle prototype action"),
    buildSelectionEmbed: () => ({}),
    buildSelectionComponents: () => [],
    buildCancelledEmbed: () => ({}),
  });
  assert.equal(handledNav, false);

  assert.equal(getClassName("constructor"), "Constructor");
  assert.deepEqual(getClassInfoByNumericId("constructor"), {
    classId: "constructor",
    bibleId: "",
    className: "",
  });
});

test("bootstrapAuthSession stop() clears interval and header so expiration cannot overwrite revoked state", async () => {
  const { bootstrapAuthSession } = await import("../web/js/core/auth.js");
  const cleared = [];
  let intervalCb = null;
  let expiredCalls = 0;
  const whoEl = { innerHTML: "", dataset: {} };
  const windowRef = {};
  const expSec = Math.floor(Date.now() / 1000) + 120;

  const session = bootstrapAuthSession({
    token: "tok-1",
    payload: { discordId: "u1", username: "Artist", exp: expSec },
    whoEl,
    t: (key) => key,
    escapeHtml: (s) => String(s),
    onExpire: () => { expiredCalls += 1; },
    windowRef,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 77;
    },
    clearIntervalFn: (id) => { cleared.push(id); },
  });

  assert.equal(session.state.kind, "ok");
  assert.ok(whoEl.innerHTML.includes("Artist"));
  assert.equal(typeof intervalCb, "function");

  session.stop("revoked");
  assert.deepEqual(cleared, [77]);
  assert.equal(session.state.kind, "revoked");
  assert.equal(whoEl.innerHTML, "");
  assert.equal(whoEl.dataset.tone, undefined);
  assert.equal(expiredCalls, 0);
});

test("resolveCurrentWeekStartMs rejects null/empty/false instead of coercing to epoch 0", () => {
  assert.ok(resolveCurrentWeekStartMs(null) > 0);
  assert.ok(resolveCurrentWeekStartMs("") > 0);
  assert.ok(resolveCurrentWeekStartMs(false) > 0);
  assert.equal(resolveCurrentWeekStartMs(0), 0);
  assert.equal(resolveCurrentWeekStartMs(1_700_000_000_000), 1_700_000_000_000);
});

test("clock-aligned scheduler runner does not double-fire 1ms apart on early timer wakeup", async () => {
  const startMs = Date.parse("2026-07-13T16:57:30.000Z");
  let now = startMs;
  const calls = [];
  const timers = [];

  const runner = createNonOverlappingIntervalRunner({
    tickMs: 5 * 60_000,
    alignToClock: true,
    nowMs: () => now,
    setTimeoutFn: (fn, ms) => {
      const handle = { ms };
      timers.push({ fn, handle });
      return handle;
    },
    clearTimeoutFn: () => {},
    runTick: async () => { calls.push(now); },
  });

  runner.start();
  await Promise.resolve();
  assert.equal(timers[0].handle.ms, 2.5 * 60_000);

  // OS timer fires 1ms before 17:00:00.000Z and runTick completes immediately.
  now = Date.parse("2026-07-13T16:59:59.999Z");
  await timers[0].fn();

  assert.equal(calls.length, 2);
  assert.equal(timers[1].handle.ms, 5 * 60_000 + 1, "must target 17:05:00.000Z, not 1ms later");
});

test("lookback pass does not stamp weekly completion when all encounters fail transiently", async () => {
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const histMs = Date.UTC(2026, 11, 3, 12, 0, 0);
  let markedCompleted = false;
  let fetchInfoCalls = 0;

  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: false, reason: "http_503" }),
    },
    encounterClient: {
      fetchEncounterInfo: async () => {
        fetchInfoCalls += 1;
        return { ok: false, kind: "fetch_error", message: "socket hang up" };
      },
    },
    stateStore: {
      filterUnseenEncounterIds: async (ids) => ids,
      markEncounterSeen: async () => {},
      getPublicDailyBudget: async () => ({ dayKey: "2026-12-16", remaining: 24 }),
      recordPublicDailyProposals: async () => {},
      getMonthlyLookbackBudget: async () => ({ monthKey: "2026-12", remaining: 2 }),
      recordMonthlyLookbackProposals: async () => {},
      hasCompletedLookbackForWeek: async () => false,
      markLookbackCompletedForWeek: async () => { markedCompleted = true; },
    },
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => [{
      logs: [{ id: "histErr1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: histMs, isBus: false }],
    }],
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => weekResetMs + 24 * 60 * 60 * 1000,
    log: { warn: () => {}, log: () => {} },
  });

  await runner.handleAutoManageCollected({
    discordId: "u-lookback",
    weekResetStart: weekResetMs,
    collected: [],
  });

  assert.equal(fetchInfoCalls, 1, "lookback pass must actually attempt the historical encounter");
  assert.equal(markedCompleted, false, "all-error lookback pass must not stamp weekly cursor");
});

test("default lookback fetcher skips publicLogDisabled characters and spaces character fetches", async () => {
  let selectArg = "";
  const waits = [];
  const bibleUrls = [];
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);

  const User = {
    findOne: () => ({
      select: (fields) => {
        selectArg = fields;
        return {
          lean: async () => ({
            accounts: [{
              characters: [
                { bibleSerial: "s1", bibleCid: "c1", bibleRid: "r1", class: "Bard", publicLogDisabled: false },
                { bibleSerial: "s2", bibleCid: "c2", bibleRid: "r2", class: "Artist", publicLogDisabled: true },
                { bibleSerial: "s3", bibleCid: "c3", bibleRid: "r3", class: "Paladin" },
              ],
            }],
          }),
        };
      },
    }),
  };

  const runner = createPublicSupportWhitelistWiring({
    User,
    bibleLimiter: { run: (fn) => fn() },
    resolveRaidGate: () => ({ raidKey: "kazeros", gate: "G2" }),
    env: {
      LOALOGS_AUTO_WHITELIST_URL: "https://loalogs.example",
      INTERNAL_API_SECRET: "secret-1234567890-valid",
    },
    fetchImpl: async (url) => {
      const text = String(url);
      if (text.includes("/internal/whitelist-sup-auto/config")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ ok: true, enabled: true }),
        };
      }
      bibleUrls.push(text);
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ logs: [] }),
      };
    },
    SeenEncounterModel: {
      find: () => ({ select: () => ({ lean: async () => [] }) }),
      updateOne: async () => {},
    },
    DailyBudgetModel: {
      findOne: () => ({ select: () => ({ lean: async () => null }) }),
      updateOne: async () => {},
    },
    MonthlyLookbackBudgetModel: {
      findOne: () => ({ select: () => ({ lean: async () => null }) }),
      updateOne: async () => {},
    },
    LookbackCursorModel: {
      findOne: () => ({ select: () => ({ lean: async () => null }) }),
      updateOne: async () => {},
    },
    encounterSpacingMs: 250,
    waitFn: async (ms) => { waits.push(ms); },
    nowFn: () => weekResetMs + 24 * 60 * 60 * 1000,
    log: { warn: () => {}, log: () => {} },
  });

  await runner.handleAutoManageCollected({
    discordId: "u1",
    weekResetStart: weekResetMs,
    collected: [],
  });

  assert.match(selectArg, /publicLogDisabled/);
  assert.equal(bibleUrls.length, 2, "disabled character must be skipped");
  assert.deepEqual(waits, [250], "second character fetch must wait requestGapMs");
});

test("auto-manage daily tick passes instant to weekResetStartMs and awaits onAutoManageCollected", async () => {
  const seenInstants = [];
  let hookFinished = false;
  let releaseHook = null;
  const tickDate = new Date("2026-12-16T00:05:00.000Z");
  const doc = {
    discordId: "u1",
    autoManageEnabled: true,
    accounts: [{
      accountName: "Main",
      lastRefreshedAt: tickDate.getTime(),
      characters: [{ name: "CharA" }],
    }],
    save: async () => {},
  };

  const service = createAutoManageDailySchedulerService({
    User: {
      find: () => ({
        sort: () => ({
          limit: () => ({
            select: () => ({
              lean: async () => [{ discordId: "u1" }],
            }),
          }),
        }),
      }),
      findOne: async () => doc,
      updateOne: async (_filter, update) => {
        Object.assign(doc, update.$set);
        return { modifiedCount: 1 };
      },
    },
    saveWithRetry: (op) => op(),
    ensureFreshWeek: () => {},
    weekResetStartMs: (instant) => {
      seenInstants.push(instant);
      return Date.UTC(2026, 11, 9, 10, 0, 0);
    },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => [{ logs: [{ id: "enc1" }] }],
    applyAutoManageCollected: () => ({ perChar: [{ error: null, applied: [] }] }),
    collectAccountRefresh: async () => ({ attempted: false }),
    applyStaleAccountRefreshes: () => {},
    onAutoManageCollected: () => new Promise((resolve) => {
      releaseHook = () => {
        hookFinished = true;
        resolve();
      };
    }),
    processEnv: {},
  });

  let tickResolved = false;
  const tickPromise = service.runAutoManageDailyTick({}, tickDate).then(() => {
    tickResolved = true;
  });

  for (let i = 0; i < 10 && !releaseHook; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(typeof releaseHook, "function", "hook should start before tick resolves");
  assert.equal(tickResolved, false, "tick must stay in flight while Phase 2 hook runs");

  releaseHook();
  await tickPromise;
  assert.equal(hookFinished, true);
  assert.equal(seenInstants.length, 1);
  assert.equal(seenInstants[0].getTime(), tickDate.getTime());
});

test("weekly-reset claim guard sends explicit null when raidChannelId is absent", async () => {
  const seenFilters = [];
  const cfg = {
    guildId: "g-only-weekly",
    lastWeeklyAnnouncementKey: "2026-W34",
    announcements: { weeklyReset: { enabled: true, channelId: "weekly-chan" } },
  };
  await postWeeklyResetAnnouncements({}, "2026-W35", {
    GuildConfigModel: {
      find: () => ({ lean: async () => [cfg] }),
      findOneAndUpdate: async (filter) => {
        seenFilters.push(filter);
        return null;
      },
    },
    getGuildLanguageFn: async () => "vi",
    resolveGuildChannelFn: async () => ({ send: async () => ({ delete: async () => {} }) }),
    setTimeoutFn: () => null,
    nowDate: () => new Date(Date.UTC(2026, 7, 26, 10, 30, 0)),
  });

  assert.equal(seenFilters.length, 1);
  assert.equal(Object.hasOwn(seenFilters[0], "raidChannelId"), true);
  assert.equal(seenFilters[0].raidChannelId, null);
});

test("finishPreviewJob uses injected nowMs for appliedAt and world-event scheduler logs via injected log.error", async () => {
  let capturedUpdate = null;
  const fixedNow = Date.UTC(2026, 11, 16, 4, 0, 0);
  await finishPreviewJob("job-1", "u1", { ok: true }, {
    nowMs: () => fixedNow,
    PreviewModel: {
      findOneAndUpdate: async (_filter, update) => {
        capturedUpdate = update;
        return { jobId: "job-1" };
      },
    },
  });
  assert.equal(capturedUpdate.$set.appliedAt.getTime(), fixedNow);

  const loggedErrors = [];
  const reminderService = createWorldEventReminderSchedulerService({
    GuildConfig: {
      find: () => ({ lean: async () => { throw new Error("db down"); } }),
    },
    getAnnouncementsConfig: () => ({}),
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async () => {},
    t: () => "",
    // Saturday 11:40 VN (04:40 UTC): 20 minutes before 12:00 VN Field Boss / Chaos Gate window
    nowDate: () => new Date("2026-12-12T04:40:00.000Z"),
    log: {
      log: () => {},
      warn: () => {},
      error: (...args) => loggedErrors.push(args),
    },
  });
  await reminderService.runWorldEventReminderTick({});
  assert.equal(loggedErrors.length, 1);
  assert.match(String(loggedErrors[0][0]), /config load failed/);
});

test("file-persistence closes IndexedDB handles after transaction completion and errors", async () => {
  const { saveHandle } = await import("../web/js/sync/file/file-persistence.js");
  const originalIndexedDB = globalThis.indexedDB;
  let closedCount = 0;
  let shouldFail = false;

  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          close() { closedCount += 1; },
          transaction() {
            const tx = {
              error: new Error("tx failed"),
              objectStore() {
                return {
                  put() {
                    queueMicrotask(() => (shouldFail ? tx.onerror?.() : tx.oncomplete?.()));
                  },
                };
              },
            };
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };

  try {
    await saveHandle({ discordId: "u1", handle: { name: "encounters.db" }, fileName: "encounters.db" });
    assert.equal(closedCount, 1);

    shouldFail = true;
    await assert.rejects(
      () => saveHandle({ discordId: "u1", handle: { name: "encounters.db" }, fileName: "encounters.db" }),
      /tx failed/
    );
    assert.equal(closedCount, 2, "IndexedDB handle must close even when transaction errors");
  } finally {
    if (originalIndexedDB === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = originalIndexedDB;
  }
});

// A result that failed on the LoaLogs side leaves its encounter unseen, so a later pass retries it.
async function assertFailedResultsStayRetryable(failedStatus) {
  const weekResetMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const inWeekMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const histMs = Date.UTC(2026, 11, 3, 12, 0, 0);
  const seenMarked = [];
  let dailyRecorded = 0;
  let lookbackCompleted = false;
  let forwardCalls = 0;

  const makeDps = (name) => ({
    name,
    class: "Wildsoul",
    spec: "Ferality",
    damageStats: {
      damageDealt: 500_000_000_000,
      hyperAwakeningDamage: 5_000_000_000,
      debuffedBySupport: 480_000_000_000,
      buffedBySupport: 470_000_000_000,
      buffedByIdentity: 380_000_000_000,
      buffedBy: { "211410": 80_000_000_000, "211420": 300_000_000_000, "214025": 80_000_000_000, "214028": 290_000_000_000 },
    },
    skills: [{ name: "Thunder Charge", totalDamage: 4_000_000_000, special: true }],
  });

  const sampleEncounter = {
    ok: true,
    encounterInfo: {
      isBus: false,
      duplicate: false,
      isWeird: false,
      encounter: {
        difficulty: "Nightmare",
        currentBossName: "Corvus Tul Rak",
        encounterDamageStats: {
          misc: {
            raidClear: true,
            partyInfo: { 0: ["DpsOne", "DpsTwo", "DpsThree", "SupReal"] },
          },
        },
        entityList: [
          makeDps("DpsOne"),
          makeDps("DpsTwo"),
          makeDps("DpsThree"),
          { name: "SupReal", class: "Bard", spec: "Desperate Salvation", damageStats: { damageDealt: 5_000_000_000, hyperAwakeningDamage: 0 } },
        ],
      },
    },
  };

  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async ({ isHistorical }) => {
        forwardCalls += 1;
        return isHistorical
          ? {
              forwarded: true,
              enabled: true,
              skippedGuildMembers: 0,
              passProposedCount: 0,
              nearProposedCount: 0,
              totalProposedCount: 0,
              results: [{ supportName: "SupReal", status: failedStatus, reason: "db_blip" }],
            }
          : {
              forwarded: true,
              enabled: true,
              skippedGuildMembers: 0,
              passProposedCount: 1,
              nearProposedCount: 0,
              totalProposedCount: 1,
              results: [
                { supportName: "SupReal", status: "proposed", tier: "pass" },
                { supportName: "SupPeer", status: failedStatus, reason: "discord_503" },
              ],
            };
      },
    },
    encounterClient: {
      fetchEncounterInfo: async () => sampleEncounter,
    },
    stateStore: {
      filterUnseenEncounterIds: async (ids) => ids,
      markEncounterSeen: async (id, outcome) => { seenMarked.push({ id, outcome }); },
      getPublicDailyBudget: async () => ({ dayKey: "2026-12-16", remaining: 24 }),
      recordPublicDailyProposals: async (count) => { dailyRecorded += count; },
      getMonthlyLookbackBudget: async () => ({ monthKey: "2026-12", remaining: 2 }),
      recordMonthlyLookbackProposals: async () => {},
      hasCompletedLookbackForWeek: async () => false,
      markLookbackCompletedForWeek: async () => { lookbackCompleted = true; },
    },
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => [{
      logs: [{ id: "histAllErr", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: histMs, isBus: false }],
    }],
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => weekResetMs + 24 * 60 * 60 * 1000,
    log: { warn: () => {}, log: () => {} },
  });

  await runner.handleAutoManageCollected({
    discordId: "u-err-retry",
    weekResetStart: weekResetMs,
    collected: [{
      logs: [{ id: "curPartErr", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: inWeekMs, isBus: false }],
    }],
  });

  assert.equal(forwardCalls, 2, "both current-week and lookback encounters must reach forwarder");
  assert.equal(dailyRecorded, 1, "proposed support in partial-error batch must still count against daily budget");
  assert.deepEqual(seenMarked, [], "neither partial-error nor all-error encounter may be marked seen");
  assert.equal(lookbackCompleted, false, "all-error lookback result must not stamp weekly completion");
}

for (const failedStatus of ["error", "delivery_failed"]) {
  test(`public support runner keeps ${failedStatus} encounters unseen and withholds lookback completion when every result failed`, () => assertFailedResultsStayRetryable(failedStatus));
}

test("lookback pass emits concise summary logs without Discord IDs and dedupes monthly_budget_exhausted per VN day", async () => {
  const weekResetMs = Date.UTC(2026, 11, 16, 10, 0, 0);
  const histMs = Date.UTC(2026, 11, 12, 12, 0, 0);
  let nowMs = Date.UTC(2026, 11, 16, 17, 1, 0); // 2026-12-17 00:01 VN
  let monthlyRemaining = 0;
  let historicalLogs = [];
  let unseenResult = [];
  const infoLogs = [];

  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigStatus: async () => ({ enabled: true, whitelistEnabled: true, blacklistEnabled: false }),
      forwardCandidates: async () => ({ forwarded: false, reason: "all_guild_members", skippedGuildMembers: 1 }),
    },
    encounterClient: {
      fetchEncounterInfo: async () => ({ ok: false, kind: "fetch_error", message: "timeout" }),
    },
    stateStore: {
      filterUnseenEncounterIds: async () => unseenResult,
      markEncounterSeen: async () => {},
      getPublicDailyBudget: async () => ({ dayKey: "2026-12-17", remaining: 24 }),
      recordPublicDailyProposals: async () => {},
      getMonthlyLookbackBudget: async () => ({ monthKey: "2026-12", remaining: monthlyRemaining }),
      recordMonthlyLookbackProposals: async () => {},
      hasCompletedLookbackForWeek: async () => false,
      markLookbackCompletedForWeek: async () => {},
    },
    resolveRaidGate: getRaidGateForBoss,
    fetchLookbackLogs: async () => [{ logs: historicalLogs }],
    encounterSpacingMs: 0,
    waitFn: async () => {},
    nowFn: () => nowMs,
    log: {
      log: (...args) => infoLogs.push(args.join(" ")),
      warn: () => {},
    },
  });

  // 1. Monthly budget exhausted logs once per VN day across multiple members.
  await runner.handleAutoManageCollected({ discordId: "111222333444", weekResetStart: weekResetMs, collected: [] });
  await runner.handleAutoManageCollected({ discordId: "555666777888", weekResetStart: weekResetMs, collected: [] });
  assert.equal(infoLogs.length, 1);
  assert.equal(infoLogs[0], "[support-whitelist-public] lookback outcome=monthly_budget_exhausted week=2026-12-16 month=2026-12");

  // 2. Next VN day logs again once.
  nowMs += 24 * 60 * 60 * 1000;
  await runner.handleAutoManageCollected({ discordId: "111222333444", weekResetStart: weekResetMs, collected: [] });
  assert.equal(infoLogs.length, 2);

  // 3. When budget is open and historical encounters exist but are already seen -> logs all_seen.
  monthlyRemaining = 2;
  historicalLogs = [{ id: "histSeen1", boss: "Corvus Tul Rak", difficulty: "Nightmare", timestamp: histMs, isBus: false }];
  unseenResult = [];
  await runner.handleAutoManageCollected({ discordId: "111222333444", weekResetStart: weekResetMs, collected: [] });
  assert.equal(infoLogs[2], "[support-whitelist-public] lookback outcome=all_seen week=2026-12-16 eligible=1 unseen=0 batch=0");

  // 4. When all unseen historical encounters fail transiently -> logs all_transient_errors with fetchErrors count.
  unseenResult = ["histSeen1"];
  await runner.handleAutoManageCollected({ discordId: "111222333444", weekResetStart: weekResetMs, collected: [] });
  assert.match(infoLogs[3], /^\[support-whitelist-public\] lookback outcome=all_transient_errors week=2026-12-16 eligible=1 unseen=1 batch=1 fetched=1 forwarded=0 proposed=0 allGuildMembers=0 skippedGuildMembers=0 noCandidates=0 fetchErrors=1$/);
  assert.equal(infoLogs.some((line) => line.includes("111222333444") || line.includes("555666777888")), false, "never log Discord IDs");
});
