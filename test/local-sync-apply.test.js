// Covers the apply pipeline that maps web-companion
// deltas → applyRaidSetForDiscordId calls. Pure unit tests with stubs;
// the integration boundary (real Mongo write, real raid-set retry) is
// already covered by the raid-set test suite.

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  applyLocalSyncDeltas,
  resolveLocalSyncTarget,
  bucketizeLocalSyncDeltas,
  normalizeLocalSyncDifficulty,
} = require("../bot/services/local-sync");
const { getRaidRequirementMap } = require("../bot/domain/raid-catalog");

function makeApplyStub(impl) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    if (typeof impl === "function") return impl(args);
    return { matched: true, updated: true };
  };
  fn.calls = calls;
  return fn;
}

function makeSuccessfulBatchStub(calls) {
  return async (args) => {
    calls.push(args);
    return args.entries.map((entry) => ({
      matched: true,
      updated: true,
      displayName: entry.characterName,
    }));
  };
}

function makeUserDoc(chars = []) {
  return {
    accounts: [
      {
        accountName: "Roster",
        characters: chars,
      },
    ],
  };
}

function makeDeps(applyStub, extra = {}) {
  return {
    applyRaidSetForDiscordId: applyStub,
    getRaidRequirementMap,
    currentWeekStartMs: 0,
    ...extra,
  };
}

// ---------- normalizeDifficulty ----------

test("normalizeLocalSyncDifficulty - common variants map to internal modeKey", () => {
  assert.equal(normalizeLocalSyncDifficulty("Normal"), "normal");
  assert.equal(normalizeLocalSyncDifficulty("HARD"), "hard");
  assert.equal(normalizeLocalSyncDifficulty("Trial"), "nightmare");
  assert.equal(normalizeLocalSyncDifficulty("Inferno"), "nightmare");
  assert.equal(normalizeLocalSyncDifficulty("Nightmare"), "nightmare");
  assert.equal(normalizeLocalSyncDifficulty("Solo"), "solo");
});

test("normalizeLocalSyncDifficulty - unknown returns null (caller decides default)", () => {
  assert.equal(normalizeLocalSyncDifficulty("Mystery"), null);
  assert.equal(normalizeLocalSyncDifficulty(""), null);
  assert.equal(normalizeLocalSyncDifficulty(null), null);
});

// ---------- resolveTarget ----------

test("resolveLocalSyncTarget - known boss + difficulty resolves to raidKey/modeKey/gate", () => {
  const t = resolveLocalSyncTarget({ boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard" });
  assert.equal(t.raidKey, "armoche");
  assert.equal(t.modeKey, "hard");
  assert.equal(t.gate, "G2");
});

test("resolveLocalSyncTarget - unknown boss returns null", () => {
  assert.equal(resolveLocalSyncTarget({ boss: "Made-up Boss", difficulty: "Normal" }), null);
});

test("resolveLocalSyncTarget - unknown or empty difficulty is not guessed as Normal", () => {
  assert.equal(
    resolveLocalSyncTarget({ boss: "Witch of Agony, Serca", difficulty: "Mystery" }),
    null
  );
  assert.equal(
    resolveLocalSyncTarget({ boss: "Witch of Agony, Serca", difficulty: "" }),
    null
  );
});

test("resolveLocalSyncTarget - accepts Solo only for raids that expose it", () => {
  const solo = resolveLocalSyncTarget({
    boss: "Armoche, Sentinel of the Abyss",
    difficulty: "Solo",
  });
  assert.equal(solo.raidKey, "armoche");
  assert.equal(solo.modeKey, "solo");
  assert.equal(solo.gate, "G2");

  assert.equal(
    resolveLocalSyncTarget({ boss: "Archbishop Arcenos", difficulty: "Solo" }),
    null
  );
});

// ---------- bucketize (dedupe + cumulative gate) ----------

test("bucketize - 5 G1 clears + 3 G2 clears for same char+raid+mode -> ONE bucket with G2", () => {
  const deltas = [
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1000 },
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
    { boss: "Archdemon Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 3000 },
  ];
  const buckets = bucketizeLocalSyncDeltas(deltas);
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].charName, "Aki");
  assert.equal(buckets[0].raidKey, "kazeros");
  assert.equal(buckets[0].gateIndex, 1); // G2 index in ['G1','G2']
});

test("bucketize - skips !cleared rows", () => {
  const deltas = [
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 0, charName: "Aki", lastClearMs: 1000 },
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ];
  const buckets = bucketizeLocalSyncDeltas(deltas);
  assert.equal(buckets.length, 1);
});

test("bucketize - different chars produce separate buckets", () => {
  const deltas = [
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1000 },
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Sora", lastClearMs: 1500 },
  ];
  const buckets = bucketizeLocalSyncDeltas(deltas);
  assert.equal(buckets.length, 2);
});

test("bucketize - char-name match is case-insensitive on the bucket key, preserves original case in output", () => {
  // LOA Logs sometimes capitalizes char names differently across rows
  // (Aki vs aki). Same char should bucket together but the displayed
  // name uses whichever variant came first.
  const deltas = [
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1000 },
    { boss: "Abyss Lord Kazeros", difficulty: "Normal", cleared: 1, charName: "aki", lastClearMs: 2000 },
  ];
  const buckets = bucketizeLocalSyncDeltas(deltas);
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].charName, "Aki");
});

// ---------- applyLocalSyncDeltas ----------

test("applyLocalSyncDeltas - happy path: matched+updated rows go into 'applied'", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].charName, "Aki");
  assert.equal(result.applied[0].raidKey, "armoche");
  assert.deepEqual(result.applied[0].gates, ["G1"]);
});

test("applyLocalSyncDeltas indexes the roster once across multiple buckets", async () => {
  let accountIterations = 0;
  const rawAccounts = [{
    accountName: "Roster",
    characters: [{ name: "Aki", itemLevel: 2000, assignedRaids: {} }],
  }];
  const accounts = new Proxy(rawAccounts, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        accountIterations += 1;
        return target[Symbol.iterator].bind(target);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true }));

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
    { boss: "Witch of Agony, Serca", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc: { accounts } }));

  assert.equal(result.applied.length, 2);
  assert.equal(accountIterations, 1);
});

test("applyLocalSyncDeltas - cumulative gate expansion: G2 cleared writes [G1, G2]", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true }));
  await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  // The single G2 delta MUST expand into [G1, G2] in the apply call so
  // the raid card shows fully-cleared, not just the top gate.
  assert.deepEqual(applyStub.calls[0].effectiveGates, ["G1", "G2"]);
  assert.equal(applyStub.calls[0].statusType, "process");
});

test("applyLocalSyncDeltas - write calls can require local-sync to still be enabled", async () => {
  const applyStub = makeApplyStub(() => ({ syncDisabled: true }));
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { requireLocalSyncEnabled: true }));

  assert.equal(applyStub.calls.length, 1);
  assert.equal(applyStub.calls[0].requireLocalSyncEnabled, true);
  assert.equal(result.applied.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "local_sync_disabled");
});

test("applyLocalSyncDeltas - uses batch writer when provided", async () => {
  const applyStub = makeApplyStub(() => {
    throw new Error("single writer should not be called");
  });
  const batchCalls = [];
  const batchStub = makeSuccessfulBatchStub(batchCalls);
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
    { boss: "Abyss Lord Kazeros", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 2001 },
  ], makeDeps(applyStub, {
    applyRaidSetBatchForDiscordId: batchStub,
    requireLocalSyncEnabled: true,
    currentWeekStartMs: 1000,
  }));

  assert.equal(applyStub.calls.length, 0);
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].requireLocalSyncEnabled, true);
  assert.equal(batchCalls[0].currentWeekStartMs, 1000);
  assert.equal(batchCalls[0].entries.length, 2);
  assert.equal(result.applied.length, 2);
});

test("applyLocalSyncDeltas - batch writer receives cumulative gates for a later-gate clear", async () => {
  const applyStub = makeApplyStub(() => {
    throw new Error("single writer should not be called");
  });
  const batchCalls = [];
  const batchStub = makeSuccessfulBatchStub(batchCalls);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, {
    applyRaidSetBatchForDiscordId: batchStub,
    requireLocalSyncEnabled: true,
  }));

  assert.equal(applyStub.calls.length, 0);
  assert.equal(batchCalls.length, 1);
  assert.deepEqual(batchCalls[0].entries[0].effectiveGates, ["G1", "G2"]);
  assert.deepEqual(result.applied[0].gates, ["G1", "G2"]);
});

test("applyLocalSyncDeltas - lower-mode clear after reset is sent as the incoming mode", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1750,
      assignedRaids: {
        kazeros: {
          modeKey: "hard",
          G1: { difficulty: "Hard", completedDate: null },
          G2: { difficulty: "Hard", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Archdemon Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));

  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].modeKey, "normal");
  assert.equal(applyStub.calls.length, 1);
  assert.equal(applyStub.calls[0].raidMeta.modeKey, "normal");
  assert.deepEqual(applyStub.calls[0].effectiveGates, ["G1", "G2"]);
});

test("applyLocalSyncDeltas - stored Solo preference remaps incoming Normal clears to Solo", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1700,
      assignedRaids: {
        armoche: {
          modeKey: "solo",
          G1: { difficulty: "Solo", completedDate: null },
          G2: { difficulty: "Solo", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));

  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].modeKey, "solo");
  assert.equal(applyStub.calls[0].raidMeta.modeKey, "solo");
  assert.deepEqual(applyStub.calls[0].effectiveGates, ["G1", "G2"]);
});

test("applyLocalSyncDeltas - explicit LoaLog Solo clear switches a Normal raid to Solo", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1700,
      assignedRaids: {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: null },
          G2: { difficulty: "Normal", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Solo", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));

  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].modeKey, "solo");
  assert.equal(applyStub.calls[0].raidMeta.modeKey, "solo");
  assert.deepEqual(applyStub.calls[0].effectiveGates, ["G1", "G2"]);
});

test("applyLocalSyncDeltas - Solo scope rejects raw Normal before stored Solo remapping", async () => {
  const applyStub = makeApplyStub();
  const userDoc = makeUserDoc([
    {
      name: "Aki",
      itemLevel: 1750,
      assignedRaids: {
        armoche: {
          modeKey: "solo",
          G1: { difficulty: "Solo", completedDate: null },
          G2: { difficulty: "Solo", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ], makeDeps(applyStub, {
    userDoc,
    currentWeekStartMs: 1000,
    requiredCompanionScope: "solo",
  }));

  assert.equal(result.applied.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "scope_not_allowed");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - Solo scope applies an explicit Solo clear", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    { name: "Aki", itemLevel: 1750, assignedRaids: {} },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Solo", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ], makeDeps(applyStub, {
    userDoc,
    currentWeekStartMs: 1000,
    requiredCompanionScope: "solo",
  }));

  assert.equal(result.applied.length, 1);
  assert.equal(applyStub.calls[0].requiredCompanionScope, "solo");
  assert.equal(applyStub.calls[0].currentWeekStartMs, 1000);
  assert.equal(applyStub.calls[0].raidMeta.modeKey, "solo");
});

test("applyLocalSyncDeltas - stale-week completion timestamps do not block a current clear", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    {
      name: "Aki",
      itemLevel: 1750,
      assignedRaids: {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: 500 },
          G2: { difficulty: "Normal", completedDate: 600 },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ], makeDeps(applyStub, { userDoc, currentWeekStartMs: 1000 }));

  assert.equal(result.applied.length, 1);
  assert.equal(result.skipped.length, 0);
  assert.equal(applyStub.calls.length, 1);
});

test("applyLocalSyncDeltas - Solo scope refuses to erase current-week progress in another mode", async () => {
  const applyStub = makeApplyStub();
  const userDoc = makeUserDoc([
    {
      name: "Aki",
      itemLevel: 1750,
      assignedRaids: {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: 1500 },
          G2: { difficulty: "Normal", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Solo", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ], makeDeps(applyStub, {
    userDoc,
    currentWeekStartMs: 1000,
    requiredCompanionScope: "solo",
  }));

  assert.equal(result.applied.length, 0);
  assert.equal(result.rejected[0].reason, "mode_progress_conflict");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - stale Horizon Solo preference cannot override Level 1", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1700,
      assignedRaids: {
        horizon: {
          modeKey: "solo",
          G1: { difficulty: "Solo", completedDate: null },
          G2: { difficulty: "Solo", completedDate: null },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Archbishop Arcenos", difficulty: "Level 1", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));

  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].modeKey, "normal");
  assert.equal(applyStub.calls[0].raidMeta.modeKey, "normal");
});

test("applyLocalSyncDeltas - skips cross-mode incoming clears when the raid is already done", async () => {
  const applyStub = makeApplyStub();
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1750,
      assignedRaids: {
        kazeros: {
          modeKey: "hard",
          G1: { difficulty: "Hard", completedDate: 111 },
          G2: { difficulty: "Hard", completedDate: 222 },
        },
      },
    },
  ]);

  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Archdemon Kazeros", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 333 },
  ], makeDeps(applyStub, { userDoc }));

  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "already_complete");
  assert.equal(result.skipped[0].raidKey, "kazeros");
  assert.equal(result.skipped[0].modeKey, "normal");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - unmapped boss bucketed without calling apply", async () => {
  const applyStub = makeApplyStub();
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Phantom Boss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.unmapped.length, 1);
  assert.equal(result.unmapped[0].boss, "Phantom Boss");
  assert.equal(result.applied.length, 0);
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - rejects clears before the current raid-week reset", async () => {
  const applyStub = makeApplyStub();
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 999 },
  ], makeDeps(applyStub, { currentWeekStartMs: 1000 }));
  assert.equal(result.applied.length, 0);
  assert.equal(result.unmapped.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "outside_current_week");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - matched but not updated -> 'skipped' (already complete)", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: false }));
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "already_complete");
});

test("applyLocalSyncDeltas - char not in roster -> 'rejected' with reason char_not_in_roster", async () => {
  const applyStub = makeApplyStub(() => ({ matched: false }));
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Stranger", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "char_not_in_roster");
});

test("applyLocalSyncDeltas - roster prefilter rejects unknown chars before write", async () => {
  const applyStub = makeApplyStub();
  const userDoc = makeUserDoc([
    { id: "c1", name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} },
  ]);
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Stranger", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "char_not_in_roster");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - roster prefilter skips already-complete gates before write", async () => {
  const applyStub = makeApplyStub();
  const userDoc = makeUserDoc([
    {
      id: "c1",
      name: "Aki",
      class: "Artist",
      itemLevel: 1750,
      assignedRaids: {
        armoche: {
          G1: { difficulty: "Normal", completedDate: 1700000000000 },
        },
      },
    },
  ]);
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "already_complete");
  assert.equal(applyStub.calls.length, 0);
});

test("applyLocalSyncDeltas - roster prefilter still writes eligible incomplete gates", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const userDoc = makeUserDoc([
    { id: "c1", name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} },
  ]);
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub, { userDoc }));
  assert.equal(result.applied.length, 1);
  assert.equal(applyStub.calls.length, 1);
});

test("applyLocalSyncDeltas - ineligibleItemLevel surfaces in 'rejected' with reason ilvl_too_low", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: false, ineligibleItemLevel: 1650 }));
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "ilvl_too_low");
  assert.equal(result.rejected[0].ineligibleItemLevel, 1650);
});

test("applyLocalSyncDeltas - apply throw -> rejected with reason write_error", async () => {
  const applyStub = makeApplyStub(() => {
    throw new Error("mongo offline");
  });
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1 },
  ], makeDeps(applyStub));
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "write_error");
});

test("applyLocalSyncDeltas - throws when deps missing", async () => {
  await assert.rejects(
    applyLocalSyncDeltas("u1", [], {}),
    /applyRaidSetForDiscordId required/
  );
  await assert.rejects(
    applyLocalSyncDeltas("u1", [], { applyRaidSetForDiscordId: () => {} }),
    /getRaidRequirementMap required/
  );
  await assert.rejects(
    applyLocalSyncDeltas("", [], { applyRaidSetForDiscordId: () => {}, getRaidRequirementMap: () => new Map() }),
    /discordId required/
  );
  await assert.rejects(
    applyLocalSyncDeltas("u1", null, { applyRaidSetForDiscordId: () => {}, getRaidRequirementMap: () => new Map() }),
    /deltas must be an array/
  );
});

test("applyLocalSyncDeltas applies mixed-difficulty clears on the same raid chronologically oldest-first", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const batchCalls = [];
  const batchStub = makeSuccessfulBatchStub(batchCalls);

  // Incoming deltas arrive newest-first from encounter-query.js (ORDER BY last_ms DESC):
  // G2 Normal at t=2000 came after G1 Hard at t=1000.
  await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 2000 },
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 1000 },
  ], makeDeps(applyStub, {
    applyRaidSetBatchForDiscordId: batchStub,
    currentWeekStartMs: 500,
  }));

  assert.equal(batchCalls.length, 1);
  assert.deepEqual(
    batchCalls[0].entries.map((entry) => [entry.raidMeta.modeKey, entry.effectiveGates]),
    [["hard", ["G1"]], ["normal", ["G1", "G2"]]]
  );
});

test("applyLocalSyncDeltas skips a later cross-mode bucket when an earlier bucket in the same batch already completed the raid", async () => {
  const applyStub = makeApplyStub(() => ({ matched: true, updated: true, displayName: "Aki" }));
  const batchCalls = [];
  const batchStub = makeSuccessfulBatchStub(batchCalls);

  // Earlier clear completes all gates of armoche (Normal G2 at t=1000); a later
  // cross-mode clear (Hard G1 at t=2000) must be skipped instead of wiping 2/2.
  const result = await applyLocalSyncDeltas("u1", [
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Aki", lastClearMs: 1000 },
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Hard", cleared: 1, charName: "Aki", lastClearMs: 2000 },
  ], makeDeps(applyStub, {
    applyRaidSetBatchForDiscordId: batchStub,
    currentWeekStartMs: 500,
  }));

  assert.equal(batchCalls.length, 1);
  assert.deepEqual(
    batchCalls[0].entries.map((entry) => [entry.raidMeta.modeKey, entry.effectiveGates]),
    [["normal", ["G1", "G2"]]]
  );
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "already_complete");
});
