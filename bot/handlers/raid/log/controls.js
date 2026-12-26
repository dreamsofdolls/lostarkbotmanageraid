"use strict";

/**
 * bot/handlers/raid/log/controls.js
 * The message shape, buttons and menu pieces shared by the /raid-log cards.
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { t } = require("../../../services/i18n");
const { RAID_LOG_EMOJI_MAP } = require("../../../models/RaidLogEmoji");
const { parseCustomEmoji } = require("../../../utils/discord/emoji");

// Menus hold 25 options: a page leaves room for previous and next.
const PAGE_SIZE = 22;
// The page offset of each previous/next entry pagedChoices adds.
const PAGE_STEPS = new Map([["__prev", -1], ["__next", 1]]);
// The raid menu's entries that are not a raid.
const ALL_RAIDS = "__all";
const OLDER_LOGS = "__more";

/**
 * @param {import("discord.js").EmbedBuilder} card
 * @param {ActionRowBuilder[]} [components]
 * @returns {object} the message that replaces the one on screen; names on a card notify nobody
 */
function cardMessage(card, components = []) {
  return { content: null, embeds: [card], components, allowedMentions: { parse: [] } };
}

/**
 * @param {{ id: string, revision: number }} state panel session
 * @param {string} action
 * @returns {string} the custom id the component router hands back to /raid-log
 */
function raidLogCustomId(state, action) {
  return `raid-log:${state.id}:${state.revision}:${action}`;
}

/**
 * @param {string} name icon file without its extension, such as "ui_refresh"
 * @param {string} fallback emoji that stands in until the icon is uploaded
 * @returns {{ name: string, id?: string }} emoji of a button or a menu entry
 */
function controlIcon(name, fallback) {
  return parseCustomEmoji(RAID_LOG_EMOJI_MAP[name]) ?? { name: fallback };
}

/**
 * @param {object[]} choices menu options
 * @param {number} page zero-based page
 * @param {string} lang
 * @param {number} [size]
 * @returns {object[]} the page's options followed by previous/next entries
 */
function pagedChoices(choices, page, lang, size = PAGE_SIZE) {
  const shown = choices.slice(page * size, (page + 1) * size);
  if (page > 0) shown.push({ label: t("common.pagination.previous", lang), value: "__prev" });
  if ((page + 1) * size < choices.length) shown.push({ label: t("common.pagination.next", lang), value: "__next" });
  return shown;
}

/**
 * @param {object} state session on a card with runs
 * @param {number} pages how many pages the card has
 * @param {string|null} mode the score mode the card shows, or null where it changes nothing
 * @returns {ActionRowBuilder} back to the picker, previous and next page, refresh, and the mode switch
 */
function buildPageRow(state, pages, mode) {
  const button = (action, icon, fallback) => new ButtonBuilder().setCustomId(raidLogCustomId(state, action))
    .setEmoji(controlIcon(icon, fallback)).setStyle(ButtonStyle.Secondary);
  return new ActionRowBuilder().addComponents(
    button("picker", "ui_back", "↩️").setLabel(t("raid-log.card.back", state.lang)),
    button("prev", "ui_prev", "◀️").setDisabled(state.runPage === 0),
    button("next", "ui_next", "▶️").setDisabled(state.runPage >= pages - 1),
    button("refresh", "ui_refresh", "🔄").setLabel(t("raid-log.card.refresh", state.lang)),
    ...(mode ? [button("mode", "ui_mode", "🔀").setLabel(mode)] : []),
  );
}

/**
 * A card's controls while a request runs: every control is disabled, and the
 * menu that was used shows the picked option instead of its placeholder.
 * @param {ActionRowBuilder[]} rows the card's controls
 * @param {{customId: string, values?: string[]}} interaction the click being handled
 * @returns {ActionRowBuilder[]} the waiting controls
 */
function buildWaitingComponents(rows, { customId, values = [] }) {
  const picked = new Set(values);
  return rows.map(row => {
    const json = row.toJSON();
    return new ActionRowBuilder({
      ...json,
      components: json.components.map(component => ({
        ...component,
        disabled: true,
        ...(component.custom_id === customId && component.options
          ? { options: component.options.map(option => ({ ...option, default: picked.has(option.value) })) }
          : {}),
      })),
    });
  });
}

module.exports = {
  PAGE_SIZE, PAGE_STEPS, ALL_RAIDS, OLDER_LOGS, cardMessage, raidLogCustomId, controlIcon, pagedChoices, buildPageRow, buildWaitingComponents,
};
