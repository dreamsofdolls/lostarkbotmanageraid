"use strict";

/**
 * bot/services/raid-log/runs.js
 * Pure reading of catalog logs for the /raid-log cards: the score of a log,
 * the raid runs a list of logs falls into, and a summary per raid.
 */

const { percentOf } = require("./format");

// The gates of one raid cleared further apart than this are shown as two runs (chosen, not measured).
const RUN_WINDOW_MS = 12 * 60 * 60 * 1000;
// A run fills one embed field, and two support logs take most of its 1024 characters.
const LOGS_PER_RUN = 2;

// Bible gives rContribution figures to support logs only.
const isSupport = ({ contributionPercentile, rContribution }) => contributionPercentile != null || rContribution != null;

/**
 * The percentile a log is judged by. Bible's log lists have no Normalized figure for supports, so
 * the mode changes a dealer's score alone.
 * @param {object} entry catalog log
 * @param {boolean} bracketed Bible's Bracketed mode, else Normalized
 * @returns {{ support: boolean, percent: number|null }} `percent` is null where Bible has no score in that mode
 */
function scoreLog(entry, bracketed) {
  const support = isSupport(entry);
  const dealer = bracketed ? entry.percentile : entry.normalizedPercentile;
  return { support, percent: percentOf(support ? entry.contributionPercentile : dealer) };
}

/**
 * @param {object[]} logs catalog logs
 * @returns {boolean} whether any score among them depends on the mode
 */
const hasDealerLogs = logs => logs.some(entry => !isSupport(entry));

// Logs are read newest first, so within a run each next log is an earlier gate.
function continuesRun(run, entry) {
  const [newest] = run;
  return run.length < LOGS_PER_RUN
    && ["character", "raidKey", "difficulty"].every(key => entry[key] === newest[key])
    && newest.timestamp - entry.timestamp < RUN_WINDOW_MS
    && entry.gate < run.at(-1).gate;
}

/**
 * @param {object[]} logs catalog logs, newest first
 * @returns {object[][]} the same logs split into raid runs, both levels newest first
 */
function groupRuns(logs) {
  const runs = [];
  for (const entry of logs) {
    const run = runs.at(-1);
    if (run && continuesRun(run, entry)) run.push(entry);
    else runs.push([entry]);
  }
  return runs;
}

/**
 * @param {object[]} logs catalog logs, newest first
 * @param {boolean} bracketed Bible's Bracketed mode, else Normalized
 * @returns {{ raidKey: string, raidLabel: string, count: number, latest: number, best: number|null }[]}
 *   one summary per raid in the order of its newest log; `best` is its highest score
 */
function summarizeRaids(logs, bracketed) {
  const raids = new Map();
  for (const entry of logs) {
    const { percent } = scoreLog(entry, bracketed);
    const raid = raids.get(entry.raidKey);
    if (!raid) {
      raids.set(entry.raidKey, { raidKey: entry.raidKey, raidLabel: entry.raidLabel, count: 1, latest: entry.timestamp, best: percent });
      continue;
    }
    raid.count += 1;
    if ((percent ?? -1) > (raid.best ?? -1)) raid.best = percent;
  }
  return [...raids.values()];
}

module.exports = { scoreLog, hasDealerLogs, groupRuns, summarizeRaids };
