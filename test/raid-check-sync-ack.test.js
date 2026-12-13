"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSyncUi,
} = require("../bot/handlers/raid-check/sync-ui");
const { createAutoManageReportEmbeds } = require("../bot/services/auto-manage/reports/embeds");
const {
  clearUserLanguageCache,
  t: translate,
} = require("../bot/services/i18n");
const { EmbedBuilder } = require("discord.js");
const { UI } = require("../bot/utils/raid/common/shared");
const { docMatchesQuery } = require("./helpers/mongo-match");

class FakeEmbedBuilder {
  constructor() { this.fields = []; }
  setColor(value) { this.color = value; return this; }
  setTitle(value) { this.title = value; return this; }
  setDescription(value) { this.description = value; return this; }
  addFields(...fields) { this.fields.push(...fields.flat()); return this; }
  setFooter(value) { this.footer = value; return this; }
  setTimestamp() { return this; }
}

test("raid-check sync acknowledges before language and snapshot DB work", async () => {
  clearUserLanguageCache();
  const events = [];
  const User = {
    findOne() {
      return {
        lean: async () => {
          events.push("language");
          return { language: "vi" };
        },
      };
    },
    find() {
      return {
        select() { return this; },
        lean: async () => {
          events.push("snapshot");
          return [];
        },
      };
    },
  };
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder,
    MessageFlags: { Ephemeral: 64 },
    UI: { colors: { neutral: 0 }, icons: { info: "i" } },
    User,
  });
  const interaction = {
    user: { id: "sync-manager" },
    deferReply: async () => {
      events.push("defer");
    },
    editReply: async () => {
      events.push("edit");
    },
  };

  await ui.handleRaidCheckSyncClick(interaction);

  assert.equal(events[0], "defer");
  assert.ok(events.includes("language"));
  assert.ok(events.includes("snapshot"));
});

test("raid-check sync commits through the shared retry-safe service", async () => {
  clearUserLanguageCache();
  const commitCalls = [];
  const targetDoc = {
    discordId: "target",
    autoManageEnabled: true,
    accounts: [{ accountName: "Roster", characters: [{ name: "Aki" }] }],
  };
  const User = {
    find() {
      return { select() { return this; }, lean: async () => [targetDoc] };
    },
    findOne({ discordId }) {
      if (discordId === "manager") {
        return {
          select() {
            return { lean: async () => ({ language: "vi" }) };
          },
        };
      }
      return Promise.resolve(targetDoc);
    },
  };
  let releaseCount = 0;
  let editPayload = null;
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder,
    MessageFlags: { Ephemeral: 64 },
    UI: {
      colors: { success: 1, neutral: 0 },
      icons: { done: "ok", info: "i" },
    },
    User,
    ensureFreshWeek: () => false,
    weekResetStartMs: () => 1234,
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    gatherAutoManageLogsForUserDoc: async (_doc, _reset, options) => {
      assert.deepEqual([...options.includeEntryKeys], ["Roster:Aki"]);
      return { logs: true };
    },
    commitAutoManageCollected: async (...args) => {
      commitCalls.push(args);
      return {
        status: "synced-no-delta",
        report: { perChar: [{ error: null, applied: [] }] },
        snapshot: {},
      };
    },
    stampAutoManageAttempt: async () => {
      throw new Error("fallback stamp must not run");
    },
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => { releaseCount += 1; } }),
    raidCheckSyncLimiter: { run: (operation) => operation() },
    discordUserLimiter: { run: (operation) => operation() },
  });

  await ui.handleRaidCheckSyncClick({
    user: { id: "manager" },
    client: { users: {} },
    deferReply: async () => {},
    editReply: async (payload) => {
      editPayload = payload;
    },
  });

  assert.equal(commitCalls.length, 1);
  assert.deepEqual(commitCalls[0], [
    "target",
    1234,
    { logs: true },
    { requireRoster: true },
  ]);
  assert.equal(releaseCount, 1);
  assert.match(editPayload.embeds[0].description, /1/);
});

test("sync all scans every opted-in roster once and keeps local-sync users out", async () => {
  clearUserLanguageCache();
  const events = [];
  const docs = [
    { discordId: "all-target", autoManageEnabled: true, accounts: [
      { accountName: "Roster A", characters: [{ name: "Aki" }, { charName: "Mika" }] },
      { accountName: "Roster B", characters: [{ name: "Sora" }] },
    ] },
    { discordId: "local-target", autoManageEnabled: true, localSyncEnabled: true, accounts: [
      { accountName: "Local", characters: [{ name: "Localchar" }] },
    ] },
    { discordId: "opted-out", autoManageEnabled: false, accounts: [
      { accountName: "Off", characters: [{ name: "Offchar" }] },
    ] },
    { discordId: "no-roster", autoManageEnabled: true, accounts: [] },
  ];
  let selected = [];
  const User = {
    // Answers as Mongo would, so the query alone keeps the other users out.
    find(query) {
      events.push("query");
      selected = docs.filter((doc) => docMatchesQuery(doc, query));
      return { select() { return this; }, lean: async () => selected };
    },
    findOne({ discordId }) {
      if (discordId === "all-manager") return { lean: async () => ({ language: "en" }) };
      return Promise.resolve(docs.find(doc => doc.discordId === discordId));
    },
  };
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder, MessageFlags: { Ephemeral: 64 },
    UI: { colors: { success: 1 }, icons: { done: "ok" } }, User,
    ensureFreshWeek: () => events.push("week"),
    weekResetStartMs: () => 1234,
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    gatherAutoManageLogsForUserDoc: async (_doc, _reset, options) => {
      events.push("gather");
      assert.deepEqual([...options.includeEntryKeys], ["Roster A:Aki", "Roster A:Mika", "Roster B:Sora"]);
      return { logs: true };
    },
    commitAutoManageCollected: async discordId => {
      assert.equal(discordId, "all-target");
      events.push("commit");
      return { status: "synced-no-delta", report: { perChar: [] } };
    },
    acquireAutoManageSyncSlot: async discordId => {
      assert.equal(discordId, "all-target");
      events.push("acquire");
      return { acquired: true, release: () => events.push("release") };
    },
    raidCheckSyncLimiter: { run: fn => fn() }, discordUserLimiter: { run: fn => fn() },
  });
  let reply;
  await ui.handleRaidCheckSyncClick({
    user: { id: "all-manager" }, client: { users: {} },
    deferReply: async () => events.push("defer"),
    editReply: async payload => { reply = payload; },
  });
  assert.deepEqual(events, ["defer", "query", "acquire", "week", "gather", "commit", "release"]);
  assert.deepEqual(selected.map((doc) => doc.discordId), ["all-target"]);
  assert.match(reply.embeds[0].description, /all raids/i);
  // A clean run carries only the three always-on counters: nothing was
  // skipped, nothing failed, no gate moved, so no optional field fires.
  assert.equal(reply.embeds[0].fields.length, 3);
});

test("sync all DMs a member with new gates the report card of the roster as saved", async () => {
  clearUserLanguageCache();
  const doc = { discordId: "member", autoManageEnabled: true, accounts: [
    { accountName: "Alpha", characters: [{ name: "Duskfox" }] },
  ] };
  const report = {
    appliedTotal: 2,
    perChar: [{ accountName: "Alpha", charName: "Duskfox", applied: [{ gate: "G1" }, { gate: "G2" }], error: null }],
  };
  const savedDoc = { ...doc, lastAutoManageSyncAt: 1 };
  const User = {
    find() {
      return { select() { return this; }, lean: async () => [doc] };
    },
    // Like a real query, a lean read of the member returns the whole stored
    // doc, language included; any other caller is an English reader.
    findOne({ discordId }) {
      const stored = discordId === "member" ? { ...doc, language: "vi" } : { language: "en" };
      return { select() { return this; }, lean: async () => stored };
    },
  };
  const built = [];
  const card = { card: "sync report" };
  const sent = [];
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder, MessageFlags: { Ephemeral: 64 },
    UI: { colors: { success: 1 }, icons: { done: "ok" } }, User,
    ensureFreshWeek: () => {},
    weekResetStartMs: () => 1234,
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    gatherAutoManageLogsForUserDoc: async () => ({ logs: true }),
    commitAutoManageCollected: async () => ({ status: "synced-with-delta", report, snapshot: savedDoc }),
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
    raidCheckSyncLimiter: { run: fn => fn() }, discordUserLimiter: { run: fn => fn() },
    buildAutoManageSyncReportEmbed: (...args) => { built.push(args); return card; },
  });
  await ui.handleRaidCheckSyncClick({
    user: { id: "manager" },
    client: { users: { fetch: async () => ({ createDM: async () => ({ send: async payload => sent.push(payload) }) }) } },
    deferReply: async () => {},
    editReply: async () => {},
  });

  assert.equal(built.length, 1);
  const [builtReport, lang, options] = built[0];
  assert.equal(builtReport, report);
  assert.equal(lang, "vi");
  assert.equal(options.userDoc, savedDoc);
  assert.equal(options.intro, translate("raid-check.syncDm.intro", "vi", { n: 2 }));
  assert.deepEqual(sent, [{ embeds: [card] }]);
});

test("sync all isolates per-user failures, rechecks consent, and releases only acquired slots", async () => {
  clearUserLanguageCache();
  const ids = ["lock-error", "busy", "gather-error", "changed-to-local", "ok-user"];
  const released = [];
  const gathered = [];
  const committed = [];
  const docs = ids.map(discordId => ({
    discordId, autoManageEnabled: true,
    accounts: [{ accountName: "Roster", characters: [{ name: "Aki" }] }],
  }));
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder, MessageFlags: { Ephemeral: 64 },
    UI: { colors: { success: 1 }, icons: { done: "ok" } },
    User: {
      find: () => ({ select() { return this; }, lean: async () => docs }),
      findOne: ({ discordId }) => discordId === "failure-manager"
        ? { lean: async () => ({ language: "en" }) }
        : Promise.resolve({ ...docs.find(doc => doc.discordId === discordId), localSyncEnabled: discordId === "changed-to-local" }),
    },
    ensureFreshWeek: () => {}, weekResetStartMs: () => 1234,
    autoManageEntryKey: (account, char) => `${account}:${char}`,
    acquireAutoManageSyncSlot: async discordId => {
      if (discordId === "lock-error") throw new Error("Lock unavailable");
      // A refused acquire hands back a release that does nothing, as slot.js does.
      const acquired = discordId !== "busy";
      return { acquired, release: acquired ? () => released.push(discordId) : () => {} };
    },
    gatherAutoManageLogsForUserDoc: async doc => {
      gathered.push(doc.discordId);
      if (doc.discordId === "gather-error") throw new Error("Gather failed");
      return [];
    },
    commitAutoManageCollected: async discordId => {
      committed.push(discordId);
      return { status: "synced-no-delta", report: { perChar: [] } };
    },
    raidCheckSyncLimiter: { run: fn => fn() }, discordUserLimiter: { run: fn => fn() },
  });
  await ui.handleRaidCheckSyncClick({
    user: { id: "failure-manager" }, client: { users: {} },
    deferReply: async () => {}, editReply: async () => {},
  });
  assert.deepEqual(gathered.sort(), ["gather-error", "ok-user"]);
  assert.deepEqual(committed, ["ok-user"]);
  assert.deepEqual(released.sort(), ["changed-to-local", "gather-error", "ok-user"]);
});

test("sync report adds a counter field only when that outcome happened", async () => {
  clearUserLanguageCache();
  const ids = ["synced-a", "synced-b", "busy", "gather-error", "all-chars-failed", "private-only"];
  const failedCharErrors = {
    "all-chars-failed": "LostArk Bible HTTP 429",
    "private-only": "Bible logs API returned HTTP 403 - Logs not enabled",
  };
  const docs = ids.map(discordId => ({
    discordId, autoManageEnabled: true,
    accounts: [{ accountName: "Roster", characters: [{ name: "Aki" }] }],
  }));
  const ui = createSyncUi({
    EmbedBuilder: FakeEmbedBuilder, MessageFlags: { Ephemeral: 64 },
    UI: { colors: { success: 1 }, icons: { done: "🟢", warn: "⚠️", pending: "⚪" } },
    User: {
      find: () => ({ select() { return this; }, lean: async () => docs }),
      findOne: ({ discordId }) => discordId === "counter-manager"
        ? { lean: async () => ({ language: "en" }) }
        : Promise.resolve(docs.find(doc => doc.discordId === discordId)),
    },
    ensureFreshWeek: () => {}, weekResetStartMs: () => 1234,
    autoManageEntryKey: (account, char) => `${account}:${char}`,
    acquireAutoManageSyncSlot: async discordId => ({ acquired: discordId !== "busy", release: () => {} }),
    gatherAutoManageLogsForUserDoc: async doc => {
      if (doc.discordId === "gather-error") throw new Error("Gather failed");
      return [];
    },
    commitAutoManageCollected: async (discordId) => failedCharErrors[discordId]
      ? {
          status: "all-chars-failed",
          report: { perChar: [{ error: failedCharErrors[discordId], applied: [] }] },
        }
      : {
          status: discordId === "synced-a" ? "synced-with-delta" : "synced-no-delta",
          report: { perChar: [] },
        },
    isPublicLogDisabledError: error => /logs\s*not\s*enabled/i.test(String(error)),
    raidCheckSyncLimiter: { run: fn => fn() }, discordUserLimiter: { run: fn => fn() },
  });
  let reply;
  await ui.handleRaidCheckSyncClick({
    user: { id: "counter-manager" }, client: { users: {} },
    deferReply: async () => {}, editReply: async payload => { reply = payload; },
  });

  const embed = reply.embeds[0];
  const counters = embed.fields
    .filter(field => field.name !== "​")
    .map(field => `${field.name}=${field.value}`);
  // Private logs are the user's setting, so that user is skipped, not failed.
  assert.deepEqual(counters, [
    "🔍 Checked=6",
    "🟢 New data=2",
    "⚠️ Failed=2",
    "⏳ Skipped=2",
  ]);
  // Two spacers pad the second row so the lone 4th counter is not
  // stretched across its own row.
  assert.equal(embed.fields.length, 6);
  // A partial run drops the success title and its green icon.
  assert.match(embed.title, /^⚠️ /);
  assert.match(embed.description, /failed to sync/);
  assert.match(embed.description, /2\*\* users were skipped/);
});

test("sync DM is the sync report card, opened for a sync the Raid Manager ran", () => {
  const { buildAutoManageSyncReportEmbed } = createAutoManageReportEmbeds({
    EmbedBuilder,
    UI,
    getAutoManageCooldownMs: () => 10 * 60 * 1000,
  });
  const ui = createSyncUi({ EmbedBuilder, UI, buildAutoManageSyncReportEmbed });
  const userDoc = {
    discordId: "member",
    lastAutoManageSyncAt: Date.now(),
    lastAutoManageAttemptAt: Date.now(),
    accounts: [{
      accountName: "Alpha",
      characters: [{
        name: "Duskfox",
        class: "Sorceress",
        itemLevel: 1750,
        assignedRaids: {
          kazeros: {
            modeKey: "hard",
            G1: { difficulty: "Hard", completedDate: 200 },
            G2: { difficulty: "Hard", completedDate: 0 },
          },
        },
      }],
    }],
  };
  const json = ui.buildRaidCheckSyncDMEmbed({
    appliedTotal: 1,
    perChar: [{
      accountName: "Alpha",
      charName: "Duskfox",
      applied: [{ raidKey: "kazeros", modeKey: "hard", gate: "G1" }],
      error: null,
    }],
  }, userDoc, "vi").toJSON();

  assert.equal(json.title, `${UI.icons.done} ${translate("raid-check.syncDm.title", "vi")}`);
  // The opening line alone: the member's own sync timer says nothing about
  // a sync someone else ran.
  assert.equal(json.description, translate("raid-check.syncDm.intro", "vi", { n: 1 }));
  const cards = json.fields.filter((field) => field.name !== "​");
  assert.equal(cards.length, 1);
  assert.match(cards[0].name, /Duskfox · 1750/);
  assert.match(cards[0].value, /Kazeros.* · 1\/2/);
});
