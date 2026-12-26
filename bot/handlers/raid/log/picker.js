"use strict";

/**
 * bot/handlers/raid/log/picker.js
 * The /raid-log opening card: the caller's rosters as class icons, a menu of
 * their characters, the search by name, and the card while a character loads.
 */

const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle,
} = require("discord.js");
const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { getArtistEmoji } = require("../../../models/ArtistEmoji");
const { parseCustomEmoji, customEmojiUrl } = require("../../../utils/discord/emoji");
const { truncateSelectText } = require("../../../utils/discord/select-options");
const { normalizeCharacterName } = require("../../../services/raid-log/source");
const { getCharacterName, getCharacterClass } = require("../../../utils/raid/common/shared");
const { cardMessage, raidLogCustomId, controlIcon, pagedChoices, PAGE_SIZE } = require("./controls");

// An embed holds 6000 characters and a field 1024, and one class icon takes up to 52. More rosters
// or icons than this are counted instead of drawn.
const ROSTERS_SHOWN = 5;
const ICONS_SHOWN = 18;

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
      description: truncateSelectText(`👤 ${choice.roster} · ${choice.itemLevel}`, 100),
      ...(emoji ? { emoji } : {}),
    };
  });
  return pagedChoices(options, state.page, state.lang);
}

const pickerCard = ({ EmbedBuilder, UI }, lang, description) => new EmbedBuilder().setColor(UI.colors.neutral)
  .setTitle(`📜 ${t("raid-log.picker.title", lang)}`).setDescription(description)
  .setThumbnail(customEmojiUrl(getArtistEmoji("note"))).setFooter({ text: t("raid-log.picker.hint", lang) });

// One roster as its class icons, highest item level first, and the character at the top.
function rosterField([roster, characters], lang) {
  const ranked = characters.toSorted((a, b) => b.itemLevel - a.itemLevel);
  const icons = ranked.map(({ className }) => getClassEmoji(className)).filter(Boolean);
  const hidden = icons.length - ICONS_SHOWN;
  const strip = [...icons.slice(0, ICONS_SHOWN), ...(hidden > 0 ? [`+${hidden}`] : [])].join(" ");
  return { name: `👤 ${roster}`, value: [strip, `-# ${t("raid-log.picker.best", lang, ranked[0])}`].filter(Boolean).join("\n") };
}

/**
 * @param {object} state picker session
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload
 */
function buildLogPicker(state, builders) {
  const { choices, lang } = state;
  const id = action => raidLogCustomId(state, action);
  const search = new ButtonBuilder().setCustomId(id("search")).setEmoji(controlIcon("ui_search", "🔎"))
    .setLabel(t("raid-log.picker.search", lang)).setStyle(ButtonStyle.Primary);
  // Without saved characters the description names the only way in.
  if (!choices.length) {
    const description = t(`raid-log.picker.${state.rosterUnavailable ? "unavailable" : "withoutRoster"}`, lang);
    return cardMessage(pickerCard(builders, lang, description), [new ActionRowBuilder().addComponents(search)]);
  }

  const rosters = [...Map.groupBy(choices, ({ roster }) => roster)];
  const summary = [
    t("raid-log.picker.summary", lang, { count: choices.length, rosters: rosters.length }),
    rosters.length > ROSTERS_SHOWN && t("raid-log.picker.moreRosters", lang, { count: rosters.length - ROSTERS_SHOWN }),
  ].filter(Boolean).join(" · ");
  const card = pickerCard(builders, lang, `${t("raid-log.picker.withRoster", lang)}\n-# ${summary}`)
    .addFields(rosters.slice(0, ROSTERS_SHOWN).map(roster => rosterField(roster, lang)));
  const recent = new ButtonBuilder().setCustomId(id("recent_open")).setEmoji(controlIcon("clock", "🕘"))
    .setLabel(t("raid-log.picker.recent", lang)).setStyle(ButtonStyle.Secondary);
  const pages = Math.ceil(choices.length / PAGE_SIZE);
  const roster = new StringSelectMenuBuilder().setCustomId(id("character"))
    .setPlaceholder(pages > 1 ? t("raid-log.picker.selectPage", lang, { page: state.page + 1, pages }) : t("raid-log.picker.select", lang))
    .addOptions(pickerOptions(state));
  return cardMessage(card, [new ActionRowBuilder().addComponents(search, recent), new ActionRowBuilder().addComponents(roster)]);
}

/**
 * @param {object} state picker session
 * @param {string} name the character whose logs are on their way
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} the opening card's embed while Bible answers
 */
function buildOpeningCard({ lang }, name, builders) {
  return pickerCard(builders, lang, `${t("raid-log.picker.loading", lang, { name })}\n-# ${t("raid-log.waiting", lang)}`);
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

module.exports = { rosterChoices, buildLogPicker, buildOpeningCard, buildLogSearchModal };
