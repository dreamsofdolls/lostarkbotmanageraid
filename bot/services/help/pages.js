"use strict";

/**
 * services/help/pages.js
 * The /raid-help pages and the menu that opens them. The raid channel board
 * offers the same pages, so each thing is explained in one place. This file
 * holds what no language changes: order, icons, command names, who a page is
 * for. The text is `raid-help.*` in the locale files; test/raid-help.test.js
 * holds its length.
 */

const { ActionRowBuilder, EmbedBuilder, StringSelectMenuBuilder } = require("discord.js");
const { getHelpIcon, withHelpIcon } = require("../../models/HelpIcon");
const { difficultyTag } = require("../../models/RaidLogEmoji");
const { UI } = require("../../utils/raid/common/shared");
const { t } = require("../i18n");

const HELP_COLOR = 0xffb454;

// A page without `command` takes its name from the locale files.
const HELP_PAGES = Object.freeze({
  start: { icon: "start" },
  post: { icon: "post" },
  voice: { icon: "bell" },
  status: { icon: "status", command: "/raid-status" },
  set: { icon: "set", command: "/raid-set" },
  auto: { icon: "auto", command: "/raid-auto-manage" },
  task: { icon: "task", command: "/raid-task" },
  log: { icon: "log", command: "/raid-log" },
  auction: { icon: "auction", command: "/raid-auction" },
  rosteradd: { icon: "rosteradd", command: "/raid-add-roster" },
  rosteredit: { icon: "rosteredit", command: "/raid-edit-roster" },
  gold: { icon: "gold", command: "/raid-gold-earner" },
  remove: { icon: "remove", command: "/raid-remove-roster" },
  guild: { icon: "guild", command: "/raid-check", audience: "manager" },
  share: { icon: "share", command: "/raid-share", audience: "sharing" },
  channel: { icon: "channel", command: "/raid-channel", audience: "admin" },
  announce: { icon: "announce", command: "/raid-announce", audience: "admin" },
});

const HELP_GROUPS = Object.freeze({
  start: ["start", "post", "voice"],
  daily: ["status", "set", "auto", "task", "log", "auction"],
  roster: ["rosteradd", "rosteredit", "gold", "remove"],
  manage: ["guild", "share", "channel", "announce"],
});

const HOME = "home";

const pageName = (key, lang) => HELP_PAGES[key].command || t(`raid-help.pages.${key}.name`, lang);
const asListLine = (line) => (/^\d+\. /.test(line) ? line : `- ${line}`);

/**
 * The pictures a text can name: raid progress icons and difficulty tags. The
 * tags are uploaded at startup, so they are read at render time.
 * @returns {Record<string, string>}
 */
function pictureVars() {
  const { done, partial, pending, lock } = UI.icons;
  const tags = ["Solo", "Normal", "Hard", "Nightmare"].map((mode) => [mode.toLowerCase(), difficultyTag(mode)]);
  return { done, partial, pending, lock, ...Object.fromEntries(tags) };
}

function buildHome(lang) {
  return new EmbedBuilder()
    .setColor(HELP_COLOR)
    .setTitle(withHelpIcon(HOME, t("raid-help.home.title", lang)))
    .setDescription(t("raid-help.home.lead", lang))
    .addFields(Object.entries(HELP_GROUPS).map(([group, pages]) => ({
      name: t(`raid-help.groups.${group}`, lang),
      value: pages
        .map((key) => withHelpIcon(HELP_PAGES[key].icon, `**${pageName(key, lang)}** ${t(`raid-help.pages.${key}.brief`, lang)}`))
        .join("\n"),
    })))
    .setFooter({ text: t("raid-help.home.footer", lang) });
}

function buildPage(key, lang) {
  const { icon, audience } = HELP_PAGES[key];
  const { sample, know } = t(`raid-help.pages.${key}`, lang);
  const pictures = pictureVars();
  const parts = [
    audience && `-# ${t(`raid-help.audience.${audience}`, lang)}`,
    t(`raid-help.pages.${key}.lead`, lang, pictures),
    sample && `\`\`\`\n${sample}\n\`\`\``,
    ...t(`raid-help.pages.${key}.lines`, lang, pictures).map(asListLine),
    know && `-# ${know}`,
  ];
  return new EmbedBuilder()
    .setColor(HELP_COLOR)
    .setTitle(withHelpIcon(icon, pageName(key, lang)))
    .setDescription(parts.filter(Boolean).join("\n"));
}

/**
 * The card of one help page.
 * @param {string|undefined} key a HELP_PAGES key; anything else gives the first page
 * @param {string} lang
 * @returns {EmbedBuilder}
 */
function buildHelpEmbed(key, lang) {
  return Object.hasOwn(HELP_PAGES, key) ? buildPage(key, lang) : buildHome(lang);
}

/**
 * A menu of help pages.
 * @param {object} menu
 * @param {string} menu.customId
 * @param {string} menu.placeholder
 * @param {string[]} menu.pages HELP_PAGES keys
 * @param {string} menu.lang
 * @param {object[]} [menu.first] options before the pages
 * @returns {ActionRowBuilder}
 */
function buildPageMenu({ customId, placeholder, pages, lang, first = [] }) {
  const options = pages.map((key) => ({
    value: key,
    label: pageName(key, lang),
    description: t(`raid-help.pages.${key}.brief`, lang),
    emoji: getHelpIcon(HELP_PAGES[key].icon) || undefined,
  }));
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions([...first, ...options])
  );
}

/**
 * The menu under every /raid-help card. The language travels in the custom
 * id, so a card opened with `language` stays in that language.
 * @param {string} lang
 * @returns {ActionRowBuilder}
 */
function buildHelpMenu(lang) {
  return buildPageMenu({
    customId: `raid-help:select:${lang}`,
    placeholder: t("raid-help.menu.placeholder", lang),
    pages: Object.values(HELP_GROUPS).flat(),
    lang,
    first: [{
      value: HOME,
      label: t("raid-help.home.title", lang),
      description: t("raid-help.menu.homeBrief", lang),
      emoji: getHelpIcon(HOME) || undefined,
    }],
  });
}

module.exports = { HELP_COLOR, HELP_PAGES, buildHelpEmbed, buildHelpMenu, buildPageMenu, pictureVars };
