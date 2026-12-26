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

test("a dealer is scored in the chosen mode and never in the other one; a support by both of its scores, whatever the mode", () => {
  const scores = extra => [true, false].map(bracketed => scoreLog(log("a", "G1", 1, extra), bracketed));
  assert.deepEqual(scores(), [{ support: false, percent: 80, uptime: null }, { support: false, percent: 70, uptime: null }]);
  assert.deepEqual(scores({ percentile: null }), [{ support: false, percent: null, uptime: null }, { support: false, percent: 70, uptime: null }]);
  assert.deepEqual(scores({ normalizedPercentile: null }), [{ support: false, percent: 80, uptime: null }, { support: false, percent: null, uptime: null }]);
  assert.deepEqual(scores({ contributionPercentile: 0.91, rContribution: 0.5 }), Array(2).fill({ support: true, percent: 91, uptime: 80 }));
  // A support log Bible has not ranked yet keeps its figures and has no score.
  assert.deepEqual(scores({ rContribution: 0.5, percentile: null }), Array(2).fill({ support: true, percent: null, uptime: null }));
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

test("each raid is summed up with its log count, newest log and best log in the chosen mode", () => {
  const logs = [
    log("a", "G2", 9, { percentile: 0.6 }), log("k", "G2", 8, { raidKey: "kazeros", raidLabel: "Kazeros", percentile: null, normalizedPercentile: null }),
    log("b", "G1", 7, { percentile: null, normalizedPercentile: 0.95 }), log("c", "G1", 6, { percentile: 0.93 }),
  ];
  for (const [bracketed, best] of [[true, { entry: logs[3], support: false, percent: 93, uptime: null }], [false, { entry: logs[2], support: false, percent: 95, uptime: null }]]) {
    assert.deepEqual(summarizeRaids(logs, bracketed), [
      { raidKey: "serca", raidLabel: "Serca", count: 3, latest: 9 * HOUR, best },
      { raidKey: "kazeros", raidLabel: "Kazeros", count: 1, latest: 8 * HOUR, best: null },
    ]);
  }
  // A support's best log is one log: the highest performance, then the higher uptime.
  const support = (contributionPercentile, percentile) => ({ contributionPercentile, percentile, rContribution: 0.5 });
  const [raid] = summarizeRaids([log("x", "G2", 9, support(0.7, 0.99)), log("y", "G1", 8, support(0.9, 0.5)), log("z", "G1", 7, support(0.9, 0.6)), log("n", "G1", 6, support(null, 1))], true);
  assert.deepEqual([raid.best.entry.id, raid.best.percent, raid.best.uptime], ["z", 90, 60]);
});
