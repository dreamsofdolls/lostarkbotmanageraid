"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout } = require("node:timers/promises");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");

const User = require("../bot/models/user");
const { CLASS_EMOJI_MAP } = require("../bot/models/Class");
const { createRaidStatusGoldUi } = require("../bot/handlers/raid-status/gold/gold-ui");
const { createRaidStatusCommand } = require("../bot/handlers/raid-status");
const { saveGoldEarners } = require("../bot/handlers/raid-status/gold/gold-actions");
const {
  buildRaidDropdownState,
  buildStatusRosterFilterEntries,
} = require("../bot/handlers/raid-status/raid-filter");
const {
  createRaidStatusSessionState,
  createRaidStatusComponentSession,
} = require("../bot/handlers/raid-status/state/session-state");
const {
  createStatusComponentRouteHandlers,
} = require("../bot/handlers/raid-status/components/component-handlers");
const {
  STATUS_COMPONENT_ACTION,
} = require("../bot/handlers/raid-status/components/component-routes");
const {
  countedGoldEarners,
  getStatusRaidsForCharacter,
} = require("../bot/utils/raid/common/character");
const { getTargetResetKey } = require("../bot/services/raid/schedulers/weekly-reset");
const {
  UI,
  formatGold,
  formatNextCooldownRemaining,
  getCharacterName,
  truncateText,
} = require("../bot/utils/raid/common/shared");
const {
  createCollectorMessage,
  createStatusCommandDeps,
  mockStatusSideReads,
} = require("./helpers/raid-status-command-fixture");

const LANGS = ["vi", "en", "jp"];
const directSave = async (attempt) => attempt();

/** Characters C1, C2, ... with falling item levels; `flags` sets isGoldEarner by name. */
function roster(size, flags = {}) {
  return Array.from({ length: size }, (_, index) => {
    const name = `C${index + 1}`;
    return {
      id: name,
      name,
      class: "Bard",
      itemLevel: 1760 - index,
      assignedRaids: {},
      ...(name in flags ? { isGoldEarner: flags[name] } : {}),
    };
  });
}

const allOff = (size) => Object.fromEntries(roster(size).map(({ name }) => [name, false]));

function makeModel(characters) {
  const stats = { saves: 0 };
  const doc = new User({
    discordId: "owner-1",
    weeklyResetKey: getTargetResetKey(),
    accounts: [{ accountName: "Main", characters }],
  });
  doc.save = async () => {
    stats.saves += 1;
    return doc;
  };
  const flags = () => Object.fromEntries(
    doc.toObject().accounts[0].characters.map((character) => [character.name, character.isGoldEarner])
  );
  return { stats, doc, flags, model: { async findOne() { return doc; } } };
}

function makeUi({ accounts, subView = () => "earners", page = () => 0, lang = "vi" }) {
  return createRaidStatusGoldUi({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatGold,
    getAccounts: () => accounts(),
    getCurrentPage: page,
    getGoldCharSelection: () => [],
    getGoldSubView: subView,
    getRaidsFor: getStatusRaidsForCharacter,
    lang,
  });
}

/** A session of the owner over one roster, with the handlers the card would call. */
async function openSession(characters, { session: sessionOverride, ...overrides } = {}) {
  const db = makeModel(characters);
  const state = await createRaidStatusSessionState({
    User: db.model,
    discordId: "owner-1",
    userDoc: db.doc.toObject(),
    incomingSharedAccounts: [],
    buildMergedAccounts: async (_, accounts) => accounts,
    getStatusRaidsForCharacter,
    buildRaidDropdownState,
    buildStatusRosterFilterEntries,
    initialView: "gold",
  });
  const session = sessionOverride || createRaidStatusComponentSession({
    state,
    getStatusUserMeta: () => ({}),
    setStatusUserMeta: () => {},
    syncControls: { setCachedLocalSyncResumeUrl: () => {} },
  });
  const ui = makeUi({ accounts: () => session.accounts, page: () => session.currentPage });
  const followUps = [];
  const handlers = createStatusComponentRouteHandlers({
    session,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    User: db.model,
    saveWithRetry: directSave,
    interaction: {},
    discordId: "owner-1",
    lang: "vi",
    buildStatusUserMeta: () => ({}),
    reloadViewerAccounts: (nextDoc) => state.reloadViewerAccounts(nextDoc),
    buildEmbedAndCanvas: async () => ({ embeds: [], files: [], attachments: [] }),
    buildComponents: () => [],
    redrawMessage: async () => {},
    runManualStatusSync: async () => {},
    runManualRosterRefresh: async () => {},
    formatNextCooldownRemaining,
    getAutoManageCooldownMs: () => 60_000,
    isReplyPrivate: () => true,
    getGoldEarnerMenu: ui.goldEarnerMenu,
    ...overrides,
  });
  // Closes the menu, as it was drawn when the card opened, with these characters ticked.
  const { custom_id: customId } = menuOf(ui);
  const submit = (...names) => handlers[STATUS_COMPONENT_ACTION.goldEarners]({
    customId,
    values: names,
    followUp: async (payload) => followUps.push(payload.embeds[0].toJSON()),
  });
  return { ...db, state, handlers, followUps, submit };
}

const menuOf = (ui) => ui.buildGoldEarnersRow(false).toJSON().components[0];
const earnerPage = (characters, lang = "vi") => {
  const account = { accountName: "Main", characters };
  const ui = makeUi({ accounts: () => [account], lang });
  return { ui, embed: ui.buildGoldViewEmbed(account).toJSON() };
};
const linesOf = (field) => field.value.split("\n");

// ─── card and menu ─────────────────────────────────────────────────────────

test("the earner page puts who earns gold beside who does not, by item level", () => {
  // Every character is flagged by default; the six highest item levels count.
  for (const lang of LANGS) {
    const { embed } = earnerPage(roster(8), lang);
    const [receiving, others, ...rest] = embed.fields;
    assert.deepEqual(rest, [], lang);
    assert.deepEqual([receiving.inline, others.inline], [true, true]);
    assert.match(receiving.name, /^💰 .*6\/6$/);
    assert.match(others.name, /^⚪ .*2$/);
    assert.deepEqual(linesOf(receiving).map((line) => line.match(/\*\*(C\d)\*\* · (\d+)$/)?.slice(1)), [
      ["C1", "1760"], ["C2", "1759"], ["C3", "1758"], ["C4", "1757"], ["C5", "1756"], ["C6", "1755"],
    ]);
    assert.deepEqual(linesOf(others).map((line) => line.match(/(C\d) · (\d+)$/)?.slice(1)), [["C7", "1754"], ["C8", "1753"]]);
    assert.doesNotMatch(JSON.stringify(embed), /undefined|\{\w+\}|raid-status\./);
  }
});

test("the page that chooses characters names no gold amount, on the card or in the menu", () => {
  const characters = roster(8);
  for (const lang of LANGS) {
    const { ui, embed } = earnerPage(characters, lang);
    assert.doesNotMatch(JSON.stringify([embed, menuOf(ui)]), /\d[\d,.]*\s?[Gk]\b/, lang);
  }
});

test("the menu opens with the earners ticked and holds no more than six", () => {
  const { ui } = earnerPage(roster(8));
  const menu = menuOf(ui);
  assert.match(menu.custom_id, /^status-gold:earner-pick:\w+$/);
  assert.deepEqual([menu.min_values, menu.max_values], [0, 6]);
  assert.deepEqual(menu.options.map((option) => option.value), ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"]);
  assert.deepEqual(menu.options.filter((option) => option.default).map((option) => option.value), [
    "C1", "C2", "C3", "C4", "C5", "C6",
  ]);
  // Discord refuses a menu that allows more picks than it has options.
  assert.equal(menuOf(earnerPage(roster(3)).ui).max_values, 3);
});

test("the card says how many places are free, and only when someone could take one", () => {
  const free = (characters) => earnerPage(characters).embed.fields[0].value.includes("chỗ trống");
  assert.equal(free(roster(8, { C2: false, C7: false, C8: false })), true);
  assert.equal(free(roster(8)), false);
  assert.equal(free(roster(3)), false);
  const nobody = earnerPage(roster(2, allOff(2))).embed.fields;
  assert.match(nobody[0].value, /6 chỗ trống/);
});

test("a roster without characters has a card and no menu", () => {
  const { ui, embed } = earnerPage([]);
  assert.equal(ui.buildGoldEarnersRow(false), null);
  assert.equal(embed.fields.length, 1);
  assert.ok(embed.fields[0].value);
});

test("a roster above the menu's 25 places never hides a character that earns gold", () => {
  const { ui } = earnerPage(roster(30, { ...allOff(30), C28: true, C30: true }));
  const { options } = menuOf(ui);
  assert.equal(options.length, 25);
  assert.deepEqual(options.filter((option) => option.default).map((option) => option.value), ["C28", "C30"]);
});

test("a long roster stays within Discord's field limit and counts the characters left out", (context) => {
  // The longest class icon the bot can send, and names as long as the game allows.
  const previous = CLASS_EMOJI_MAP.Bard;
  CLASS_EMOJI_MAP.Bard = `<:${"b".repeat(32)}:${"1".repeat(19)}>`;
  context.after(() => { CLASS_EMOJI_MAP.Bard = previous; });
  const characters = roster(24, allOff(24)).map((character, index) => ({
    ...character, name: `${"W".repeat(14)}${index + 10}`, itemLevel: 1700.33 + index, isGoldEarner: index < 6,
  }));
  for (const lang of LANGS) {
    const [receiving, others] = earnerPage(characters, lang).embed.fields;
    assert.equal(linesOf(receiving).length, 6);
    for (const field of [receiving, others]) assert.ok(field.value.length <= 1024, `${lang} ${field.value.length}`);
    // 18 do not earn; the lines and the closing count add up to them.
    const shown = linesOf(others).length - 1;
    assert.match(linesOf(others).at(-1), new RegExp(`\\b${18 - shown}\\b`));
  }
});

test("a roster whose characters earn nothing still offers the button to choose them", () => {
  const characters = roster(3, allOff(3));
  const accounts = [{ accountName: "Main", characters }];
  for (const lang of LANGS) {
    const ui = makeUi({ accounts: () => accounts, subView: () => "gold", lang });
    const label = ui.buildGoldEarnersButton(false).toJSON().label;
    const { description } = ui.buildGoldViewEmbed(accounts[0]).toJSON();
    assert.ok(description.includes(`**${label}**`), `${lang}: ${description}`);
  }
});

// ─── saving ────────────────────────────────────────────────────────────────

test("one use of the menu takes one character off and puts another on", async () => {
  const { submit, flags, stats, followUps, state } = await openSession(roster(8));
  assert.deepEqual(await submit("C1", "C3", "C4", "C5", "C6", "C8"), { redraw: true });
  assert.equal(stats.saves, 1);
  assert.deepEqual(followUps, []);
  // C7 was flagged beyond the cap; left on, it would outrank C8.
  assert.deepEqual(flags(), {
    C1: true, C2: false, C3: true, C4: true, C5: true, C6: true, C7: false, C8: true,
  });
  const counted = countedGoldEarners(state.accounts[0].characters);
  assert.deepEqual([...counted].map(getCharacterName), ["C1", "C3", "C4", "C5", "C6", "C8"]);
});

test("taking a character off never lets one beyond the cap slip into its place", async () => {
  const { submit, flags } = await openSession(roster(8));
  await submit("C2", "C3", "C4", "C5", "C6");
  assert.deepEqual(Object.entries(flags()).filter(([, earns]) => earns).map(([name]) => name), ["C2", "C3", "C4", "C5", "C6"]);
});

test("closing the menu as it opened writes nothing", async () => {
  const { submit, flags, stats } = await openSession(roster(8));
  const before = flags();
  assert.deepEqual(await submit("C1", "C2", "C3", "C4", "C5", "C6"), { redraw: true });
  assert.equal(stats.saves, 0);
  assert.deepEqual(flags(), before);
});

test("an empty menu takes every character off", async () => {
  const { submit, flags } = await openSession(roster(3));
  await submit();
  assert.deepEqual(flags(), { C1: false, C2: false, C3: false });
});

test("only what the member changed is written, so a change made elsewhere stays", async () => {
  const { submit, doc, flags } = await openSession(roster(4, { C4: false }));
  doc.accounts[0].characters[1].isGoldEarner = false;
  // The card still shows C2 ticked; the member takes C3 off.
  await submit("C1", "C2");
  assert.deepEqual(flags(), { C1: true, C2: false, C3: false, C4: false });
});

test("a pick for which the roster has no room left is refused, and the card is read again", async () => {
  const { submit, doc, stats, state, followUps } = await openSession(roster(7, { C6: false, C7: false }));
  doc.accounts[0].characters[5].isGoldEarner = true;
  // The card still shows 5 of 6, so C7 looks free to add.
  assert.deepEqual(await submit("C1", "C2", "C3", "C4", "C5", "C7"), { redraw: true });
  assert.equal(stats.saves, 0);
  assert.equal(followUps.length, 1);
  assert.equal(countedGoldEarners(state.accounts[0].characters).size, 6);
});

test("a pick made on a list that has changed on the card since writes nothing and says so", async () => {
  const changes = {
    "renamed by a sync": (characters) => { characters[0].name = "C1New"; },
    "chosen in another window": (characters) => { characters[1].isGoldEarner = false; },
  };
  for (const [change, apply] of Object.entries(changes)) {
    const { submit, doc, flags, stats, state, followUps } = await openSession(roster(8));
    apply(doc.accounts[0].characters);
    await state.reloadViewerAccounts(doc.toObject());
    const before = flags();
    assert.deepEqual(await submit("C1", "C2", "C3", "C4", "C5"), { redraw: true }, change);
    assert.equal(stats.saves, 0, change);
    assert.deepEqual(flags(), before, change);
    assert.equal(followUps.length, 1, change);
  }
});

test("a character that left the roster is skipped and the rest is saved", async () => {
  const { submit, doc, flags, stats } = await openSession(roster(4));
  doc.accounts[0].characters.splice(3, 1);
  assert.deepEqual(await submit("C1", "C2"), { redraw: true });
  assert.equal(stats.saves, 1);
  assert.deepEqual(flags(), { C1: true, C2: true, C3: false });
});

/** The real command over stored rosters. `press` uses a control the card shows; its acknowledgement takes `ackMs`. */
async function openCommand(context, accounts) {
  let stored = { discordId: "owner-1", language: "vi", accounts };
  context.mock.method(User, "findOne", () => {
    const doc = structuredClone(stored);
    Object.defineProperties(doc, {
      save: { value: async () => { stored = structuredClone(doc); } },
      toObject: { value: () => structuredClone(doc) },
    });
    return {
      select() { return this; },
      lean: async () => structuredClone(stored),
      then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
    };
  });
  mockStatusSideReads(context);
  const listeners = new Map();
  const message = createCollectorMessage(listeners);
  const user = { id: "owner-1" };
  const command = createRaidStatusCommand(createStatusCommandDeps({ collectStaleAccountRefreshes: async () => [] }));
  context.after(() => listeners.get("end")?.());
  let card;
  const editReply = async (payload) => {
    card = payload;
    return message;
  };
  await command.handleStatusCommand({ user, guildId: "guild", deferReply: async () => {}, editReply });
  return {
    press: (id, values = [], ackMs = 0) => {
      const controls = card.components.flatMap((row) => row.toJSON().components);
      const { custom_id: customId } = controls.find((control) => control.custom_id.startsWith(id));
      return listeners.get("collect")({
        user, customId, values, deferUpdate: () => setTimeout(ackMs), followUp: async () => {},
      });
    },
    earners: (page) => [...countedGoldEarners(stored.accounts[page].characters)].map(getCharacterName),
  };
}

test("the command carries a pick from its own menu to the database", async (context) => {
  const { press, earners } = await openCommand(context, [{ accountName: "Main", characters: roster(8) }]);
  await press("status-view:toggle", ["gold"]);
  await press("status-gold:earners");
  await press("status-gold:earner-pick", ["C1", "C2"]);
  assert.deepEqual(earners(0), ["C1", "C2"]);
});

test("a pick stays on its own roster when the next-page button follows at once", async (context) => {
  const { press, earners } = await openCommand(context, [
    { accountName: "One", characters: roster(8) },
    { accountName: "Two", characters: roster(8) },
  ]);
  await press("status-view:toggle", ["gold"]);
  await press("status-gold:earners");
  await Promise.all([press("status-gold:earner-pick", ["C1"], 20), press("status:next")]);
  assert.deepEqual(earners(0), ["C1"]);
  assert.deepEqual(earners(1), ["C1", "C2", "C3", "C4", "C5", "C6"]);
});

test("a pick on a card whose page has already turned writes to neither roster", async (context) => {
  const { press, earners } = await openCommand(context, [
    { accountName: "One", characters: roster(8) },
    { accountName: "Two", characters: roster(8) },
  ]);
  await press("status-view:toggle", ["gold"]);
  await press("status-gold:earners");
  await Promise.all([press("status:next"), press("status-gold:earner-pick", ["C1"])]);
  for (const page of [0, 1]) assert.deepEqual(earners(page), ["C1", "C2", "C3", "C4", "C5", "C6"]);
});

test("a name the menu did not offer changes nothing", async () => {
  const { submit, flags, stats } = await openSession(roster(3));
  const before = flags();
  assert.deepEqual(await submit("C1", "C2", "C3", "Ghost"), { redraw: true });
  assert.equal(stats.saves, 0);
  assert.deepEqual(flags(), before);
});

test("a failed save keeps the card and says so", async () => {
  const { submit, followUps } = await openSession(roster(3), {
    saveWithRetry: async () => { throw new Error("db down"); },
  });
  assert.deepEqual(await submit("C1", "C2"), { redraw: true });
  assert.equal(followUps.length, 1);
});

// ─── access and navigation ─────────────────────────────────────────────────

test("a shared roster follows the share: view only is refused, edit writes the owner's roster", async () => {
  const shared = (accessLevel) => ({
    session: {
      accounts: [{
        accountName: "Main",
        characters: roster(3),
        _sharedFrom: { ownerDiscordId: "owner-1", ownerLabel: "Owner", accessLevel },
      }],
      currentPage: 0,
      goldSubView: "earners",
    },
    discordId: "viewer-2",
    canEditAccountFn: async () => accessLevel === "edit",
    getAccessibleAccountsFn: async () => [{ ownerDiscordId: "owner-1", accessLevel, isOwn: false }],
  });

  const refused = await openSession(roster(3), shared("view"));
  assert.deepEqual(await refused.submit("C2", "C3"), { redraw: false });
  assert.equal(refused.stats.saves, 0);
  assert.equal(refused.followUps.length, 1);

  const allowed = await openSession(roster(3), shared("edit"));
  assert.deepEqual(await allowed.submit("C2", "C3"), { redraw: true });
  assert.equal(allowed.flags().C1, false);
});

test("a share revoked between two attempts writes nothing", async () => {
  const { model, stats } = makeModel(roster(3));
  const result = await saveGoldEarners({
    User: model,
    saveWithRetry: directSave,
    discordId: "owner-1",
    targetAccountName: "Main",
    canWrite: async () => false,
    earning: new Map([["C1", false]]),
  });
  assert.equal(result.denied, true);
  assert.equal(stats.saves, 0);
});

test("the earner page opens from the gold page, and the same button leads back", async () => {
  const { handlers, state } = await openSession(roster(3));
  await handlers[STATUS_COMPONENT_ACTION.goldEarnersView]({});
  assert.equal(state.goldSubView, "earners");
  await handlers[STATUS_COMPONENT_ACTION.goldSubView]({});
  assert.equal(state.goldSubView, "gold");

  await handlers[STATUS_COMPONENT_ACTION.goldEarnersView]({});
  state.currentView = "raid";
  assert.equal(state.goldSubView, "gold");
});
