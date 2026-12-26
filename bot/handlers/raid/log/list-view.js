"use strict";

/**
 * bot/handlers/raid/log/list-view.js
 * One character's public logs: class, best score per raid and the raid runs,
 * with a menu that filters by raid and loads older logs.
 */

const { ActionRowBuilder, StringSelectMenuBuilder } = require("discord.js");
const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { getSpecEmoji, difficultyTag } = require("../../../models/RaidLogEmoji");
const { customEmojiUrl } = require("../../../utils/discord/emoji");
const { truncateSelectText } = require("../../../utils/discord/select-options");
const { parseTier } = require("../../../services/raid-log/parse-tiers");
const { hasDealerLogs, summarizeRaids } = require("../../../services/raid-log/runs");
const { formatAge } = require("../../../services/raid-log/format");
const { ALL_RAIDS, OLDER_LOGS, cardMessage, raidLogCustomId, controlIcon, pagedChoices, buildPageRow } = require("./controls");
const { modeName, scoreText, gateLink, runField, pageOfRuns } = require("./run-fields");

// The raid menu keeps room for "every raid" and "load older" beside previous and next.
const RAID_PAGE_SIZE = 21;
const BEST_RAIDS = 5;

function profileText({ className }, { spec, itemLevel, combatPower }, lang) {
  const heading = [className && `${getClassEmoji(className)} **${className}**`.trim(), `${getSpecEmoji(spec)} ${spec}`.trim()].filter(Boolean).join(" · ");
  const detail = [
    itemLevel !== null && Math.floor(itemLevel),
    combatPower !== null && `CP ${Math.floor(combatPower)}`,
    t("raid-log.list.server", lang),
  ].filter(Boolean).join(" · ");
  return [heading, `-# ${detail}`].filter(Boolean).join("\n");
}

// The best log of each raid, one line each. It sits in the description, because five lines can pass a field's 1024 characters.
function bestText(bests, lang) {
  if (!bests.length) return "";
  const line = best => [scoreText(best), `**${best.entry.raidLabel}**`, difficultyTag(best.entry.difficulty), gateLink(best.entry)].filter(Boolean).join(" ");
  const title = [`🏆 ${t("raid-log.list.best", lang)}`, bests.some(({ support }) => support) && "perf / uptime"].filter(Boolean).join(" · ");
  return [`\n\n**${title}**`, ...bests.map(line)].join("\n");
}

function raidMenu(state, raids) {
  const { catalog, raidKey: chosen, lang } = state;
  const options = raids.map(({ raidKey, raidLabel, count, latest, best }) => ({
    label: truncateSelectText(raidLabel, 100), value: raidKey, default: raidKey === chosen,
    emoji: controlIcon(best ? `score${best.percent}` : "ui_none", parseTier(best?.percent).emoji),
    description: [
      !best && t("raid-log.list.noScore", lang),
      best?.support && `🛡️ uptime ${best.uptime ?? "-"}`,
      `📜 ${t("raid-log.list.raidLogs", lang, { count })}`,
      `🕘 ${formatAge(latest, lang)}`,
    ].filter(Boolean).join(" · "),
  }));
  const older = { label: t("raid-log.list.loadMore", lang), value: OLDER_LOGS, emoji: controlIcon("ui_older", "⏬"), description: t("raid-log.list.loadMoreDetail", lang) };
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(raidLogCustomId(state, "raid"))
    .setPlaceholder(t("raid-log.list.raidPlaceholder", lang)).addOptions([
      { label: t("raid-log.list.allRaids", lang, { count: catalog.logs.length }), value: ALL_RAIDS, emoji: controlIcon("ui_all", "⚔️"), default: chosen === null },
      ...pagedChoices(options, state.raidPage, lang, RAID_PAGE_SIZE),
      ...(catalog.hasMore ? [older] : []),
    ]));
}

/**
 * @param {object} state session in the list stage: `catalog`, `raidKey` (null for every raid), `raidPage`, `runPage`, `bracketed`
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload
 */
function buildListView(state, { EmbedBuilder, UI }) {
  const { catalog: { profile, logs }, raidKey, bracketed, lang } = state;
  const raids = summarizeRaids(logs, bracketed);
  const bests = raids.map(({ best }) => best).filter(Boolean).sort((a, b) => b.percent - a.percent).slice(0, BEST_RAIDS);
  const mode = hasDealerLogs(logs) ? modeName(bracketed) : null;
  const { runs, pages, footer } = pageOfRuns(raidKey === null ? logs : logs.filter(entry => entry.raidKey === raidKey), state.runPage, lang);
  const card = new EmbedBuilder().setColor(parseTier(bests[0]?.percent).color ?? UI.colors.neutral)
    .setTitle(`📜 ${t("raid-log.list.title", lang, { character: profile.name })}`)
    .setDescription(profileText(profile, logs[0], lang) + bestText(bests, lang))
    .setThumbnail(customEmojiUrl(getClassEmoji(profile.className)))
    .addFields(runs.map(run => runField(run, state)))
    .setFooter(footer);
  return cardMessage(card, [buildPageRow(state, pages, mode), raidMenu(state, raids)]);
}

module.exports = { buildListView };
