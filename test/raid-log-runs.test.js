"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreLog, groupRuns, summarizeRaids } = require("../bot/services/raid-log/runs");

const HOUR = 3_600_000;
const log = (id, gate, hour, extra = {}) => ({
  id, character: "Qiylyn", raidKey: "serca", raidLabel: "Serca", difficulty: "Hard", gate, timestamp: hour * HOUR,
  percentile: 0.8, normalizedPercentile: 0.7, contributionPercentile: null, rContribution: null, ...extra,
});
const ids = runs => runs.map(run => run.map(entry => entry.id));

test("a dealer is scored by the bracketed percentile, else the normalized one; a support by its rContribution percentile", () => {
  assert.deepEqual(scoreLog(log("a", "G1", 1)), { support: false, percent: 80, normalized: false });
  assert.deepEqual(scoreLog(log("a", "G1", 1, { percentile: null })), { support: false, percent: 70, normalized: true });
  assert.deepEqual(scoreLog(log("a", "G1", 1, { percentile: null, normalizedPercentile: null })), { support: false, percent: null, normalized: false });
  assert.deepEqual(scoreLog(log("a", "G1", 1, { contributionPercentile: 0.91, rContribution: 0.5 })), { support: true, percent: 91, normalized: false });
  // A support log Bible has not ranked yet keeps its figures and has no score.
  assert.deepEqual(scoreLog(log("a", "G1", 1, { rContribution: 0.5 })), { support: true, percent: null, normalized: false });
});

test("the gates of one raid run are grouped; another character, raid, difficulty, day or repeated gate starts a new run", () => {
  assert.deepEqual(ids(groupRuns([log("b2", "G2", 30), log("b1", "G1", 29), log("a2", "G2", 6), log("a1", "G1", 5)])), [["b2", "b1"], ["a2", "a1"]]);
  for (const other of [{ character: "Altchar" }, { raidKey: "horizon" }, { difficulty: "Nightmare" }, { timestamp: -6 * HOUR - 1 }, { gate: "G2" }]) {
    assert.deepEqual(ids(groupRuns([log("new", "G2", 6), log("old", "G1", 5, other)])), [["new"], ["old"]], JSON.stringify(other));
  }
  // G1 of a new run above G2 of the run before it: the older gate must be the earlier one.
  assert.deepEqual(ids(groupRuns([log("n1", "G1", 9), log("o2", "G2", 8), log("o1", "G1", 7)])), [["n1"], ["o2", "o1"]]);
  assert.deepEqual(groupRuns([]), []);
});

test("a run holds at most two logs, so a raid with more gates continues in the next one", () => {
  assert.deepEqual(ids(groupRuns([log("c", "G3", 9), log("b", "G2", 8), log("a", "G1", 7)])), [["c", "b"], ["a"]]);
});

test("each raid is summed up with its log count, newest log and best score", () => {
  const raids = summarizeRaids([
    log("a", "G2", 9, { percentile: 0.6 }), log("k", "G2", 8, { raidKey: "kazeros", raidLabel: "Kazeros", percentile: null, normalizedPercentile: null }),
    log("b", "G1", 7, { percentile: null, normalizedPercentile: 0.95 }), log("c", "G1", 6, { percentile: 0.95 }),
  ]);
  assert.deepEqual(raids, [
    { raidKey: "serca", raidLabel: "Serca", count: 3, latest: 9 * HOUR, best: { support: false, percent: 95, normalized: true } },
    { raidKey: "kazeros", raidLabel: "Kazeros", count: 1, latest: 8 * HOUR, best: { support: false, percent: null, normalized: false } },
  ]);
});
