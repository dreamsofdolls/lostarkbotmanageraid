"use strict";

/**
 * bot/handlers/raid/log/run-fields.js
 * How the /raid-log cards draw logs: the coloured score bar, one embed field
 * per raid run, and the page of runs a card shows.
 */

const { t } = require("../../../services/i18n");
const { getClassEmoji } = require("../../../models/Class");
const { getRaidLogEmoji } = require("../../../models/RaidLogEmoji");
const { parseTier } = require("../../../services/raid-log/parse-tiers");
const { scoreLog, groupRuns } = require("../../../services/raid-log/runs");
const { formatCompact, percentOf, formatPercent, formatShare, formatClock } = require("../../../services/raid-log/format");

// Bible's own names of its two score modes, by whether the mode is Bracketed.
const modeName = bracketed => (bracketed ? "Bracketed" : "Normalized");

// Four runs of two support logs reach about 4200 of an embed's 6000 characters.
const RUNS_PER_PAGE = 4;
// A cell takes about 37 characters; a sixth one puts two full support logs over a field's 1024.
const LOG_BAR_CELLS = 5;
// Bible lists a support's uptimes as Atk, Brand, Identity, Hyper; `at` is the place in that list.
// The label stands in for an icon that is not uploaded.
const UPTIMES = [
  { icon: "brand", label: "Brand", at: 1 }, { icon: "atk", label: "Atk", at: 0 },
  { icon: "identity", label: "Identity", at: 2 }, { icon: "hyper", label: "Hyper", at: 3 },
];

/**
 * A score as a bar of emoji cells in its tier's colour, filled by quarters of a cell.
 * @param {number|null} percent
 * @param {number} cells
 * @returns {string} the bar, or the tier's dot while a segment is not uploaded
 */
function scoreBar(percent, cells) {
  const tier = parseTier(percent);
  const filled = percent === null ? 0 : Math.max(1, Math.round((percent / 100) * cells * 4));
  const icons = ["l", ...Array(cells - 2).fill("m"), "r"].map((position, index) => {
    const quarters = Math.min(4, Math.max(0, filled - index * 4));
    return getRaidLogEmoji(`bar${quarters ? tier.min : ""}${position}${quarters}`);
  });
  return icons.every(Boolean) ? icons.join("") : tier.emoji;
}

/**
 * A score as its tier's dot and the number, for a second score beside a bar.
 * @param {number|null} percent
 * @returns {string}
 */
const scoreDot = percent => `${parseTier(percent).emoji} **${percent ?? "-"}**`;

function logLines(entry, bracketed) {
  const { support, percent, uptime } = scoreLog(entry, bracketed);
  const line = [
    `${scoreBar(percent, LOG_BAR_CELLS)} **${percent ?? "-"}**`,
    `**[${entry.gate || "Log"}](${entry.url})**`,
    support ? `${formatShare(entry.rContribution)} rCon` : `${formatCompact(entry.dps)} DPS`,
    formatClock(entry.duration),
    ...(entry.isDead ? ["💀"] : []),
    ...(entry.isBus ? ["🚌"] : []),
  ].join(" · ");
  if (!support || !entry.buffs) return [line];
  const uptimes = UPTIMES.map(({ icon, label, at }) => `${getRaidLogEmoji(icon) || label} ${formatPercent(percentOf(entry.buffs[at]))}`);
  return [line, `-# ${scoreDot(uptime)} ${uptimes.join(" ")}`];
}

/**
 * @param {object[]} run logs of one raid run, newest first
 * @param {{ lang: string, bracketed: boolean }} state panel session
 * @param {boolean} [named] whether to name the character, for a card over several of them
 * @returns {{ name: string, value: string }} embed field with the gates in the order they were cleared
 */
function runField(run, { lang, bracketed }, named = false) {
  const [newest] = run;
  const unscored = run.map(entry => scoreLog(entry, bracketed)).some(({ support, percent }) => !support && percent === null);
  const about = [
    named && `${getClassEmoji(newest.className)} ${newest.character}`.trim(),
    `<t:${Math.floor(newest.timestamp / 1000)}:R>`,
    unscored && t("raid-log.card.unscored", lang, { mode: modeName(bracketed) }),
  ].filter(Boolean).join(" · ");
  return {
    name: `⚔️ ${newest.raidLabel} ${newest.difficulty}`.trim(),
    value: [`-# ${about}`, ...run.toReversed().flatMap(entry => logLines(entry, bracketed))].join("\n"),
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

module.exports = { modeName, scoreBar, scoreDot, runField, pageOfRuns };
