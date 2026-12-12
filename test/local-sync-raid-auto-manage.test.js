process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
} = require("discord.js");

const { createRaidAutoManageCommand } = require("../bot/handlers/raid/auto-manage");
const { UI, normalizeName } = require("../bot/utils/raid/common/shared");
const { ownsAutoManageDailyLease } = require("../bot/services/auto-manage/runtime/support/daily-state");

function makeUserStub(doc) {
  return {
    findOne: () => ({
      lean: () => Promise.resolve(doc),
    }),
  };
}

function makeCommand(User, overrides = {}) {
  return createRaidAutoManageCommand({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User,
    normalizeName,
    saveWithRetry: async (op) => op(),
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    ...overrides,
  });
}

test("raid-auto-manage action:sync rejects while local-sync is active", async () => {
  const replies = [];
  const { handleRaidAutoManageCommand } = makeCommand(
    makeUserStub({ language: "vi", localSyncEnabled: true, autoManageEnabled: false })
  );
  await handleRaidAutoManageCommand({
    user: { id: "u-local" },
    options: {
      getString: (name) => (name === "action" ? "sync" : null),
    },
    reply: async (payload) => {
      replies.push(payload);
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, 64);
  assert.match(replies[0].embeds[0].data.title, /local-sync/i);
  // The way out of the block (a Local Reader link) is the card's next step.
  assert.match(replies[0].embeds[0].data.footer.text, /Local Reader/);
});

test("raid-auto-manage autocomplete hides bible sync while local-sync is active", async () => {
  const responses = [];
  const { handleRaidAutoManageAutocomplete } = makeCommand(
    makeUserStub({ language: "vi", localSyncEnabled: true, autoManageEnabled: false })
  );

  await handleRaidAutoManageAutocomplete({
    user: { id: "u-local" },
    options: {
      getFocused: () => ({ name: "action", value: "" }),
    },
    respond: async (choices) => {
      responses.push(choices);
    },
  });

  assert.equal(responses.length, 1);
  // `reset` always shows (its destructive nature is gated by the
  // in-handler confirmation prompt, not by hiding from autocomplete);
  // local-on is hidden because local is already on; bible-on path is
  // hidden because mutex would reject it; sync is also hidden via the
  // legacy autocomplete filter when bible is off; local-off / status
  // / reset are the survivors.
  assert.deepEqual(
    responses[0].map((choice) => choice.value),
    ["status", "local-off", "reset"]
  );
});

test("raid-auto-manage action:off dispatches through the basic action handler", async () => {
  const updates = [];
  const replies = [];
  const doc = { language: "vi", autoManageEnabled: true, localSyncEnabled: false };
  const User = {
    findOne() {
      return {
        lean: async () => doc,
        select() {
          return { lean: async () => doc };
        },
      };
    },
    async findOneAndUpdate(filter, update, options) {
      updates.push({ filter, update, options });
      return { ...doc, ...update.$set };
    },
  };
  const { handleRaidAutoManageCommand } = makeCommand(User);

  await handleRaidAutoManageCommand({
    user: { id: "u-off" },
    options: {
      getString: (name) => (name === "action" ? "off" : null),
    },
    reply: async (payload) => {
      replies.push(payload);
    },
  });

  assert.deepEqual(updates[0].filter, { discordId: "u-off", autoManageEnabled: true });
  assert.deepEqual(updates[0].update, {
    $inc: { __v: 1 },
    $set: {
      autoManageEnabled: false,
      lastLocalSyncToken: null,
      lastLocalSyncTokenExpAt: null,
    },
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0].embeds[0].data.title, /Auto-manage disabled|Tắt/i);
});

test("raid-auto-manage action:status dispatches through the basic action handler", async () => {
  const replies = [];
  const doc = {
    language: "vi",
    autoManageEnabled: true,
    localSyncEnabled: false,
    lastAutoManageSyncAt: 1_700_000_000_000,
    lastAutoManageAttemptAt: 1_700_000_000_000,
    lastLocalSyncAt: null,
    localSyncLinkedAt: null,
  };
  const User = {
    findOne() {
      return {
        lean: async () => doc,
        select() {
          return { lean: async () => doc };
        },
      };
    },
  };
  const { handleRaidAutoManageCommand } = makeCommand(User);

  await handleRaidAutoManageCommand({
    user: { id: "u-status" },
    options: {
      getString: (name) => (name === "action" ? "status" : null),
    },
    reply: async (payload) => {
      replies.push(payload);
    },
  });

  assert.equal(replies.length, 1);
  const fields = replies[0].embeds[0].data.fields;
  assert.ok(fields.some((field) => /Auto-sync|Bible/i.test(field.name)));
  assert.ok(fields.some((field) => /Local/i.test(field.name)));
});

test("raid-auto-manage action:reset serializes with bible sync slot and wipes sync state", async () => {
  let saved = 0;
  const doc = {
    language: "vi",
    autoManageEnabled: true,
    localSyncEnabled: true,
    localSyncLinkedAt: 111,
    lastAutoManageSyncAt: 222,
    lastAutoManageAttemptAt: 333,
    lastLocalSyncAt: 444,
    lastLocalSyncToken: "old-token",
    lastLocalSyncTokenExpAt: 999,
    lastAutoManageDailyAttemptDayKey: "2026-09-12",
    autoManageDailyAttemptCount: 3,
    autoManageDailyNextAttemptAt: 888,
    autoManageDailyLeaseDayKey: "2026-09-12",
    autoManageDailyLeaseUntil: 999,
    lastAutoManageDailyFinishedDayKey: "2026-09-12",
    lastAutoManageDailyFinishedAt: 777,
    lastAutoManageDailyOutcome: "in-flight",
    accounts: [
      {
        accountName: "Roster",
        lastRefreshedAt: 666,
        lastRefreshAttemptAt: 777,
        sharedTasks: [{ taskId: "s1" }],
        characters: [
          {
            id: "c1",
            name: "Aki",
            class: "Artist",
            itemLevel: 1750,
            assignedRaids: { kazeros: { G1: { difficulty: "Hard", completedDate: 123 } } },
            publicLogDisabled: true,
            bibleSerial: "serial",
            bibleCid: 1,
            bibleRid: 2,
            sideTasks: [{ taskId: "t1" }],
          },
        ],
      },
    ],
    async save() {
      saved += 1;
      return this;
    },
  };
  const User = {
    findOne() {
      return {
        lean: async () => ({ language: "vi" }),
        then(resolve, reject) {
          return Promise.resolve(doc).then(resolve, reject);
        },
      };
    },
  };
  const guardCalls = [];
  const releases = [];
  const edits = [];
  const { handleRaidAutoManageCommand } = makeCommand(User, {
    acquireAutoManageSyncSlot: async (discordId, opts) => {
      guardCalls.push({ discordId, opts });
      return { acquired: true, release: () => releases.push(discordId) };
    },
  });

  await handleRaidAutoManageCommand({
    user: { id: "u-reset" },
    options: {
      getString: (name) => (name === "action" ? "reset" : null),
    },
    reply: async () => {},
    fetchReply: async () => ({
      awaitMessageComponent: async () => ({
        user: { id: "u-reset" },
        customId: "auto-manage:reset-confirm",
        deferUpdate: async () => {},
      }),
    }),
    editReply: async (payload) => {
      edits.push(payload);
    },
  });

  assert.equal(saved, 1);
  assert.deepEqual(guardCalls, [{ discordId: "u-reset", opts: { ignoreCooldown: true } }]);
  assert.deepEqual(releases, ["u-reset"]);
  assert.equal(doc.autoManageEnabled, false);
  assert.equal(doc.localSyncEnabled, false);
  assert.equal(doc.lastLocalSyncToken, null);
  assert.equal(ownsAutoManageDailyLease(doc, "2026-09-12", 3), false, "reset must invalidate an old background worker's lease");
  assert.equal(doc.lastAutoManageDailyFinishedAt, null);
  assert.equal(doc.autoManageDailyNextAttemptAt, null);
  assert.equal(doc.autoManageDailyAttemptCount, 0);
  assert.deepEqual(doc.accounts[0].characters[0].assignedRaids, { armoche: {}, kazeros: {}, serca: {}, horizon: {}, belgardin: {} });
  assert.equal(doc.accounts[0].characters[0].publicLogDisabled, false);
  assert.equal(doc.accounts[0].characters[0].bibleSerial, null);
  assert.equal(doc.accounts[0].characters[0].sideTasks.length, 1);
  assert.match(edits.at(-1).embeds[0].data.title, /^✅ {2}.*reset/i);
});

test("raid-auto-manage action:reset refuses while a bible sync is in flight", async () => {
  let saved = 0;
  const doc = {
    language: "vi",
    accounts: [],
    async save() {
      saved += 1;
    },
  };
  const User = {
    findOne() {
      return {
        lean: async () => ({ language: "vi" }),
        then(resolve, reject) {
          return Promise.resolve(doc).then(resolve, reject);
        },
      };
    },
  };
  const edits = [];
  const { handleRaidAutoManageCommand } = makeCommand(User, {
    acquireAutoManageSyncSlot: async () => ({ acquired: false, reason: "in-flight", release: () => {} }),
  });

  await handleRaidAutoManageCommand({
    user: { id: "u-reset-busy" },
    options: {
      getString: (name) => (name === "action" ? "reset" : null),
    },
    reply: async () => {},
    fetchReply: async () => ({
      awaitMessageComponent: async () => ({
        user: { id: "u-reset-busy" },
        customId: "auto-manage:reset-confirm",
        deferUpdate: async () => {},
      }),
    }),
    editReply: async (payload) => {
      edits.push(payload);
    },
  });

  assert.equal(saved, 0);
  assert.match(edits.at(-1).embeds[0].data.title, /^🚦 {2}Reset/);
});

test("raid-auto-manage action:sync invokes onAutoManageCollected after saving logs", async () => {
  const events = [];
  const collected = [{ logs: [{ id: "enc-manual-sync-1" }] }];
  const doc = {
    discordId: "u-sync",
    language: "vi",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{ accountName: "Main", characters: [{ name: "MainChar" }] }],
    async save() {
      events.push({ type: "save" });
    },
  };
  const User = {
    findOne() {
      return {
        lean: async () => ({
          language: "vi",
          autoManageEnabled: true,
          localSyncEnabled: false,
        }),
        select() {
          return { lean: async () => ({ language: "vi" }) };
        },
        then(resolve, reject) {
          return Promise.resolve(doc).then(resolve, reject);
        },
      };
    },
  };
  const edits = [];
  const { handleRaidAutoManageCommand } = makeCommand(User, {
    ensureFreshWeek: () => false,
    weekResetStartMs: () => 555,
    gatherAutoManageLogsForUserDoc: async () => collected,
    applyAutoManageCollected: () => ({ perChar: [] }),
    buildAutoManageSyncReportEmbed: () => new EmbedBuilder().setTitle("Synced"),
    onAutoManageCollected: (payload) => {
      events.push({ type: "hook", payload });
    },
  });

  await handleRaidAutoManageCommand({
    user: { id: "u-sync" },
    options: {
      getString: (name) => (name === "action" ? "sync" : null),
    },
    deferReply: async () => {},
    editReply: async (payload) => {
      edits.push(payload);
    },
  });
  await Promise.resolve();

  assert.equal(edits.length, 1);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "save");
  assert.deepEqual(events[1], {
    type: "hook",
    payload: { discordId: "u-sync", weekResetStart: 555, collected },
  });
});

test("raid-auto-manage autocomplete caches state reads within 1s and reuses userDoc for language", async () => {
  const { clearUserLanguageCache } = require("../bot/services/i18n");
  clearUserLanguageCache();
  let findCalls = 0;
  const User = {
    findOne: () => ({
      lean: async () => {
        findCalls += 1;
        return { language: "en", autoManageEnabled: false, localSyncEnabled: false };
      },
    }),
  };
  const { handleRaidAutoManageAutocomplete } = makeCommand(User);
  const responses = [];
  const interaction = {
    user: { id: "u-auto-cache" },
    options: { getFocused: () => ({ name: "action", value: "" }) },
    respond: async (choices) => { responses.push(choices); },
  };
  await handleRaidAutoManageAutocomplete(interaction);
  await handleRaidAutoManageAutocomplete(interaction);
  assert.equal(findCalls, 1);
  assert.equal(responses.length, 2);
});
