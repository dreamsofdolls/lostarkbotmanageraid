"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");

const User = require("../bot/models/user");
const { createRaidStatusGoldUi } = require("../bot/handlers/raid-status/gold/gold-ui");
const {
  parseGoldEarnerValues,
  saveGoldEarners,
} = require("../bot/handlers/raid-status/gold/gold-actions");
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
  const followUps = [];
  const reloads = [];
  const handlers = createStatusComponentRouteHandlers({
    session: sessionOverride || createRaidStatusComponentSession({
      state,
      getStatusUserMeta: () => ({}),
      setStatusUserMeta: () => {},
      syncControls: { setCachedLocalSyncResumeUrl: () => {} },
    }),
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
    reloadViewerAccounts: async (nextDoc) => {
      reloads.push(nextDoc);
      return state.reloadViewerAccounts(nextDoc);
    },
    buildEmbedAndCanvas: async () => ({ embeds: [], files: [], attachments: [] }),
    buildComponents: () => [],
    redrawMessage: async () => {},
    runManualStatusSync: async () => {},
    runManualRosterRefresh: async () => {},
    formatNextCooldownRemaining,
    getAutoManageCooldownMs: () => 60_000,
    isReplyPrivate: () => true,
    ...overrides,
  });
  const pick = (...values) => handlers[STATUS_COMPONENT_ACTION.goldEarners]({
    values,
    followUp: async (payload) => followUps.push(payload.embeds[0].toJSON()),
  });
  return { ...db, state, handlers, followUps, reloads, pick };
}

const menuOf = (ui) => ui.buildGoldEarnersRow(false).toJSON().components[0];

// ─── card and menu ─────────────────────────────────────────────────────────

test("the earner page lists who earns gold, and each choice says what it will do", () => {
  const characters = roster(8);
  for (const lang of LANGS) {
    const ui = makeUi({ accounts: () => [{ accountName: "Main", characters }], lang });
    const embed = ui.buildGoldViewEmbed({ accountName: "Main", characters }).toJSON();
    const lines = embed.description.split("\n").filter((line) => /\*\*\d+\.\*\*/.test(line));
    assert.equal(lines.length, 8, lang);
    // Every character is flagged by default; the six highest item levels count.
    assert.deepEqual(lines.map((line) => line.startsWith("💰")), [true, true, true, true, true, true, false, false]);
    assert.match(embed.description, /\*\*6\*\* \/ 6/);
    assert.doesNotMatch(embed.description, /undefined|\{|raid-status\.goldView/);

    const menu = menuOf(ui);
    assert.equal(menu.custom_id, "status-gold:earner-pick");
    assert.deepEqual([menu.min_values, menu.max_values], [1, 8]);
    assert.deepEqual(menu.options.map((option) => option.value), [
      "off::C1", "off::C2", "off::C3", "off::C4", "off::C5", "off::C6", "on::C7", "on::C8",
    ]);
    // Nothing stays ticked: the menu flips, it does not hold the set.
    assert.equal(menu.options.some((option) => option.default), false);
  }
});

test("a roster above the menu's 25 places never hides a character that earns gold", () => {
  const characters = roster(30, { ...allOff(30), C28: true, C30: true });
  const ui = makeUi({ accounts: () => [{ accountName: "Main", characters }] });
  const values = menuOf(ui).options.map((option) => option.value);
  assert.equal(values.length, 25);
  assert.ok(values.includes("off::C28") && values.includes("off::C30"));
  assert.match(ui.buildGoldViewEmbed({ accountName: "Main", characters }).toJSON().description, /\+5/);
});

test("a roster whose characters earn nothing still offers the button to choose them", () => {
  const characters = roster(3, allOff(3));
  const accounts = [{ accountName: "Main", characters }];
  for (const lang of LANGS) {
    const ui = makeUi({ accounts: () => accounts, subView: () => "gold", lang });
    const label = ui.buildGoldEarnersButton(false).toJSON().label;
    const { description } = ui.buildGoldViewEmbed(accounts[0]).toJSON();
    assert.ok(description.includes(`**${label}**`), `${lang}: ${description}`);
    assert.doesNotMatch(description, /raid-gold-earner/);
  }
});

// ─── saving ────────────────────────────────────────────────────────────────

test("one use of the menu takes one character off and puts another on", async () => {
  const { pick, flags, stats, followUps, state } = await openSession(roster(8));
  assert.deepEqual(await pick("off::C2", "on::C8"), { redraw: true });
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
  const { pick, flags } = await openSession(roster(8));
  await pick("off::C1");
  assert.deepEqual(Object.values(flags()).filter(Boolean).length, 5);
});

test("a seventh character changes nothing and says why", async () => {
  const { pick, stats, followUps, flags } = await openSession(roster(8));
  const before = flags();
  assert.deepEqual(await pick("on::C7"), { redraw: true });
  assert.equal(stats.saves, 0);
  assert.deepEqual(flags(), before);
  assert.equal(followUps.length, 1);
  assert.match(followUps[0].title, /6/);
  assert.match(followUps[0].description, /\*\*7\*\*/);
});

test("an old card does what its text says, also when the roster changed meanwhile", async () => {
  const { pick, doc, flags, stats, reloads } = await openSession(roster(3));
  doc.accounts[0].characters[1].isGoldEarner = false;
  // The card still reads "earning, tick to take off" for C2.
  assert.deepEqual(await pick("off::C2"), { redraw: true });
  assert.equal(flags().C2, false);
  assert.equal(stats.saves, 0);
  // Nothing was written, yet the card was behind: it is read again.
  assert.equal(reloads.length, 1);
});

test("a pick refused because the roster filled up meanwhile redraws the card from the fresh roster", async () => {
  const { pick, doc, stats, state, followUps } = await openSession(roster(7, { C6: false, C7: false }));
  doc.accounts[0].characters[5].isGoldEarner = true;
  // The card still shows 5 of 6, so C7 looks free to add.
  assert.deepEqual(await pick("on::C7"), { redraw: true });
  assert.equal(stats.saves, 0);
  assert.match(followUps[0].description, /\*\*7\*\*/);
  assert.equal(countedGoldEarners(state.accounts[0].characters).size, 6);
});

test("a character that left the roster is skipped and the rest is saved", async () => {
  const { pick, flags, stats } = await openSession(roster(3));
  assert.deepEqual(await pick("off::Gone", "off::C3"), { redraw: true });
  assert.equal(stats.saves, 1);
  assert.deepEqual(flags(), { C1: true, C2: true, C3: false });
});

test("values the menu never offers are refused", async () => {
  assert.equal(parseGoldEarnerValues([]), null);
  assert.equal(parseGoldEarnerValues(["C1"]), null);
  assert.equal(parseGoldEarnerValues(["toggle::C1"]), null);
  assert.equal(parseGoldEarnerValues(["constructor::C1"]), null);
  assert.equal(parseGoldEarnerValues(["on::"]), null);
  assert.deepEqual([...parseGoldEarnerValues(["on::C1", "off::C2"])], [["C1", true], ["C2", false]]);

  const { pick, stats } = await openSession(roster(3));
  assert.deepEqual(await pick("toggle::C1"), { redraw: false });
  assert.equal(stats.saves, 0);
});

test("a failed save keeps the card and says so", async () => {
  const { pick, followUps } = await openSession(roster(3), {
    saveWithRetry: async () => { throw new Error("db down"); },
  });
  assert.deepEqual(await pick("off::C1"), { redraw: true });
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
  assert.deepEqual(await refused.pick("off::C1"), { redraw: false });
  assert.equal(refused.stats.saves, 0);
  assert.equal(refused.followUps.length, 1);

  const allowed = await openSession(roster(3), shared("edit"));
  assert.deepEqual(await allowed.pick("off::C1"), { redraw: true });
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
