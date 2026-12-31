"use strict";

/**
 * bot/handlers/raid/log/run-fields.js
 * How the /raid-log cards draw logs: scores, the coloured bar, one embed
 * field per raid run, and the page of runs a card shows.
 */

const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { getRaidLogEmoji, difficultyTag } = require("../../../models/RaidLogEmoji");
const { parseTier } = require("../../../services/raid-log/parse-tiers");
const { isSupport, scoreLog, groupRuns } = require("../../../services/raid-log/runs");
const { formatCompact, percentOf, formatShare, formatClock, formatAge } = require("../../../services/raid-log/format");

// Bible's own names of its two score modes, by whether the mode is Bracketed.
const modeName = bracketed => (bracketed ? "Bracketed" : "Normalized");

// Four runs of two support logs reach about 3100 of an embed's 6000 characters.
const RUNS_PER_PAGE = 4;
const BAR_CELLS = 5;
// Bible lists a support's uptimes as Atk, Brand, Identity, Hyper; `at` is the place in that list.
// The label stands in for an icon that is not uploaded.
const UPTIMES = [
  { icon: "brand", label: "Brand", at: 1 }, { icon: "atk", label: "Atk", at: 0 },
  { icon: "identity", label: "Identity", at: 2 }, { icon: "hyper", label: "Hyper", at: 3 },
];

/**
 * A score as a bar of emoji cells in its tier's colour, filled by quarters of a cell.
 * @param {number|null} percent
 * @returns {string} the bar, or the tier's dot while a segment is not uploaded
 */
function scoreBar(percent) {
  const tier = parseTier(percent);
  const filled = percent === null ? 0 : Math.max(1, Math.round((percent / 100) * BAR_CELLS * 4));
  const icons = ["l", ...Array(BAR_CELLS - 2).fill("m"), "r"].map((position, index) => {
    const quarters = Math.min(4, Math.max(0, filled - index * 4));
    return getRaidLogEmoji(`bar${quarters ? tier.min : ""}${position}${quarters}`);
  });
  return icons.every(Boolean) ? icons.join("") : tier.emoji;
}

/**
 * @param {{ support: boolean, percent: number|null, uptime: number|null }} score from scoreLog
 * @returns {string} a dealer's score, or a support's performance and uptime: numbers in their tiers' colours, or bold
 *   while they are not uploaded
 */
function scoreText({ support, percent, uptime }) {
  const scores = support ? [percent, uptime] : [percent];
  return scores.map(score => getRaidLogEmoji(`score${score}`) || `**${score ?? "-"}**`).join(" / ");
}

/**
 * @param {object} entry catalog log
 * @returns {string} its gate, linked to the log on Bible
 */
const gateLink = ({ gate, url }) => `**[${gate || "Log"}](${url})**`;

// A dealer's damage per second, and Bible's nDPS: the same without what the party's buffs added. Bible leaves nDPS out of
// a log whose buff shares it cannot trust. A figure stays on one line with its unit where a phone wraps the text.
const damageText = ({ dps, ndps }) => `${formatCompact(dps)}\u00a0DPS${ndps === null ? "" : ` · ${formatCompact(ndps)}\u00a0nDPS`}`;

function gateLine(entry, bracketed) {
  const score = scoreLog(entry, bracketed);
  return [
    `${scoreBar(score.percent)} ${scoreText(score)}`,
    gateLink(entry),
    score.support ? `${formatShare(entry.rContribution)} rCon` : damageText(entry),
    formatClock(entry.duration),
    ...(entry.isDead ? ["💀"] : []),
    ...(entry.isBus ? ["🚌"] : []),
  ].join(" · ");
}

// The four uptimes of a support's run in one line, each with a figure per gate. A dealer's run has none.
function uptimeLine(gates) {
  const buffs = gates.map(entry => (isSupport(entry) ? entry.buffs : null));
  if (!buffs.some(Boolean)) return "";
  const uptimes = UPTIMES.map(({ icon, label, at }) => {
    const figures = buffs.map(values => percentOf(values?.[at]) ?? "-").join(" / ");
    return `${getRaidLogEmoji(icon) || label} ${figures}${figures.endsWith("-") ? "" : "%"}`;
  });
  return `-# ${uptimes.join(" ")}`;
}

/**
 * @param {object[]} run logs of one raid run, newest first
 * @param {{ lang: string, bracketed: boolean }} state panel session
 * @param {boolean} [named] whether to name the character, for a card over several of them
 * @returns {{ name: string, value: string }} embed field with the gates in the order they were cleared
 */
function runField(run, { lang, bracketed }, named = false) {
  const [newest] = run;
  const gates = run.toReversed();
  const unscored = run.map(entry => scoreLog(entry, bracketed)).some(({ support, percent }) => !support && percent === null);
  const about = [
    named && `${getClassEmoji(newest.className)} ${newest.character}`.trim(),
    unscored && t("raid-log.card.unscored", lang, { mode: modeName(bracketed) }),
  ].filter(Boolean).join(" · ");
  const age = `${getRaidLogEmoji("clock") || "🕘"}\u00a0${formatAge(newest.timestamp, lang)}`;
  return {
    name: [newest.raidLabel, difficultyTag(newest.difficulty), age].filter(Boolean).join(" "),
    value: [about && `-# ${about}`, ...gates.map(entry => gateLine(entry, bracketed)), uptimeLine(gates)].filter(Boolean).join("\n"),
  };
}

/**
 * @param {object[]} logs catalog logs, newest first
 * @param {number} page zero-based page
 * @param {string} lang
 * @returns {{ runs: object[][], pages: number, footer: { text: string } }} the runs of that page
 */
function pageOfRuns(logs, page, lang) {
  const runs = groupRuns(logs);
  const pages = Math.max(1, Math.ceil(runs.length / RUNS_PER_PAGE));
  return {
    runs: runs.slice(page * RUNS_PER_PAGE, (page + 1) * RUNS_PER_PAGE), pages,
    footer: { text: t("raid-log.card.footer", lang, { page: page + 1, pages }) },
  };
}

module.exports = { modeName, scoreBar, scoreText, gateLink, runField, pageOfRuns };
