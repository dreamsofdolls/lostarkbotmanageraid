"use strict";

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { MessageFlags } = require("discord.js");

const { RAID_COMMAND_NAMES } = require("../bot/app/interaction-router-registry");
const { createRaidCommandDefinitions } = require("../bot/handlers/commands");
const { createRaidHelpCommand } = require("../bot/handlers/meta/help");
const { buildAutoManageAutocompleteChoices } = require("../bot/handlers/raid/auto-manage/action-policy");
const { buildRaidChannelActionChoices } = require("../bot/handlers/raid/channel/action-options");
const { HELP_ICON_EMOJI_MAP, isHelpIcon } = require("../bot/models/HelpIcon");
const { getEmojiAssetDirs } = require("../bot/services/discord/emoji-bootstrap");
const { HELP_PAGES, buildHelpEmbed, buildHelpMenu } = require("../bot/services/help/pages");
const { getSupportedLanguages, t } = require("../bot/services/i18n");
const { RAID_BOARD_MENU_ID, buildRaidChannelWelcomeComponents } = require("../bot/services/raid/channel-monitor/channel-monitor-embeds");
const { ARTIST_QUIET_END_HOUR_VN, ARTIST_QUIET_START_HOUR_VN, getLangTzOffsetMinutes } = require("../bot/utils/raid/schedule/artist-clock");
const { getMaintenanceSlotConfigSnapshot } = require("../bot/utils/raid/schedule/maintenance");
const { announcementTypeEntry, announcementTypeKeys } = require("../bot/utils/raid/schedule/announcements");

// Chosen, not measured: what fits one look on a phone. A text that needs more
// room belongs on another page.
const PAGE_LIMIT = 600;
const FIRST_PAGE_LIMIT = 850;

const LANGUAGES = getSupportedLanguages().map(({ code }) => code);
const PAGE_KEYS = Object.keys(HELP_PAGES);
const definitions = new Map(createRaidCommandDefinitions({ announcementTypeKeys, announcementTypeEntry })
  .map((definition) => definition.toJSON())
  .map((definition) => [definition.name, definition]));

function textOf(embed) {
  const { title, description, footer, fields = [] } = embed.toJSON();
  return [title, description, footer?.text, ...fields.flatMap(({ name, value }) => [name, value])].filter(Boolean).join("\n");
}

const quoted = (lines) => new Set(lines.join("\n").match(/`[^`]+`/g).map((part) => part.slice(1, -1)));

function makeInteraction({ language = null, customId, values, message } = {}) {
  const calls = [];
  const record = (name) => async (payload) => { calls.push([name, payload]); };
  return {
    calls,
    customId,
    values,
    message,
    user: { id: "user-1" },
    options: { getString: (name) => (name === "language" ? language : null) },
    reply: record("reply"),
    update: record("update"),
    followUp: record("followUp"),
  };
}

const help = createRaidHelpCommand({ resolveStoredLanguage: async () => "vi" });

test("every help page stays short in every language and shows no raw key or gap", () => {
  for (const lang of LANGUAGES) {
    for (const key of [undefined, ...PAGE_KEYS]) {
      const text = textOf(buildHelpEmbed(key, lang));
      const limit = key ? PAGE_LIMIT : FIRST_PAGE_LIMIT;
      assert.ok(text.length <= limit, `${lang} ${key ?? "first page"}: ${text.length} characters`);
      assert.doesNotMatch(text, /raid-help\.|\{\w+\}|undefined/, `${lang} ${key}`);
    }
  }
});

test("the first page and the menu offer every page", () => {
  for (const lang of LANGUAGES) {
    const [menu] = buildHelpMenu(lang).toJSON().components;
    assert.equal(menu.custom_id, `raid-help:select:${lang}`);
    assert.deepEqual(menu.options.map(({ value }) => value), ["home", ...PAGE_KEYS]);
    const home = textOf(buildHelpEmbed("home", lang));
    for (const { label } of menu.options) assert.ok(home.includes(label), `${lang} ${label}`);
    assert.equal(textOf(buildHelpEmbed("toString", lang)), home);
  }
});

test("a page for some people only says whom it is for, first of all", () => {
  for (const lang of LANGUAGES) {
    for (const [key, { audience }] of Object.entries(HELP_PAGES)) {
      const first = buildHelpEmbed(key, lang).toJSON().description.split("\n")[0];
      assert.equal(first, audience ? `-# ${t(`raid-help.audience.${audience}`, lang)}` : t(`raid-help.pages.${key}.lead`, lang).split("\n")[0]);
    }
  }
});

// /raid-help is the page itself; /raid-server answers the application owner only.
const COMMANDS_WITHOUT_HELP = new Set(["raid-help", "raid-server"]);

test("every command has a place in the help, and the help names no command that does not exist", () => {
  for (const lang of LANGUAGES) {
    const text = [undefined, ...PAGE_KEYS].map((key) => textOf(buildHelpEmbed(key, lang))).join("\n");
    const named = new Set([...text.matchAll(/\/(raid-[a-z]+(?:-[a-z]+)*)/g)].map(([, name]) => name));
    assert.deepEqual(RAID_COMMAND_NAMES.filter((name) => !named.has(name) && !COMMANDS_WITHOUT_HELP.has(name)), [], `${lang} leaves commands out`);
    assert.deepEqual([...named].filter((name) => !RAID_COMMAND_NAMES.includes(name)), [], `${lang} names unknown commands`);
  }
});

test("every sample command can be typed as it stands", () => {
  for (const lang of LANGUAGES) {
    for (const key of PAGE_KEYS) {
      const { sample } = t(`raid-help.pages.${key}`, lang);
      if (!sample?.startsWith("/")) continue;
      const [, name, subcommand, rest] = sample.match(/^\/(\S+)(?: ([a-z-]+)(?= ))?(.*)$/);
      const { options } = definitions.get(name);
      const known = new Map((subcommand ? options.find((option) => option.name === subcommand).options : options).map((option) => [option.name, option]));
      const typed = [...rest.matchAll(/ (\w+):(.*?)(?= \w+:|$)/g)].map(([, option, value]) => [option, value]);
      for (const [option, value] of typed) {
        assert.ok(known.has(option), `${lang} ${key}: no option ${option}`);
        const choices = known.get(option).choices?.flatMap((choice) => [choice.name, String(choice.value)]);
        assert.ok(!choices || choices.includes(value), `${lang} ${key}: ${option} has no choice ${value}`);
      }
      const names = typed.map(([option]) => option);
      const missing = [...known.values()].filter((option) => option.required && !names.includes(option.name));
      assert.deepEqual(missing.map((option) => option.name), [], `${lang} ${key} leaves out required options`);
    }
  }
});

test("the action pages name every action there is, and no other", () => {
  const states = [true, false].flatMap((bibleOn) => [true, false].map((localOn) => ({ bibleOn, localOn })));
  const valuesOf = (choices) => choices.map(({ value }) => value);
  const channelActions = [true, false].flatMap((autoCleanupEnabled) => valuesOf(buildRaidChannelActionChoices({
    lang: "en", autoCleanupEnabled, t, normalizeName: (text) => text,
  })));
  const announceActions = valuesOf(definitions.get("raid-announce").options.find(({ name }) => name === "action").choices);
  const autoActions = states.flatMap((state) => valuesOf(buildAutoManageAutocompleteChoices({
    ...state, lang: "en", t, normalizeName: (text) => text,
  })));
  for (const lang of LANGUAGES) {
    const linesOf = (key) => quoted(t(`raid-help.pages.${key}.lines`, lang));
    // The sample above the lines shows `set`.
    assert.deepEqual(new Set([...linesOf("channel"), "set"]), new Set(channelActions), `${lang} channel`);
    assert.deepEqual(linesOf("announce"), new Set(announceActions), `${lang} announce`);
    assert.deepEqual(linesOf("auto"), new Set(autoActions), `${lang} auto`);
  }
});

test("the page on Artist's hours gives the hours the schedulers use", () => {
  const { earlyMinutes, countdownMinutes } = getMaintenanceSlotConfigSnapshot();
  const WEEKLY_RESET_UTC_HOUR = 10;
  const numbers = (line) => (line.replace(/:00/g, "").match(/\d+/g) ?? []).map(Number);
  for (const lang of LANGUAGES) {
    const [cleanup, sleep, weekly, maintenance] = t("raid-help.pages.voice.lines", lang).map(numbers);
    assert.deepEqual(cleanup, [30, ARTIST_QUIET_END_HOUR_VN, ARTIST_QUIET_START_HOUR_VN], lang);
    assert.deepEqual(sleep, [ARTIST_QUIET_START_HOUR_VN, ARTIST_QUIET_END_HOUR_VN], lang);
    assert.equal(weekly.at(-1), WEEKLY_RESET_UTC_HOUR + getLangTzOffsetMinutes(lang) / 60, lang);
    assert.deepEqual(maintenance, [...earlyMinutes.map((minutes) => minutes / 60), ...countdownMinutes], lang);
  }
});

test("the help icons are the ones that lie in the folder", (t) => {
  t.after(() => { for (const name of Object.keys(HELP_ICON_EMOJI_MAP)) delete HELP_ICON_EMOJI_MAP[name]; });
  const files = fs.readdirSync(getEmojiAssetDirs().helpIconsDir).map((file) => file.replace(/\.png$/, ""));
  assert.ok(files.every(isHelpIcon));
  for (const file of files) HELP_ICON_EMOJI_MAP[file] = `<:${file}:1>`;
  const used = PAGE_KEYS.concat("home").map((key) => buildHelpEmbed(key, "en").toJSON().title.match(/^<:(help_[a-z]+):1> \S/)[1]);
  // The board has one icon of its own, for the short names.
  assert.deepEqual(new Set([...used, "help_tag"]), new Set(files));
});

test("/raid-help answers in private, in the asked language or the saved one", async () => {
  for (const [language, expected] of [[null, "vi"], ["en", "en"], ["fr", "vi"]]) {
    const interaction = makeInteraction({ language });
    await help.handleRaidHelpCommand(interaction);
    const [[name, { embeds, components, flags }]] = interaction.calls;
    assert.equal(name, "reply");
    assert.equal(flags, MessageFlags.Ephemeral);
    assert.equal(textOf(embeds[0]), textOf(buildHelpEmbed(undefined, expected)));
    assert.equal(components[0].toJSON().components[0].custom_id, `raid-help:select:${expected}`);
  }
});

test("a page picked under /raid-help replaces the card and keeps its language", async () => {
  const interaction = makeInteraction({ customId: "raid-help:select:jp", values: ["gold"] });
  await help.handleRaidHelpSelect(interaction);
  const [[name, { embeds, components }]] = interaction.calls;
  assert.equal(name, "update");
  assert.equal(textOf(embeds[0]), textOf(buildHelpEmbed("gold", "jp")));
  assert.equal(components[0].toJSON().components[0].custom_id, "raid-help:select:jp");
});

test("the gold help topic has no command and names the /raid-status gold page and earners button", () => {
  assert.equal(HELP_PAGES.gold.command, undefined);
  for (const lang of LANGUAGES) {
    const text = textOf(buildHelpEmbed("gold", lang));
    assert.ok(text.includes("/raid-status"), `${lang}: ${text}`);
    assert.ok(text.includes(t("raid-status.goldView.subViewGoldButton", lang)), `${lang}: ${text}`);
    assert.ok(text.includes(t("raid-status.goldView.earnersButton", lang)), `${lang}: ${text}`);
    assert.match(text, /\b6\b/, `${lang}: ${text}`);
    assert.match(text, /\b3\b/, `${lang}: ${text}`);
    assert.doesNotMatch(text, /raid-gold-earner/, `${lang}: ${text}`);
  }
});

test("a page picked on the channel board goes to the picker alone, in their language, and the menu is free again", async () => {
  const components = buildRaidChannelWelcomeComponents("en");
  const interaction = makeInteraction({ customId: RAID_BOARD_MENU_ID, values: ["post"], message: { components } });
  await help.handleRaidBoardSelect(interaction);
  assert.deepEqual(interaction.calls.map(([name]) => name), ["update", "followUp"]);
  assert.deepEqual(interaction.calls[0][1], { components });
  const { embeds, flags } = interaction.calls[1][1];
  assert.equal(flags, MessageFlags.Ephemeral);
  assert.equal(textOf(embeds[0]), textOf(buildHelpEmbed("post", "vi")));
});
