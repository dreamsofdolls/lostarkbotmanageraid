"use strict";

/**
 * bot/handlers/raid/log/picker.js
 * The /raid-log opening card: search by name, or a menu of the caller's own
 * saved characters, and the search box.
 */

const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle,
} = require("discord.js");
const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { parseCustomEmoji } = require("../../../utils/discord/emoji");
const { truncateSelectText } = require("../../../utils/discord/select-options");
const { normalizeCharacterName } = require("../../../services/raid-log/source");
const { getCharacterName, getCharacterClass } = require("../../../utils/raid/common/shared");
const { cardMessage, raidLogCustomId, pagedChoices, PAGE_SIZE } = require("./controls");

/**
 * @param {object[]} [accounts] the caller's saved accounts
 * @returns {object[]} one choice per named character; `value` is its index, `key` survives roster reordering
 */
function rosterChoices(accounts = []) {
  return accounts.flatMap(account => (account.characters || []).flatMap(character => {
    const name = getCharacterName(character);
    if (!name) return [];
    return [{
      name, key: JSON.stringify([account.accountName, normalizeCharacterName(name)]),
      roster: account.accountName, className: getCharacterClass(character), itemLevel: character.itemLevel,
    }];
  })).map((choice, index) => ({ ...choice, value: String(index) }));
}

// The roster menu's options on the current page.
function pickerOptions(state) {
  const options = state.choices.map(choice => {
    const emoji = parseCustomEmoji(getClassEmoji(choice.className));
    return {
      label: truncateSelectText(choice.name, 100), value: choice.value,
      description: truncateSelectText(t("raid-log.picker.rosterOption", state.lang, { roster: choice.roster, itemLevel: choice.itemLevel }), 100),
      ...(emoji ? { emoji } : {}),
    };
  });
  return pagedChoices(options, state.page, state.lang);
}

/**
 * @param {object} state picker session
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload
 */
function buildLogPicker(state, { EmbedBuilder, UI }) {
  const id = action => raidLogCustomId(state, action);
  const key = state.rosterUnavailable ? "unavailable" : state.choices.length ? "withRoster" : "withoutRoster";
  const card = new EmbedBuilder().setColor(UI.colors.neutral).setTitle(`📜 ${t("raid-log.picker.title", state.lang)}`)
    .setDescription(t(`raid-log.picker.${key}`, state.lang)).setFooter({ text: t("raid-log.picker.hint", state.lang) });
  const search = new ButtonBuilder().setCustomId(id("search")).setEmoji("🔎")
    .setLabel(t("raid-log.picker.search", state.lang)).setStyle(ButtonStyle.Primary);
  // Without saved characters the description names the only way in.
  if (!state.choices.length) return cardMessage(card, [new ActionRowBuilder().addComponents(search)]);

  const way = (emoji, name) => ({
    name: `${emoji} ${t(`raid-log.picker.${name}`, state.lang)}`,
    value: t(`raid-log.picker.${name}Hint`, state.lang, { count: state.choices.length }), inline: true,
  });
  card.addFields(way("🔎", "search"), way("👤", "roster"), way("🕘", "recent"));
  const recent = new ButtonBuilder().setCustomId(id("recent_open")).setEmoji("🕘")
    .setLabel(t("raid-log.picker.recent", state.lang)).setStyle(ButtonStyle.Secondary);
  const pages = Math.ceil(state.choices.length / PAGE_SIZE);
  const roster = new StringSelectMenuBuilder().setCustomId(id("character"))
    .setPlaceholder(pages > 1 ? t("raid-log.picker.selectPage", state.lang, { page: state.page + 1, pages }) : t("raid-log.picker.select", state.lang))
    .addOptions(pickerOptions(state));
  return cardMessage(card, [new ActionRowBuilder().addComponents(search, recent), new ActionRowBuilder().addComponents(roster)]);
}

/**
 * @param {object} state picker session
 * @returns {ModalBuilder}
 */
function buildLogSearchModal(state) {
  return new ModalBuilder().setCustomId(raidLogCustomId(state, "submit"))
    .setTitle(t("raid-log.picker.modalTitle", state.lang)).addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId("character").setLabel(t("raid-log.picker.name", state.lang))
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(64)),
    );
}

module.exports = { rosterChoices, buildLogPicker, buildLogSearchModal };
