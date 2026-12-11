const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { buildLocalSyncCatalog } = require("../bot/services/local-sync/core/catalog");

const SERCA_G1 = "Witch of Agony, Serca";
const SERCA_G2 = "Corvus Tul Rak";
const KAZEROS_G1 = "Abyss Lord Kazeros";

async function loadModules() {
  const webSync = path.join(__dirname, "..", "web", "js", "sync");
  const utils = await import(pathToFileURL(path.join(webSync, "preview-utils.js")).href);
  utils.setCatalog(buildLocalSyncCatalog());
  const { computePreviewState } = await import(pathToFileURL(path.join(webSync, "preview-state.js")).href);
  // A clear time inside the current reset week, so buildDiff treats it as this week's.
  const at = Math.max(utils.currentWeeklyResetStartMs() + 1, Date.now() - 1000);
  const run = (rows, rosterAccounts, syncScope = "full") => (
    computePreviewState({ rows, rosterAccounts, utils, syncScope })
  );
  return { run, at };
}

function roster(...characters) {
  return [{
    accountName: "Roster",
    characters: characters.map((character) => ({ class: "Bard", itemLevel: 1740, assignedRaids: {}, ...character })),
  }];
}

test("full scope sends only cleared, known, not yet synced clears", async () => {
  const { run, at } = await loadModules();
  const state = run([
    [SERCA_G1, "Hard", 1, "Aki", 1, at, ""],
    [SERCA_G2, "Hard", 0, "Aki", 1, at, ""],
    ["Not A Raid Boss", "Hard", 1, "Aki", 1, at, ""],
    [SERCA_G1, "Hard", 1, "Bao", 1, at, ""],
  ], roster(
    { name: "Aki" },
    { name: "Bao", assignedRaids: { serca: { G1: { completedDate: at, difficulty: "hard" } } } },
  ));

  assert.deepEqual(state.deltas, [
    { boss: SERCA_G1, difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: at },
  ]);
  assert.equal(state.clearCount, 1);
});

test("a cleared row with an unknown difficulty is dropped", async () => {
  const { run, at } = await loadModules();
  const state = run([[SERCA_G1, "Mythic", 1, "Aki", 1, at, ""]], roster({ name: "Aki" }));

  assert.deepEqual(state.deltas, []);
  assert.equal(state.clearCount, 0);
});

test("two gates of one raid send two deltas but count one clear", async () => {
  const { run, at } = await loadModules();
  const state = run([
    [SERCA_G1, "Hard", 1, "Aki", 1, at, ""],
    [SERCA_G2, "Hard", 1, "Aki", 1, at, ""],
  ], roster({ name: "Aki" }));

  assert.equal(state.deltas.length, 2);
  assert.equal(state.clearCount, 1);
});

test("a missing or non-numeric clear time becomes lastClearMs 0", async () => {
  const { run, at } = await loadModules();
  const state = run([
    [SERCA_G1, "Hard", 1, "Aki", 1, at, ""],
    [SERCA_G2, "Hard", 1, "Aki", 1, "not a time", ""],
  ], roster({ name: "Aki" }));

  const g2 = state.deltas.find((delta) => delta.boss === SERCA_G2);
  assert.equal(g2?.lastClearMs, 0);
});

test("solo scope sends only Solo clears, with no conflicts and no party deltas", async () => {
  const { run, at } = await loadModules();
  const state = run([
    [SERCA_G1, "Solo", 1, "Aki", 1, at, "1:Aki,2:Mira"],
    [KAZEROS_G1, "Normal", 1, "Aki", 1, at, ""],
  ], roster({
    name: "Aki",
    assignedRaids: { kazeros: { G1: { completedDate: at, difficulty: "Hard" } } },
  }), "solo");

  assert.deepEqual(state.deltas.map((delta) => [delta.boss, delta.difficulty]), [[SERCA_G1, "Solo"]]);
  assert.deepEqual(state.conflicts, []);
  assert.deepEqual(state.partyDeltas, []);
});

test("full scope party deltas cover the other players but never the source character", async () => {
  const { run, at } = await loadModules();
  const state = run(
    [[SERCA_G1, "Hard", 1, "Aki", 1, at, "1:Aki,2:Mira,3:Bao"]],
    roster({ name: "Aki" }),
  );

  const names = state.partyDeltas.map((delta) => delta.charName).sort();
  assert.deepEqual(names, ["Bao", "Mira"]);
  assert.ok(state.partyDeltas.every((delta) => delta.sourceCharName === "Aki"));
});

test("a source clear already on the roster propagates to no party member", async () => {
  const { run, at } = await loadModules();
  const state = run(
    [[SERCA_G1, "Hard", 1, "Aki", 1, at, "1:Aki,2:Mira"]],
    roster({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: at, difficulty: "hard" } } } }),
  );

  assert.deepEqual(state.deltas, []);
  assert.deepEqual(state.partyDeltas, []);
});

test("full scope reports a clear that replaces a stored difficulty", async () => {
  const { run, at } = await loadModules();
  const state = run(
    [[KAZEROS_G1, "Normal", 1, "Aki", 1, at, ""]],
    roster({ name: "Aki", assignedRaids: { kazeros: { G1: { completedDate: at, difficulty: "Hard" } } } }),
  );

  assert.deepEqual(state.conflicts, [
    { charName: "Aki", raidKey: "kazeros", modeKey: "normal", replacedModeKey: "hard" },
  ]);
  assert.equal(state.deltas.length, 1);
});

test("solo scope never sends a Solo clear that would replace progress stored under another difficulty", async () => {
  const { run, at } = await loadModules();
  const state = run(
    [[SERCA_G1, "Solo", 1, "Aki", 1, at, ""]],
    roster({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: at, difficulty: "hard" } } } }),
    "solo",
  );

  assert.deepEqual(state.deltas, []);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.clearCount, 0);
});
