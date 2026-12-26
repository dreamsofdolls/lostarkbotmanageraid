"use strict";

/**
 * bot/handlers/raid/log/list-view.js
 * One character's public logs: class, best score per raid and the raid runs,
 * with a menu that filters by raid and loads older logs.
 */

const { ActionRowBuilder, StringSelectMenuBuilder } = require("discord.js");
const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { parseCustomEmoji } = require("../../../utils/discord/emoji");
const { truncateSelectText } = require("../../../utils/discord/select-options");
const { parseTier } = require("../../../services/raid-log/parse-tiers");
const { summarizeRaids } = require("../../../services/raid-log/runs");
const { formatPercent, formatWhen } = require("../../../services/raid-log/format");
const { raidLogCustomId, pagedChoices, buildPageRow } = require("./controls");
const { scoreBar, runField, pageOfRuns } = require("./run-fields");

// The raid menu keeps room for "every raid" and "load older" beside previous and next.
const RAID_PAGE_SIZE = 21;
const BEST_RAIDS = 5;
const BEST_BAR_CELLS = 4;

function profileText({ className }, { spec, itemLevel, combatPower }, lang) {
  const heading = [className && [getClassEmoji(className), `**${className}**`].filter(Boolean).join(" "), spec].filter(Boolean).join(" · ");
  const detail = [
    itemLevel !== null && Math.floor(itemLevel),
    combatPower !== null && `CP ${Math.floor(combatPower)}`,
    t("raid-log.list.server", lang),
  ].filter(Boolean).join(" · ");
  return [heading, `-# ${detail}`].filter(Boolean).join("\n");
}

function bestLine({ raidLabel, best }) {
  return `${scoreBar(best.percent, BEST_BAR_CELLS)} **${best.percent}** ${raidLabel}${best.normalized ? " (Normalized)" : ""}`;
}

function raidMenu(state, raids) {
  const { catalog, raidKey: chosen, lang } = state;
  const options = raids.map(({ raidKey, raidLabel, count, latest, best }) => ({
    label: truncateSelectText(t("raid-log.list.raidOption", lang, { raid: raidLabel, count, best: formatPercent(best.percent) }), 100),
    value: raidKey, emoji: { name: parseTier(best.percent).emoji }, default: raidKey === chosen,
    description: t("raid-log.list.raidOptionDetail", lang, { when: formatWhen(latest) }),
  }));
  const older = { label: t("raid-log.list.loadMore", lang), value: "__more", emoji: { name: "⏬" }, description: t("raid-log.list.loadMoreDetail", lang) };
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(raidLogCustomId(state, "raid"))
    .setPlaceholder(t("raid-log.list.raidPlaceholder", lang)).addOptions([
      { label: t("raid-log.list.allRaids", lang, { count: catalog.logs.length }), value: "__all", emoji: { name: "⚔️" }, default: chosen === null },
      ...pagedChoices(options, state.raidPage, lang, RAID_PAGE_SIZE),
      ...(catalog.hasMore ? [older] : []),
    ]));
}

/**
 * @param {object} state session in the list stage: `catalog`, `raidKey` (null for every raid), `raidPage`, `runPage`
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload
 */
function buildListView(state, { EmbedBuilder, UI }) {
  const { catalog: { profile, logs }, raidKey, lang } = state;
  const raids = summarizeRaids(logs);
  const bests = raids.filter(raid => raid.best.percent !== null).sort((a, b) => b.best.percent - a.best.percent).slice(0, BEST_RAIDS);
  const { runs, pages, footer } = pageOfRuns(raidKey === null ? logs : logs.filter(entry => entry.raidKey === raidKey), state.runPage, lang);
  const icon = parseCustomEmoji(getClassEmoji(profile.className));
  const card = new EmbedBuilder().setColor(parseTier(bests[0]?.best.percent).color ?? UI.colors.neutral)
    .setTitle(`📜 ${t("raid-log.list.title", lang, { character: profile.name })}`)
    .setDescription(profileText(profile, logs[0], lang))
    .addFields(
      ...(bests.length ? [{ name: `🏆 ${t("raid-log.list.best", lang, { count: logs.length })}`, value: bests.map(bestLine).join("\n") }] : []),
      ...runs.map(run => runField(run, lang)),
    ).setFooter(footer);
  if (icon) card.setThumbnail(`https://cdn.discordapp.com/emojis/${icon.id}.png`);
  return { content: null, embeds: [card], components: [buildPageRow(state, pages), raidMenu(state, raids)], allowedMentions: { parse: [] } };
}

module.exports = { buildListView };
