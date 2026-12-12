"use strict";

process.env.LOCAL_SYNC_TOKEN_SECRET = "test-secret-at-least-16-chars-long";

const { PassThrough } = require("node:stream");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");

const User = require("../bot/models/user");
const { createDiscordIdentityCache } = require("../bot/services/discord/user-identity-cache");
const { createApplyEndpoint } = require("../bot/services/local-sync/http/endpoints/apply-endpoint");
const { mintToken } = require("../bot/services/local-sync");
const { recordLocalSyncSuccess } = require("../bot/services/local-sync/core/state");
const { createRaidSetCommand } = require("../bot/handlers/raid/set");
const {
  createDailyRosterAnnouncementService,
} = require("../bot/services/raid/schedulers/daily-roster-announcement");
const {
  UI,
  normalizeName,
  getCharacterName,
  getCharacterClass,
  toModeLabel,
} = require("../bot/utils/raid/common/shared");
const {
  createCharacterId,
  ensureAssignedRaids,
  normalizeAssignedRaid,
  getGateKeys,
  RAID_REQUIREMENT_MAP,
} = require("../bot/utils/raid/common/character");
const {
  getRaidRequirementList,
  getGatesForRaid,
} = require("../bot/domain/raid-catalog");
const {
  STATUS_OPEN_RENDER_LABEL,
  createRaidStatusLiveApplyRefresh,
} = require("../bot/handlers/raid-status/sync/live-apply-refresh");
const {
  createStatusComponentRouteHandlers,
} = require("../bot/handlers/raid-status/components/component-handlers");
const {
  STATUS_COMPONENT_ACTION,
} = require("../bot/handlers/raid-status/components/component-routes");
const {
  APPLY_USER_SELECT_FIELDS,
  applyPreviewJob,
} = require("../bot/services/local-sync/core/apply-preview-job");
const {
  propagatePartyDeltas,
} = require("../bot/services/local-sync/core/party-propagation");
const {
  createRaidTaskWriteTargetResolver,
} = require("../bot/handlers/raid/task/write-target");
const {
  createClearPreviewHandler,
} = require("../bot/handlers/raid/task/clear/preview");
const {
  getAccessibleAccounts,
  canEditAccount,
} = require("../bot/services/access/access-control");
const {
  createMonitorChannelCache,
} = require("../bot/services/raid/channel-monitor/channel-monitor-cache");
const {
  createRaidChannelMessageHandler,
} = require("../bot/services/raid/channel-monitor/channel-monitor-message-handler");
const {
  parseRaidMessage,
} = require("../bot/services/raid/channel-monitor/channel-monitor-parser");
const {
  mapWithConcurrency,
} = require("../bot/utils/async/bounded-concurrency");
const { resetWeekly } = require("../bot/services/raid/schedulers/weekly-reset");

test("discord identity cache skips repeated updateOne when unchanged, refreshes on rename, and does not cache errors", async () => {
  let nowMs = 1_000_000;
  let updateCalls = 0;
  let nextResult = { matchedCount: 1 };
  let shouldThrow = false;

  const cacheIdentity = createDiscordIdentityCache({
    User: {
      async updateOne() {
        updateCalls += 1;
        if (shouldThrow) throw new Error("transient write fail");
        return nextResult;
      },
    },
    buildDiscordIdentityFields: (interaction) => ({
      discordUsername: interaction.user.username,
      discordDisplayName: interaction.user.displayName,
    }),
    nowFn: () => nowMs,
    matchedTtlMs: 10_000,
    unmatchedTtlMs: 2_000,
    maxEntries: 2,
    log: { warn() {} },
  });

  const makeInteraction = (id, username, displayName) => ({
    user: { id, username, displayName },
  });

  await cacheIdentity(makeInteraction("u1", "alice", "Alice"));
  assert.equal(updateCalls, 1);

  // Same identity within matchedTtlMs skips DB write.
  nowMs += 5_000;
  await cacheIdentity(makeInteraction("u1", "alice", "Alice"));
  assert.equal(updateCalls, 1);

  // Display-name change writes immediately.
  await cacheIdentity(makeInteraction("u1", "alice", "Alice New"));
  assert.equal(updateCalls, 2);

  // Unmatched result uses shorter TTL.
  nextResult = { matchedCount: 0 };
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 3);
  nowMs += 1_000;
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 3);
  nowMs += 1_500;
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 4);

  // Error is never cached.
  shouldThrow = true;
  await cacheIdentity(makeInteraction("u3", "carol", "Carol"));
  assert.equal(updateCalls, 5);
  shouldThrow = false;
  await cacheIdentity(makeInteraction("u3", "carol", "Carol"));
  assert.equal(updateCalls, 6);
});

test("apply endpoint requests only the scope field when validating the preview job", async () => {
  const jobId = "11111111-2222-4333-8444-555555555555";
  const token = mintToken("u1", undefined, "en", null, "full");
  const selectedFields = [];
  const handler = createApplyEndpoint({
    User: {
      findOne() {
        return {
          select: () => ({
            lean: async () => ({
              discordId: "u1",
              localSyncEnabled: true,
              autoManageEnabled: false,
              lastLocalSyncToken: token,
              lastLocalSyncTokenExpAt: 9_999_999_999,
            }),
          }),
        };
      },
    },
    PreviewModel: {
      findOne() {
        return {
          select(fields) {
            selectedFields.push(fields);
            return {
              lean: async () => ({ scope: "full" }),
            };
          },
        };
      },
    },
    applyPreviewJob: async () => ({
      ok: true,
      state: "applied",
      result: { applied: [], rejected: [] },
    }),
    log: { error() {} },
  });

  const req = new PassThrough();
  req.method = "POST";
  req.headers = { authorization: `Bearer ${token}` };
  process.nextTick(() => req.end(JSON.stringify({ jobId })));
  const res = {
    status: null,
    body: "",
    writeHead(status) { this.status = status; },
    end(body) { this.body = body || ""; },
  };

  await handler(req, res);
  assert.equal(res.status, 200);
  assert.deepEqual(selectedFields, ["scope"]);
});

test("recordLocalSyncSuccess projects only _id with lean when supported by the Mongoose query", async () => {
  let selected = null;
  let leaned = false;
  const result = await recordLocalSyncSuccess("u1", {
    UserModel: {
      findOneAndUpdate() {
        return {
          select(fields) {
            selected = fields;
            return {
              lean: async () => {
                leaned = true;
                return { _id: "abc" };
              },
            };
          },
        };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(selected, "_id");
  assert.equal(leaned, true);
});

test("/raid-set reuses the committed document for its receipt instead of re-reading User from Mongo", async () => {
  let findOneCalls = 0;
  let stored = {
    discordId: "user-1",
    language: "en",
    accounts: [
      {
        accountName: "MainRoster",
        characters: [
          {
            id: "c1",
            name: "Aria",
            class: "Bard",
            itemLevel: 1740,
            assignedRaids: {},
          },
        ],
      },
    ],
  };

  const UserStub = {
    findOne({ discordId }) {
      findOneCalls += 1;
      const snapshot = discordId === stored.discordId ? structuredClone(stored) : null;
      const doc = snapshot
        ? {
            ...structuredClone(snapshot),
            markModified() {},
            toObject() {
              return structuredClone({
                discordId: this.discordId,
                language: this.language,
                accounts: this.accounts,
              });
            },
            async save() {
              stored = this.toObject();
              return this;
            },
          }
        : null;
      return {
        lean: async () => snapshot,
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    },
  };

  const command = createRaidSetCommand({
    EmbedBuilder,
    MessageFlags,
    UI,
    User: UserStub,
    saveWithRetry: async (op) => op(),
    ensureFreshWeek: () => false,
    normalizeName,
    getCharacterName,
    getCharacterClass,
    createCharacterId,
    loadUserForAutocomplete: async () => structuredClone(stored),
    loadAccountsRegisteredBy: async () => [],
    getAccessibleAccounts: async () => [],
    loadAccessibleAccountsForAutocomplete: async () => [],
    isManagerId: () => false,
    getRaidRequirementList,
    RAID_REQUIREMENT_MAP,
    getGatesForRaid,
    ensureAssignedRaids,
    normalizeAssignedRaid,
    getGateKeys,
    toModeLabel,
  });

  const replies = [];
  await command.handleRaidSetCommand({
    user: { id: "user-1" },
    deferReply: async () => {},
    editReply: async (payload) => { replies.push(payload); },
    options: {
      getString: (name) => ({
        roster: "MainRoster",
        character: "Aria",
        raid: "kazeros_hard",
        status: "complete",
        gate: null,
      }[name] ?? null),
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(findOneCalls, 1, "only the write-loop User.findOne should run; no post-save receipt re-read");
});

test("claimCleanupDigest memoizes daily roster summary within one cleanup tick Date across multiple guilds", async () => {
  let existsCalls = 0;
  let aggregateCalls = 0;
  const service = createDailyRosterAnnouncementService({
    User: {
      exists: async () => {
        existsCalls += 1;
        return null;
      },
      aggregate: async () => {
        aggregateCalls += 1;
        return [{ userCount: 2, rosterCount: 3 }];
      },
    },
    GuildConfig: {
      findOneAndUpdate: async () => ({ lastDailyRosterSyncKey: null }),
    },
    getAnnouncementsConfig: () => ({ dailyRosterSync: { enabled: true, channelId: null } }),
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async () => ({ id: "m1" }),
    t: (key) => key,
  });

  const tickNow = new Date("2026-10-03T02:00:00.000Z");
  const cfg1 = { guildId: "g1", autoCleanupEnabled: true, raidChannelId: "c1", lastDailyRosterSyncKey: null };
  const cfg2 = { guildId: "g2", autoCleanupEnabled: true, raidChannelId: "c2", lastDailyRosterSyncKey: null };

  const d1 = await service.claimCleanupDigest({ cfg: cfg1, lang: "vi", now: tickNow });
  const d2 = await service.claimCleanupDigest({ cfg: cfg2, lang: "vi", now: tickNow });
  assert.ok(d1?.content);
  assert.ok(d2?.content);
  assert.equal(existsCalls, 1);
  assert.equal(aggregateCalls, 1);

  // A new tick Date refreshes the summary.
  const nextTickNow = new Date("2026-10-03T02:05:00.000Z");
  await service.claimCleanupDigest({ cfg: cfg1, lang: "vi", now: nextTickNow });
  assert.equal(existsCalls, 2);
  assert.equal(aggregateCalls, 2);
});

test("User schema omits dead multikey raid-check indexes while keeping active query indexes", () => {
  const indexes = User.schema.indexes();
  const byName = new Map(indexes.map(([keys, opts]) => [opts?.name, { keys, opts }]));
  assert.ok(!byName.has("raid_check_item_level_scan"));
  assert.ok(!byName.has("raid_check_refresh_scan"));
  assert.ok(byName.has("registered_by_scan"));
  assert.ok(byName.has("sync_party_character_lookup"));
  assert.ok(byName.has("daily_roster_outcome_scan"));

  const sideTasksIdx = byName.get("side_tasks_reset_scan");
  assert.deepEqual(sideTasksIdx?.keys, {
    "accounts.characters.sideTasks.reset": 1,
    "accounts.characters.sideTasks.lastResetAt": 1,
  });
  assert.equal(sideTasksIdx?.opts?.sparse, true);

  const sharedTasksIdx = byName.get("shared_tasks_reset_scan");
  assert.deepEqual(sharedTasksIdx?.keys, {
    "accounts.sharedTasks.reset": 1,
    "accounts.sharedTasks.lastResetAt": 1,
  });
  assert.equal(sharedTasksIdx?.opts?.sparse, true);

  const dailyAttemptIdx = byName.get("daily_roster_attempt_order_scan");
  assert.deepEqual(dailyAttemptIdx?.keys, { lastDailyRosterAttemptAt: 1 });
  assert.deepEqual(dailyAttemptIdx?.opts?.partialFilterExpression, {
    "accounts.0": { $exists: true },
  });
});

test("raid-status open-only refresh skips duplicate redraw when state signature is unchanged and redraws on change", async () => {
  let stateVersion = "v1";
  let reloadCalls = 0;
  let redrawCalls = 0;
  let nextStateAfterReload = "v1";

  const refresh = createRaidStatusLiveApplyRefresh({
    viewerDiscordId: "viewer-1",
    getAccounts: () => [{ accountName: "Main" }],
    getCurrentView: () => "raid",
    isSessionEnded: () => false,
    reloadViewerAccounts: async () => {
      reloadCalls += 1;
      stateVersion = nextStateAfterReload;
    },
    rebuildStatusUserMeta: () => {},
    refreshLocalSyncSnapshot: async () => null,
    setLocalSyncSnapshot: () => {},
    redrawMessage: async () => {
      redrawCalls += 1;
    },
    getStateSignature: () => stateVersion,
    subscribe: () => () => {},
    log: { warn() {} },
  });

  await refresh.request(STATUS_OPEN_RENDER_LABEL);
  await refresh.flush();
  assert.equal(reloadCalls, 1);
  assert.equal(redrawCalls, 0, "unchanged open reload must skip duplicate Discord editReply");

  nextStateAfterReload = "v2";
  await refresh.request(STATUS_OPEN_RENDER_LABEL);
  await refresh.flush();
  assert.equal(reloadCalls, 2);
  assert.equal(redrawCalls, 1, "changed state on open reload must still redraw");
});

test("raid-status taskToggle passes saved own User doc to reloadViewerAccounts without a second own read", async () => {
  const savedDoc = {
    discordId: "viewer-1",
    accounts: [{
      accountName: "Main",
      characters: [{
        name: "Aki",
        sideTasks: [{ taskId: "t1", name: "Una", reset: "daily", completed: false, lastResetAt: Date.now() }],
      }],
    }],
    async save() {},
  };
  const reloadedDocs = [];
  const handlers = createStatusComponentRouteHandlers({
    EmbedBuilder,
    UI,
    User: { findOne: async () => savedDoc },
    saveWithRetry: (fn) => fn(),
    session: {
      accounts: [{ accountName: "Main", characters: [{ name: "Aki" }] }],
      currentPage: 0,
    },
    discordId: "viewer-1",
    lang: "en",
    reloadViewerAccounts: async (nextOwnDoc) => {
      reloadedDocs.push(nextOwnDoc);
    },
  });

  const outcome = await handlers[STATUS_COMPONENT_ACTION.taskToggle]({
    values: ["Aki::t1"],
    followUp: async () => {},
  });

  assert.deepEqual(outcome, { redraw: true });
  assert.equal(reloadedDocs.length, 1);
  assert.equal(reloadedDocs[0], savedDoc);
});

test("apply-endpoint with passPreloadedUserDoc skips duplicate loadApplyUser in applyPreviewJob", async () => {
  const jobId = "22222222-3333-4444-8555-666666666666";
  const token = mintToken("u-preload", undefined, "en", null, "full");
  let userFindOneCalls = 0;
  let observedSelect = null;
  const userDoc = {
    discordId: "u-preload",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: token,
    lastLocalSyncTokenExpAt: 9_999_999_999,
    accounts: [{
      accountName: "Main",
      characters: [{ name: "Aki", class: "Bard", itemLevel: 1750, isGoldEarner: true, assignedRaids: {} }],
    }],
  };
  const UserModel = {
    findOne() {
      userFindOneCalls += 1;
      return {
        select(fields) {
          observedSelect = fields;
          return { lean: async () => userDoc };
        },
      };
    },
    async findOneAndUpdate() {
      return { _id: "u-preload" };
    },
  };
  let storedJob = {
    jobId,
    discordId: "u-preload",
    scope: "full",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000),
    deltas: [{
      boss: "Armoche, Sentinel of the Abyss",
      difficulty: "Hard",
      cleared: true,
      charName: "Aki",
      lastClearMs: Date.now(),
    }],
  };
  const PreviewModel = {
    findOne() {
      return {
        select() {
          return { lean: async () => ({ scope: storedJob.scope }) };
        },
        lean: async () => ({ ...storedJob }),
      };
    },
    async findOneAndUpdate(_filter, update) {
      storedJob = { ...storedJob, ...update.$set };
      return { ...storedJob };
    },
  };

  const handler = createApplyEndpoint({
    User: UserModel,
    PreviewModel,
    passPreloadedUserDoc: true,
    applyPreviewJob: (id, discordId, options) => applyPreviewJob(id, discordId, {
      UserModel,
      PreviewModel,
      shrinkSourceToken: false,
      preloadedUserDoc: options?.preloadedUserDoc || null,
      applyRaidSetForDiscordId: async () => ({ matched: true, updated: true, displayName: "Aki" }),
      publishLocalSyncApplied: () => {},
    }),
    log: { error() {} },
  });

  const req = new PassThrough();
  req.method = "POST";
  req.headers = { authorization: `Bearer ${token}` };
  process.nextTick(() => req.end(JSON.stringify({ jobId })));
  const res = {
    status: null,
    body: "",
    writeHead(status) { this.status = status; },
    end(body) { this.body = body || ""; },
  };

  await handler(req, res);

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).state, "applied");
  assert.equal(observedSelect, APPLY_USER_SELECT_FIELDS);
  assert.equal(userFindOneCalls, 1, "applyPreviewJob must reuse preloadedUserDoc instead of re-reading User");
});

test("propagatePartyDeltas overlaps distinct owner writes with bounded concurrency and preserves order", async () => {
  const users = Array.from({ length: 6 }, (_, i) => ({
    discordId: `party-${i}`,
    discordUsername: `user${i}`,
    accounts: [{
      accountName: `Roster-${i}`,
      characters: [{ name: `Char${i}`, class: "Bard", itemLevel: 1750, assignedRaids: {} }],
    }],
  }));
  let inFlight = 0;
  let maxInFlight = 0;

  const result = await propagatePartyDeltas(
    users.map((_, i) => ({
      boss: "Armoche, Sentinel of the Abyss",
      difficulty: "Hard",
      cleared: true,
      charName: `Char${i}`,
      sourceCharName: "Source",
      lastClearMs: 2_000,
    })),
    {
      UserModel: {
        find() {
          return {
            select() { return this; },
            collation() { return this; },
            lean: async () => users,
          };
        },
      },
      currentWeekStartMs: 1_000,
      applyRaidSetForDiscordId: async ({ characterName }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { matched: true, updated: true, displayName: characterName };
      },
    }
  );

  assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected bounded concurrency 2..4, got ${maxInFlight}`);
  assert.deepEqual(
    result.applied.map((entry) => entry.charName),
    users.map((_, i) => `Char${i}`)
  );
});

test("raid-task clear preview reuses ownerDoc resolved by write-target without a second User.findOne", async () => {
  const ownDoc = {
    discordId: "viewer-clear",
    language: "en",
    accounts: [{
      accountName: "Main",
      characters: [{
        name: "Aki",
        class: "Bard",
        sideTasks: [{ taskId: "t1", name: "Una", reset: "daily", completed: false }],
      }],
    }],
  };
  let userFindOneCalls = 0;
  const UserModel = {
    findOne() {
      userFindOneCalls += 1;
      return {
        select() { return this; },
        lean: async () => ownDoc,
      };
    },
  };
  const resolveTaskWriteTarget = createRaidTaskWriteTargetResolver({
    loadUserForAutocomplete: async () => ownDoc,
    getAccessibleAccounts: async () => [],
  });
  const notices = [];
  const handleClear = createClearPreviewHandler({
    ActionRowBuilder: class { addComponents() { return this; } },
    ButtonBuilder: class {
      setCustomId() { return this; }
      setLabel() { return this; }
      setStyle() { return this; }
    },
    ButtonStyle: { Danger: 4, Secondary: 2 },
    User: UserModel,
    resolveTaskWriteTarget,
    editTaskNotice: async (_interaction, notice) => { notices.push(notice); },
    editViewOnlyShareNotice: async () => {},
  });

  await handleClear({
    user: { id: "viewer-clear" },
    deferReply: async () => {},
    options: {
      getString: (name) => (name === "roster" ? "Main" : "Aki"),
    },
  });

  assert.equal(notices.length, 1);
  assert.equal(userFindOneCalls, 1, "only language lookup (if uncached) runs; clear preview reuses ownDoc");
});

test("getAccessibleAccounts and canEditAccount apply field projections", async () => {
  const selects = [];
  const UserModel = {
    findOne() {
      return {
        select(fields) {
          selects.push(["user.findOne", fields]);
          return {
            lean: async () => ({
              discordId: "viewer-proj",
              accounts: [{ accountName: "Main" }],
            }),
          };
        },
      };
    },
    find() {
      return {
        select(fields) {
          selects.push(["user.find", fields]);
          return {
            lean: async () => [{
              discordId: "owner-proj",
              accounts: [{ accountName: "Shared" }],
            }],
          };
        },
      };
    },
  };
  const RosterShareModel = {
    find() {
      return {
        select(fields) {
          selects.push(["share.find", fields]);
          return {
            lean: async () => [{ ownerDiscordId: "owner-proj", accessLevel: "edit" }],
          };
        },
      };
    },
    findOne() {
      return {
        select(fields) {
          selects.push(["share.findOne", fields]);
          return { lean: async () => ({ _id: "share-1" }) };
        },
      };
    },
  };

  const accounts = await getAccessibleAccounts("viewer-proj", {
    models: { User: UserModel, RosterShare: RosterShareModel },
    helpers: { isManagerId: () => true },
    userSelect: "discordId accounts.accountName",
  });
  const editable = await canEditAccount("viewer-proj", "owner-proj", {
    models: { RosterShare: RosterShareModel },
    helpers: { isManagerId: () => true },
  });

  assert.equal(accounts.length, 2);
  assert.equal(editable, true);
  assert.deepEqual(selects, [
    ["user.findOne", "discordId accounts.accountName"],
    ["share.find", "ownerDiscordId accessLevel"],
    ["user.find", "discordId accounts.accountName"],
    ["share.findOne", "_id"],
  ]);
});

test("channel monitor patches committed docs for receipts and uses cached whisperAck", async () => {
  let accessibleCalls = 0;
  let whisperQueryCalls = 0;
  let dmEmbed = null;
  let whisperSent = 0;
  const cache = createMonitorChannelCache({
    GuildConfig: {
      find() {
        return {
          select() { return this; },
          lean: async () => [{
            guildId: "g-cache",
            raidChannelId: "c-cache",
            announcements: { whisperAck: { enabled: true } },
          }],
        };
      },
    },
    getAnnouncementsConfig: (cfg) => ({
      whisperAck: { enabled: cfg?.announcements?.whisperAck?.enabled !== false },
    }),
  });
  const originalLog = console.log;
  console.log = () => {};
  try {
    await cache.loadMonitorChannelCache();
  } finally {
    console.log = originalLog;
  }

  const handler = createRaidChannelMessageHandler({
    GuildConfig: {
      findOne() {
        whisperQueryCalls += 1;
        return {
          select() { return this; },
          lean: async () => ({ announcements: { whisperAck: { enabled: true } } }),
        };
      },
      updateOne: async () => ({ modifiedCount: 1 }),
    },
    RAID_REQUIREMENT_MAP,
    UI,
    applyRaidSetBatchForDiscordId: null,
    applyRaidSetForDiscordId: async ({ onCommittedDoc }) => {
      onCommittedDoc?.({
        discordId: "u-mon",
        accounts: [{
          accountName: "Main",
          characters: [{
            name: "Aki",
            class: "Bard",
            itemLevel: 1750,
            assignedRaids: { kazeros: { modeKey: "hard", G1: { completedDate: 1 }, G2: { completedDate: 1 } } },
          }],
        }],
      });
      return { matched: true, updated: true, displayName: "Aki" };
    },
    buildRaidChannelReceiptEmbed: ({ accounts }) => {
      dmEmbed = accounts;
      return { title: "ok" };
    },
    checkUserMonitorCooldown: () => ({ accepted: true, viaException: false }),
    clearPendingHint: async () => {},
    commitUserMonitorActivity: () => {},
    getAccessibleAccounts: async () => {
      accessibleCalls += 1;
      return [{
        ownerDiscordId: "u-mon",
        accountName: "Main",
        isOwn: true,
        accessLevel: "edit",
        account: {
          accountName: "Main",
          characters: [{ name: "Aki", class: "Bard", itemLevel: 1750, assignedRaids: {} }],
        },
      }];
    },
    getAnnouncementsConfig: (cfg) => ({
      whisperAck: { enabled: cfg?.announcements?.whisperAck?.enabled !== false },
    }),
    getCachedMonitorChannelId: cache.getCachedMonitorChannelId,
    getCachedWhisperAckEnabled: cache.getCachedWhisperAckEnabled,
    setCachedWhisperAckEnabled: cache.setCachedWhisperAckEnabled,
    getGatesForRaid,
    getRaidLabel: () => "Kazeros Hard",
    getUserLanguage: async () => "en",
    hintKey: () => "k",
    parseRaidMessage,
    postEmptyContentWarning: async () => {},
    postPersistentHint: async () => {},
    postSpamWarning: async () => {},
    t: () => "ack",
    UserModel: {},
  });

  await handler.handleRaidChannelMessage({
    id: "m-cache-1",
    guildId: "g-cache",
    channelId: "c-cache",
    content: "kazeros hm Aki",
    guild: { name: "Guild" },
    author: { id: "u-mon", bot: false, send: async () => {} },
    channel: {
      send: async () => {
        whisperSent += 1;
        return { delete: async () => {} };
      },
    },
    delete: async () => {},
  });

  assert.equal(accessibleCalls, 1, "receipt must patch committed doc instead of calling getAccessibleAccounts again");
  assert.equal(whisperQueryCalls, 0, "cached whisperAck must avoid GuildConfig.findOne per message");
  assert.equal(whisperSent, 1);
  assert.equal(dmEmbed?.[0]?.account?.characters?.[0]?.assignedRaids?.kazeros?.G2?.completedDate, 1);
});

test("mapWithConcurrency bounds in-flight workers and resetWeekly resets stale users concurrently", async (t) => {
  let active = 0;
  let peak = 0;
  const mapped = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return n * 10;
  });
  assert.deepEqual(mapped, [10, 20, 30, 40, 50]);
  assert.equal(peak, 2);

  const staleIds = Array.from({ length: 10 }, (_, i) => `wk-${i}`);
  let resetActive = 0;
  let resetPeak = 0;
  t.mock.method(User, "find", () => ({
    select: () => ({
      lean: async () => staleIds.map((discordId) => ({ _id: discordId, discordId })),
    }),
  }));
  t.mock.method(User, "findOne", async ({ discordId }) => {
    resetActive += 1;
    resetPeak = Math.max(resetPeak, resetActive);
    await new Promise((resolve) => setTimeout(resolve, 10));
    resetActive -= 1;
    return {
      discordId,
      weeklyResetKey: "old-week",
      accounts: [],
      async save() {},
    };
  });

  const report = await resetWeekly(new Date("2026-10-08T00:00:00.000Z"));
  assert.equal(report.matchedCount, 10);
  assert.equal(report.modifiedCount, 10);
  assert.ok(resetPeak > 1 && resetPeak <= 8, `expected bounded reset concurrency 2..8, got ${resetPeak}`);
});
