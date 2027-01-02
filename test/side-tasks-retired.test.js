"use strict";

// Side tasks are out of reach: no command, menu entry, help page or text leads
// to them. What members saved stays in their documents.

process.env.RAID_MANAGER_ID = process.env.RAID_MANAGER_ID || "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ActionRowBuilder, StringSelectMenuBuilder } = require("discord.js");

const { commands } = require("../bot/commands");
const { createViewToggleRow } = require("../bot/handlers/raid-status/task/task-ui/view-row");
const { HELP_PAGES } = require("../bot/services/help/pages");
const { t } = require("../bot/services/i18n");

test("no command, view or help page leads to side tasks", () => {
  const names = commands.map((command) => command.toJSON().name);
  assert.ok(names.includes("raid-status") && !names.includes("raid-task"));
  assert.ok(!Object.hasOwn(HELP_PAGES, "task"));

  for (const lang of ["vi", "en", "jp"]) {
    const row = createViewToggleRow({ ActionRowBuilder, StringSelectMenuBuilder, lang, getCurrentView: () => "raid", t })(false);
    assert.deepEqual(row.toJSON().components[0].options.map(({ value }) => value), ["raid", "gold", "sync"]);
  }
});

test("help, share and auto-sync texts do not send anybody to side tasks", () => {
  for (const lang of ["vi", "en", "jp"]) {
    const locale = require(`../bot/locales/${lang}`);
    for (const area of ["raid-help", "share", "raid-auto-manage"]) {
      assert.doesNotMatch(JSON.stringify(locale[area]), /raid-task|\btasks?\b|タスク/i, `${lang} ${area}`);
    }
  }
});
