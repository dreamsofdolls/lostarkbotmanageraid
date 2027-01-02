"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RAID_COMMAND_NAMES,
  createRaidInteractionRouter,
} = require("../bot/app/interaction-router-registry");
const commandModule = require("../bot/commands");
const { RAID_BOARD_MENU_ID } = require("../bot/services/raid/channel-monitor/channel-monitor-embeds");
const {
  commands,
  __test: commandsTest,
} = commandModule;

test("/raid-bg is retired: not registered, routed or dispatched", () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name);

  assert.ok(!registeredCommandNames.includes("raid-bg"));
  assert.ok(!RAID_COMMAND_NAMES.includes("raid-bg"));
  assert.ok(!commandsTest.getRaidCommandDispatchNames().includes("raid-bg"));
});

test("/raid-schedule-preview is retired: not registered, routed or dispatched", () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name);

  assert.ok(!registeredCommandNames.includes("raid-schedule-preview"));
  assert.ok(!RAID_COMMAND_NAMES.includes("raid-schedule-preview"));
  assert.ok(!commandsTest.getRaidCommandDispatchNames().includes("raid-schedule-preview"));
});

test("raid-sync is no longer registered as a standalone slash command", () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name);

  assert.ok(!registeredCommandNames.includes("raid-sync"));
  assert.ok(!RAID_COMMAND_NAMES.includes("raid-sync"));
  assert.ok(!commandsTest.getRaidCommandDispatchNames().includes("raid-sync"));
});

test("/raid-gold-earner is retired: not registered, routed or dispatched", async () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name);

  assert.ok(!registeredCommandNames.includes("raid-gold-earner"));
  assert.ok(!RAID_COMMAND_NAMES.includes("raid-gold-earner"));
  assert.ok(!commandsTest.getRaidCommandDispatchNames().includes("raid-gold-earner"));

  // Old cards with gold-earner: controls stay silent after retirement.
  const reached = [];
  const handlers = new Proxy({}, { get: (_, name) => async () => reached.push(name) });
  const router = createRaidInteractionRouter({ MessageFlags: { Ephemeral: 64 }, handlers });
  const is = (kind) => () => kind;
  for (const customId of ["gold-earner:pick:s", "gold-earner:confirm:s"]) {
    await router.handle({
      id: customId,
      customId,
      isChatInputCommand: is(false),
      isAutocomplete: is(false),
      isStringSelectMenu: is(customId.includes(":pick:")),
      isButton: is(customId.includes(":confirm:")),
      isModalSubmit: is(false),
    });
  }
  assert.deepEqual(reached, []);
});

test("interaction router allowlist includes every registered slash command", () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name);
  const missingFromRouter = registeredCommandNames.filter(
    (name) => !RAID_COMMAND_NAMES.includes(name)
  );

  assert.deepEqual(missingFromRouter, []);
});

test("registered slash commands, router allowlist, and dispatcher stay aligned", () => {
  const registeredCommandNames = commands.map((command) => command.toJSON().name).sort();
  const routedCommandNames = [...RAID_COMMAND_NAMES].sort();
  const dispatchedCommandNames = commandsTest.getRaidCommandDispatchNames().sort();

  assert.deepEqual(routedCommandNames, registeredCommandNames);
  assert.deepEqual(dispatchedCommandNames, registeredCommandNames);
});

test("Local Sync confirmation buttons route globally outside raid-status collectors", async () => {
  let localSyncCalls = 0;
  const noop = async () => {};
  const handlers = {
    handleRaidManagementCommand: noop,
    handleRaidHelpSelect: noop,
    handleRaidBoardSelect: noop,
    handleRaidLanguageSelect: noop,
    handleRaidSetAutocomplete: noop,
    handleEditRosterAutocomplete: noop,
    handleRemoveRosterAutocomplete: noop,
    handleRaidChannelAutocomplete: noop,
    handleRaidAutoManageAutocomplete: noop,
    handleRaidTaskAutocomplete: noop,
    handleLocalSyncButton: async () => { localSyncCalls += 1; },
  };
  const router = createRaidInteractionRouter({
    MessageFlags: { Ephemeral: 64 },
    handlers,
  });

  await router.handle({
    id: "local-sync-button-interaction",
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isStringSelectMenu: () => false,
    isButton: () => true,
    customId: "local-sync:apply:preview-job-id",
  });

  assert.equal(localSyncCalls, 1);
});

test("Local Sync roster selects route through the exported console handler", async () => {
  let rosterSelectCalls = 0;
  const noop = async () => {};
  const router = createRaidInteractionRouter({
    MessageFlags: { Ephemeral: 64 },
    handlers: {
      handleRaidManagementCommand: noop,
      handleRaidHelpSelect: noop,
      handleRaidLanguageSelect: noop,
      handleRaidSetAutocomplete: noop,
      handleEditRosterAutocomplete: noop,
      handleRemoveRosterAutocomplete: noop,
      handleRaidChannelAutocomplete: noop,
      handleRaidAutoManageAutocomplete: noop,
      handleRaidTaskAutocomplete: noop,
      handleLocalSyncRosterSelect: async () => { rosterSelectCalls += 1; },
    },
  });

  await router.handle({
    id: "local-sync-roster-interaction",
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isStringSelectMenu: () => true,
    isButton: () => false,
    customId: "local-sync:roster:preview-job-id",
  });

  assert.equal(rosterSelectCalls, 1);
  assert.equal(typeof commandModule.handleLocalSyncRosterSelect, "function");
});

test("a pick on the raid channel board routes to the exported board handler", async () => {
  let picks = 0;
  const router = createRaidInteractionRouter({
    MessageFlags: { Ephemeral: 64 },
    handlers: { handleRaidBoardSelect: async () => { picks += 1; } },
  });

  await router.handle({
    id: "raid-board-interaction",
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isStringSelectMenu: () => true,
    isButton: () => false,
    customId: RAID_BOARD_MENU_ID,
  });

  assert.equal(picks, 1);
  assert.equal(typeof commandModule.handleRaidBoardSelect, "function");
});

test("roster picker selects route to the roster component handlers", async () => {
  const calls = { add: 0, edit: 0 };
  const noop = async () => {};
  const router = createRaidInteractionRouter({
    MessageFlags: { Ephemeral: 64 },
    handlers: {
      handleRaidManagementCommand: noop,
      handleRaidHelpSelect: noop,
      handleRaidLanguageSelect: noop,
      handleRaidSetAutocomplete: noop,
      handleEditRosterAutocomplete: noop,
      handleRemoveRosterAutocomplete: noop,
      handleRaidChannelAutocomplete: noop,
      handleRaidAutoManageAutocomplete: noop,
      handleRaidTaskAutocomplete: noop,
      handleAddRosterButton: async () => { calls.add += 1; },
      handleEditRosterButton: async () => { calls.edit += 1; },
    },
  });
  const selectInteraction = (customId) => ({
    id: customId,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isStringSelectMenu: () => true,
    isButton: () => false,
    customId,
  });

  await router.handle(selectInteraction("add-roster:pick:s"));
  await router.handle(selectInteraction("edit-roster:pick:s"));

  assert.deepEqual(calls, { add: 1, edit: 1 });
});

test("the generic error reply reads the user's language through the passed UserModel", async (t) => {
  t.mock.method(console, "error", () => {});
  const { clearUserLanguageCache, t: translate } = require("../bot/services/i18n");
  clearUserLanguageCache();
  const { EmbedBuilder } = require("discord.js");
  const replies = [];
  const router = createRaidInteractionRouter({
    MessageFlags: { Ephemeral: 64 },
    EmbedBuilder,
    UserModel: { findOne: () => ({ lean: async () => ({ language: "en" }) }) },
    handlers: {
      handleRaidManagementCommand: async () => {
        throw new Error("unexpected failure");
      },
    },
  });

  await router.handle({
    id: "registry-generic-error",
    commandName: "raid-status",
    user: { id: "registry-user-en" },
    isChatInputCommand: () => true,
    isRepliable: () => true,
    reply: async (payload) => replies.push(payload),
  });

  // The registry passes EmbedBuilder through, so the card renders in English.
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, 64);
  assert.match(replies[0].embeds[0].toJSON().title, new RegExp(`${translate("common.notice.commandFailedTitle", "en")}$`));
  clearUserLanguageCache();
});

test("/raid-server autocomplete routes to its handler", async () => {
  let served = 0;
  const noop = async () => {};
  const handlers = new Proxy(
    { handleRaidServerAutocomplete: async () => { served += 1; } },
    { get: (target, key) => target[key] ?? noop },
  );
  const router = createRaidInteractionRouter({ MessageFlags: { Ephemeral: 64 }, handlers });
  await router.handle({
    id: "raid-server-autocomplete",
    isChatInputCommand: () => false,
    isAutocomplete: () => true,
    isStringSelectMenu: () => false,
    isButton: () => false,
    commandName: "raid-server",
    respond: noop,
  });
  assert.equal(served, 1);
});
