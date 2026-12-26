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

/**
 * The percentile a log is judged by. Bible gives rContribution figures to support logs only, and
 * leaves the bracketed percentile out of some raids; the normalized one then stands in.
 * @param {object} entry catalog log
 * @returns {{ support: boolean, percent: number|null, normalized: boolean }}
 */
function scoreLog({ contributionPercentile, rContribution, percentile, normalizedPercentile }) {
  const support = contributionPercentile !== null || rContribution !== null;
  const normalized = !support && percentile === null && normalizedPercentile !== null;
  const dealer = normalized ? normalizedPercentile : percentile;
  return { support, percent: percentOf(support ? contributionPercentile : dealer), normalized };
}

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
 * @returns {{ raidKey: string, raidLabel: string, count: number, latest: number, best: object }[]}
 *   one summary per raid in the order of its newest log; `best` is its highest score
 */
function summarizeRaids(logs) {
  const raids = new Map();
  for (const entry of logs) {
    const score = scoreLog(entry);
    const raid = raids.get(entry.raidKey);
    if (!raid) {
      raids.set(entry.raidKey, { raidKey: entry.raidKey, raidLabel: entry.raidLabel, count: 1, latest: entry.timestamp, best: score });
      continue;
    }
    raid.count += 1;
    if ((score.percent ?? -1) > (raid.best.percent ?? -1)) raid.best = score;
  }
  return [...raids.values()];
}

module.exports = { scoreLog, groupRuns, summarizeRaids };
