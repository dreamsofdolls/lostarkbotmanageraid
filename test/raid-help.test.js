// Tests for /raid-help.
//
// All output is rendered via discord.js builders, so tests assert on
// embed JSON shape after driving the handler with a mock interaction.
// Coverage focuses on: correct dropdown population, detail-embed
// resolution by section key, fallback for invalid keys, and the
// 1024-char field-chunking that protects against Discord rejection on
// over-long notes.

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ApplicationCommandOptionType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  ActionRowBuilder,
  MessageFlags,
} = require("discord.js");

const { createRaidCommandDefinitions } = require("../bot/handlers/commands");
const { SECTION_META, createRaidHelpCommand } = require("../bot/handlers/meta/help");
const { t } = require("../bot/services/i18n");
const { RAID_COMMAND_NAMES } = require("../bot/app/interaction-router-registry");
const { UI } = require("../bot/utils/raid/common/shared");
const {
  announcementTypeEntry,
  announcementTypeKeys,
} = require("../bot/utils/raid/schedule/announcements");
const { TRANSLATIONS } = require("../bot/locales");

function makeFactory() {
  return createRaidHelpCommand({
    EmbedBuilder,
    StringSelectMenuBuilder,
    ActionRowBuilder,
    MessageFlags,
    UI,
    // DI stub: skip the Mongo round-trip that the production
    // resolveStoredLanguage default would do. Tests run without a live
    // mongoose connection so a real User.findOne would hang the suite.
    resolveStoredLanguage: async () => "vi",
  });
}

function makeReplyInteraction({ language = null } = {}) {
  const calls = { reply: [], update: [] };
  return {
    user: { id: "user-1" },
    options: {
      getString: (name) => (name === "language" ? language : null),
    },
    reply: async (arg) => {
      calls.reply.push(arg);
    },
    update: async (arg) => {
      calls.update.push(arg);
    },
    _calls: calls,
  };
}

function makeSelectInteraction(value, { lang = "vi" } = {}) {
  const interaction = makeReplyInteraction();
  interaction.values = value == null ? [] : [value];
  // CustomId now carries the lang suffix from buildHelpDropdown.
  interaction.customId = `raid-help:select:${lang}`;
  return interaction;
}

function getAllFieldValues(embedJson) {
  return (embedJson.fields || []).map((f) => f.value).join("\n");
}

const EXPECTED_SECTION_KEYS = [
  "getting-started",
  "raid-add-roster",
  "raid-edit-roster",
  "raid-status",
  "raid-gold-earner",
  "raid-auction",
  "raid-log",
  "raid-task",
  "raid-set",
  "raid-check",
  "raid-share",
  "raid-remove-roster",
  "raid-channel",
  "raid-auto-manage",
  "raid-announce",
  "raid-language",
  "raid-bg",
];

test("handleRaidHelpCommand: replies with overview embed + dropdown, ephemeral", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction();
  await factory.handleRaidHelpCommand(interaction);

  assert.equal(interaction._calls.reply.length, 1);
  const reply = interaction._calls.reply[0];
  assert.equal(reply.flags, MessageFlags.Ephemeral);
  assert.ok(reply.embeds[0]);
  assert.ok(reply.components[0]);

  const embedJson = reply.embeds[0].toJSON();
  assert.match(embedJson.title, /Raid Management Bot/i);
  // Overview field per section.
  assert.equal(embedJson.fields.length, EXPECTED_SECTION_KEYS.length);
});

test("dropdown contains every help section + bakes default lang into customId", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction();
  await factory.handleRaidHelpCommand(interaction);

  const row = interaction._calls.reply[0].components[0].toJSON();
  const select = row.components[0];
  assert.equal(select.custom_id, "raid-help:select:vi", "default lang is vi");
  const optionValues = select.options.map((o) => o.value).sort();
  assert.deepEqual(optionValues, [...EXPECTED_SECTION_KEYS].sort());
});

// /raid-help itself, and /raid-server, which only the application owner can
// run, so members get no help section for it.
const COMMANDS_WITHOUT_HELP = new Set(["raid-help", "raid-server"]);

test("every routed slash command except /raid-help and /raid-server has a help section", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction();
  await factory.handleRaidHelpCommand(interaction);

  const options = interaction._calls.reply[0].components[0].toJSON().components[0].options;
  const sectionKeys = new Set(options.map((o) => o.value));
  const missing = RAID_COMMAND_NAMES.filter((name) => !COMMANDS_WITHOUT_HELP.has(name) && !sectionKeys.has(name));
  assert.deepEqual(missing, []);
});

test("language=en option renders English overview + bakes en into dropdown customId", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction({ language: "en" });
  await factory.handleRaidHelpCommand(interaction);

  const reply = interaction._calls.reply[0];
  const embedJson = reply.embeds[0].toJSON();
  // Title carries lang code suffix.
  assert.match(embedJson.title, /\(EN\)/);
  // Description in English.
  assert.match(embedJson.description, /Lost Ark raid progress tracker/);
  assert.doesNotMatch(embedJson.description, /Bot quản lý/);
  // Dropdown customId carries lang.
  const select = reply.components[0].toJSON().components[0];
  assert.equal(select.custom_id, "raid-help:select:en");
});

test("language=vi (default) renders Vietnamese overview", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction({ language: "vi" });
  await factory.handleRaidHelpCommand(interaction);

  const embedJson = interaction._calls.reply[0].embeds[0].toJSON();
  assert.match(embedJson.title, /\(VI\)/);
  assert.match(embedJson.description, /Bot quản lý/);
  assert.doesNotMatch(embedJson.description, /Lost Ark raid progress tracker/);
});

test("invalid language value falls back to default vi", async () => {
  const factory = makeFactory();
  const interaction = makeReplyInteraction({ language: "fr" });
  await factory.handleRaidHelpCommand(interaction);

  const embedJson = interaction._calls.reply[0].embeds[0].toJSON();
  assert.match(embedJson.title, /\(VI\)/);
});

test("detail embed in English renders the English notes, not the Vietnamese ones", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-add-roster", { lang: "en" });
  await factory.handleRaidHelpSelect(interaction);

  const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
  assert.match(allFields, /fetches the full account/i);
  assert.doesNotMatch(allFields, /toàn bộ roster/);
});

test("detail embed in Vietnamese renders the Vietnamese notes, not the English ones", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-add-roster", { lang: "vi" });
  await factory.handleRaidHelpSelect(interaction);

  const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
  assert.match(allFields, /toàn bộ roster/);
  assert.doesNotMatch(allFields, /fetches the full account/i);
});

test("detail embed keeps the shared cap line in both languages", async () => {
  // Both locale packs carry the cap line with the singular "char" wording.
  const factory = makeFactory();

  const enInteraction = makeSelectInteraction("raid-add-roster", { lang: "en" });
  await factory.handleRaidHelpSelect(enInteraction);
  const enFields = getAllFieldValues(enInteraction._calls.update[0].embeds[0].toJSON());

  const viInteraction = makeSelectInteraction("raid-add-roster", { lang: "vi" });
  await factory.handleRaidHelpSelect(viInteraction);
  const viFields = getAllFieldValues(viInteraction._calls.update[0].embeds[0].toJSON());

  assert.match(enFields, /Cap 20 char\/roster/);
  assert.match(viFields, /Cap 20 char\/roster/);
});

test("detail embed in English uses 'No options' label for option-less sections", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-status", { lang: "en" });
  await factory.handleRaidHelpSelect(interaction);

  const optionsField = interaction._calls.update[0].embeds[0].toJSON().fields.find((f) => f.name === t("raid-help.fields.options", "en"));
  assert.match(optionsField.value, /No options/i);
});

test("detail embed in Vietnamese uses 'Không có options' label", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-status", { lang: "vi" });
  await factory.handleRaidHelpSelect(interaction);

  const optionsField = interaction._calls.update[0].embeds[0].toJSON().fields.find((f) => f.name === t("raid-help.fields.options", "vi"));
  assert.match(optionsField.value, /Không có options/i);
});

test("handleRaidHelpSelect: valid section key returns matching detail embed", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-add-roster");
  await factory.handleRaidHelpSelect(interaction);

  assert.equal(interaction._calls.update.length, 1);
  const embedJson = interaction._calls.update[0].embeds[0].toJSON();
  assert.match(embedJson.title, /raid-add-roster/);
  // Options field should mention the `name` arg (required for /raid-add-roster).
  const allFields = getAllFieldValues(embedJson);
  assert.match(allFields, /`name`/);
});

test("handleRaidHelpSelect: invalid section key falls back to overview", async () => {
  const factory = makeFactory();
  const interaction = makeSelectInteraction("nonexistent-key");
  await factory.handleRaidHelpSelect(interaction);

  const embedJson = interaction._calls.update[0].embeds[0].toJSON();
  // Overview title vs detail title: overview matches the bot-name title.
  assert.match(embedJson.title, /Raid Management Bot/i);
});

test("handleRaidHelpSelect: every known section key renders without throwing", async () => {
  // Smoke test: guards against a section missing a field
  // (label/icon/short/options/example/notes) that buildHelpDetailEmbed
  // reads at render time.
  const factory = makeFactory();
  for (const key of EXPECTED_SECTION_KEYS) {
    const interaction = makeSelectInteraction(key);
    await factory.handleRaidHelpSelect(interaction);
    const embedJson = interaction._calls.update[0].embeds[0].toJSON();
    assert.ok(embedJson.title, `section "${key}" must produce a non-empty title`);
    // Every detail embed has at least Options + Example + Notes fields.
    assert.ok(embedJson.fields.length >= 3, `section "${key}" expected ≥3 fields, got ${embedJson.fields.length}`);
  }
});

test("raid-help documents Solo text, raid-set, status totals, and raid-check visibility in every locale", async () => {
  const factory = makeFactory();
  for (const lang of ["vi", "en", "jp"]) {
    for (const section of ["raid-status", "raid-set", "raid-check", "raid-channel"]) {
      const interaction = makeSelectInteraction(section, { lang });
      await factory.handleRaidHelpSelect(interaction);
      const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
      assert.match(allFields, /solo/i, `${lang}/${section} should explain Solo behavior`);
    }
  }
});

test("raid-help documents multi-raid text and the Final alias in every locale", async () => {
  const factory = makeFactory();
  for (const lang of ["vi", "en", "jp"]) {
    const interaction = makeSelectInteraction("raid-channel", { lang });
    await factory.handleRaidHelpSelect(interaction);
    const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
    assert.match(allFields, /act4.*final/i, `${lang}/raid-channel should show multi-raid syntax`);
    assert.match(allFields, /kazeros\/kaz\/final/i, `${lang}/raid-channel should list Final alias`);
  }
});

test("detail embeds never show a raw raid-help key in any locale", async () => {
  const factory = makeFactory();
  for (const lang of ["vi", "en", "jp"]) {
    for (const key of EXPECTED_SECTION_KEYS) {
      const interaction = makeSelectInteraction(key, { lang });
      await factory.handleRaidHelpSelect(interaction);
      const rendered = JSON.stringify(interaction._calls.update[0].embeds[0].toJSON());
      assert.doesNotMatch(rendered, /raid-help\.sections\./, `${lang}/${key}`);
    }
  }
});

test("detail embed: every field value stays within Discord's 1024-char limit", async () => {
  // Regression guard against an overlong notes string crashing render.
  // addChunkedHelpField is supposed to chunk; this asserts that
  // contract holds across every section's actual content.
  const factory = makeFactory();
  for (const key of EXPECTED_SECTION_KEYS) {
    const interaction = makeSelectInteraction(key);
    await factory.handleRaidHelpSelect(interaction);
    const embedJson = interaction._calls.update[0].embeds[0].toJSON();
    for (const field of embedJson.fields) {
      assert.ok(
        field.value.length <= 1024,
        `section "${key}" field "${field.name}" exceeds 1024 chars (${field.value.length})`
      );
    }
  }
});

test("detail embed: required-option marker (✅) renders for required args", async () => {
  // /raid-add-roster's `name` option is required; the detail embed should
  // surface that with a ✅ marker so users see at-a-glance which args
  // are mandatory.
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-add-roster");
  await factory.handleRaidHelpSelect(interaction);

  const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
  assert.match(allFields, /✅ `name`/);
});

test("detail embed: optional-option marker (⚪) renders for optional args", async () => {
  // /raid-add-roster's `target` option is optional → ⚪ marker.
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-add-roster");
  await factory.handleRaidHelpSelect(interaction);

  const allFields = getAllFieldValues(interaction._calls.update[0].embeds[0].toJSON());
  assert.match(allFields, /⚪ `target`/);
});

test("detail embed: 'Không có options' surfaces when section has empty options array (default lang)", async () => {
  // /raid-status has no options. Detail embed shouldn't render an
  // empty Options field: must surface the explicit notice instead.
  // Default lang is vi → "Không có options". The English equivalent
  // ("No options") has its own dedicated test below.
  const factory = makeFactory();
  const interaction = makeSelectInteraction("raid-status");
  await factory.handleRaidHelpSelect(interaction);

  const embedJson = interaction._calls.update[0].embeds[0].toJSON();
  const optionsField = embedJson.fields.find((f) => f.name === "Options");
  assert.ok(optionsField, "should still have an Options field even when empty");
  assert.match(optionsField.value, /Không có options/i);
});

test("dropdown options carry section icons as emoji + truncated descriptions ≤100 chars", async () => {
  // Discord StringSelectMenu option description has a 100-char limit.
  // raid-help builds options with `sectionShort(key, lang).slice(0, 100)`;
  // verify that and that emoji are passed through.
  const factory = makeFactory();
  const interaction = makeReplyInteraction();
  await factory.handleRaidHelpCommand(interaction);

  const row = interaction._calls.reply[0].components[0].toJSON();
  const options = row.components[0].options;
  for (const opt of options) {
    assert.ok(opt.description.length <= 100, `option "${opt.value}" description over 100 chars`);
    assert.ok(opt.emoji, `option "${opt.value}" should carry an emoji`);
  }
});

/**
 * Flatten a command definition into its subcommand names and, per leaf
 * option name, the required flag of every occurrence.
 * @param {{options?: object[]}} definition - command definition JSON
 * @returns {{subcommands: string[], leaves: Map<string, boolean[]>}} subcommand names and leaf required flags
 */
function describeDefinition(definition) {
  const subcommands = [];
  const leaves = new Map();
  const walk = (options = []) => {
    for (const option of options) {
      if (
        option.type === ApplicationCommandOptionType.Subcommand ||
        option.type === ApplicationCommandOptionType.SubcommandGroup
      ) {
        subcommands.push(option.name);
        walk(option.options);
      } else {
        leaves.set(option.name, [...(leaves.get(option.name) || []), Boolean(option.required)]);
      }
    }
  };
  walk(definition.options);
  return { subcommands, leaves };
}

test("every option of a command definition is listed in its raid-help section with the same required flag", () => {
  const definitions = new Map(
    createRaidCommandDefinitions({ announcementTypeKeys, announcementTypeEntry })
      .map((definition) => definition.toJSON())
      .map((definition) => [definition.name, definition])
  );
  const problems = [];
  for (const [key, meta] of Object.entries(SECTION_META)) {
    if (key === "getting-started") continue;
    const definition = definitions.get(key);
    assert.ok(definition, `section "${key}" has no command definition`);
    const { subcommands, leaves } = describeDefinition(definition);

    // A composite entry such as "grant target:<user>" documents a subcommand
    // and its options in one line, so each whitespace-separated token names
    // one of them. Only a plain entry carries a flag of its own; a composite
    // entry's flag describes its subcommand line (whether the line is
    // optional), not the option. So an option named only inside a composite
    // entry ("action" in "config action:<x>", "target" in "revoke
    // target:<user>") is checked for being listed but not for its required
    // flag, and a "subcommand" entry accepts any subcommand name of its section.
    const listed = new Set();
    const plainFlags = new Map();
    for (const entry of meta.options) {
      for (const token of entry.name.split(/\s+/)) listed.add(token.split(":")[0]);
      if (/^[\w-]+$/.test(entry.name)) plainFlags.set(entry.name, entry.required);
    }

    // The subcommand names of a flat section may collapse into one "subcommand" entry.
    for (const name of subcommands) {
      if (!listed.has(name) && !listed.has("subcommand")) {
        problems.push(`${key}: subcommand "${name}" is not listed`);
      }
    }
    for (const [name, flags] of leaves) {
      if (!listed.has(name)) {
        problems.push(`${key}: option "${name}" is not listed`);
        continue;
      }
      // An option shared by several subcommands is required only when every
      // subcommand that carries it requires it.
      const required = flags.every(Boolean);
      if (plainFlags.has(name) && plainFlags.get(name) !== required) {
        problems.push(`${key}: option "${name}" is required=${required} in the definition but listed required=${plainFlags.get(name)}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("every raid-help option has a description in en, vi and jp", () => {
  const missing = [];
  for (const [key, meta] of Object.entries(SECTION_META)) {
    for (const [lang, pack] of Object.entries(TRANSLATIONS)) {
      const descriptions = pack["raid-help"].sections[key].optionDescriptions || {};
      for (const { name } of meta.options) {
        if (typeof descriptions[name] !== "string" || descriptions[name].trim() === "") {
          missing.push(`${lang}/${key}: ${name}`);
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("detail and overview labels follow the viewer language", async () => {
  const factory = makeFactory();
  const detail = makeSelectInteraction("raid-add-roster", { lang: "jp" });
  await factory.handleRaidHelpSelect(detail);
  const names = detail._calls.update[0].embeds[0].toJSON().fields.map((field) => field.name);
  for (const key of ["options", "example", "notes"]) {
    assert.ok(names.includes(t(`raid-help.fields.${key}`, "jp")), `${key}: ${names.join(" | ")}`);
  }
  assert.equal(names.some((name) => ["Options", "Example", "Notes"].includes(name)), false);

  const overview = makeReplyInteraction({ language: "vi" });
  await factory.handleRaidHelpCommand(overview);
  const title = overview._calls.reply[0].embeds[0].toJSON().title;
  assert.ok(title.includes(t("raid-help.overview.title", "vi")), title);
});
