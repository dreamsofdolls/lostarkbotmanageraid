"use strict";

/**
 * bot/handlers/raid/log/recent-view.js
 * "Log gần đây": the newest public logs across the caller's saved roster,
 * as raid runs that name their character.
 */

const { t } = require("../../../services/i18n");
const { MAX_RECENT_CHARACTERS } = require("../../../services/raid-log/recent");
const { hasDealerLogs } = require("../../../services/raid-log/runs");
const { cardMessage, buildPageRow } = require("./controls");
const { modeName, runField, pageOfRuns } = require("./run-fields");

const MAX_PRIVATE_NAMES = 10;

// The first MAX_PRIVATE_NAMES names, then "+N" for the rest.
function privateNames(names) {
  const shown = names.slice(0, MAX_PRIVATE_NAMES).join(", ");
  const rest = names.length - MAX_PRIVATE_NAMES;
  return rest > 0 ? `${shown} +${rest}` : shown;
}

// What the list covers: its size, the limits it hit, and the characters without Public Log.
function coverageLine(recent, lang) {
  const parts = [
    recent.entries.length && t("raid-log.recent.summary", lang, { logs: recent.entries.length, characters: recent.characters }),
    recent.capped && t("raid-log.recent.capped", lang, { count: MAX_RECENT_CHARACTERS }),
    recent.timedOut && t("raid-log.recent.timedOut", lang),
    recent.private.length && t("raid-log.recent.private", lang, { names: privateNames(recent.private) }),
  ].filter(Boolean);
  return parts.length ? `-# ${parts.join(" · ")}` : "";
}

const recentCard = (EmbedBuilder, UI, lang, description) => new EmbedBuilder().setColor(UI.colors.neutral)
  .setTitle(`🕘 ${t("raid-log.recent.title", lang)}`).setDescription(description);

/**
 * @param {object} state picker or recent session
 * @param {number} count characters the load asks Bible about
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload with no controls
 */
function buildRecentLoading(state, count, { EmbedBuilder, UI }) {
  const description = `${t("raid-log.recent.loading", state.lang, { count })}\n-# ${t("raid-log.recent.loadingHint", state.lang)}`;
  return cardMessage(recentCard(EmbedBuilder, UI, state.lang, description));
}

/**
 * @param {object} state session in the recent stage: `recent` from the recent service, `runPage` and `bracketed`
 * @param {{ EmbedBuilder: Function, UI: object }} builders
 * @returns {object} message payload
 */
function buildRecentView(state, { EmbedBuilder, UI }) {
  const { recent, bracketed, lang } = state;
  const { runs, pages, footer } = pageOfRuns(recent.entries, state.runPage, lang);
  const description = [!runs.length && t("raid-log.recent.empty", lang), coverageLine(recent, lang)].filter(Boolean).join("\n");
  const card = recentCard(EmbedBuilder, UI, lang, description).addFields(runs.map(run => runField(run, state, true)));
  if (runs.length) card.setFooter(footer);
  return cardMessage(card, [buildPageRow(state, pages, hasDealerLogs(recent.entries) ? modeName(bracketed) : null)]);
}

module.exports = { buildRecentLoading, buildRecentView };
