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
 * The percentiles a log is judged by. A support has two: rContribution, and the buff uptimes Bible
 * calls Buff Performance. Bible's log lists have no Normalized figure for either, so the mode changes
 * a dealer's score alone.
 * @param {object} entry catalog log
 * @param {boolean} bracketed Bible's Bracketed mode, else Normalized
 * @returns {{ support: boolean, percent: number|null, uptime: number|null }} `percent` is null where Bible has
 *   no score in that mode, `uptime` also for every dealer
 */
function scoreLog(entry, bracketed) {
  if (isSupport(entry)) return { support: true, percent: percentOf(entry.contributionPercentile), uptime: percentOf(entry.percentile) };
  return { support: false, percent: percentOf(bracketed ? entry.percentile : entry.normalizedPercentile), uptime: null };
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

// The highest of some scores, or null when none is known.
function highest(scores) {
  const known = scores.filter(score => score !== null);
  return known.length ? Math.max(...known) : null;
}

/**
 * @param {object[]} logs catalog logs, newest first
 * @param {boolean} bracketed Bible's Bracketed mode, else Normalized
 * @returns {{ raidKey: string, raidLabel: string, count: number, latest: number, best: number|null, bestUptime: number|null }[]}
 *   one summary per raid in the order of its newest log; `best` and `bestUptime` are its highest scores
 */
function summarizeRaids(logs, bracketed) {
  return [...Map.groupBy(logs, ({ raidKey }) => raidKey).values()].map(entries => {
    const [{ raidKey, raidLabel, timestamp }] = entries;
    const scores = entries.map(entry => scoreLog(entry, bracketed));
    return {
      raidKey, raidLabel, count: entries.length, latest: timestamp,
      best: highest(scores.map(({ percent }) => percent)), bestUptime: highest(scores.map(({ uptime }) => uptime)),
    };
  });
}

module.exports = { scoreLog, hasDealerLogs, groupRuns, summarizeRaids };
