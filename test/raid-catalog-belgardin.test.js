"use strict";

// Belgardin: two gates, 8 players, Normal 1750 / Hard 1770 / Nightmare 1780.
// These tests pin its catalog entry and what it does to a 1750+ character's
// three gold slots.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RAID_ORDER,
  getBaseGoldForGate,
  getBoundGoldForGate,
  getGatesForRaid,
  getGoldForGate,
  getRaidLabel,
  getRaidGateForBoss,
  getRaidRequirementMap,
} = require("../bot/domain/raid-catalog");
const { buildLocalSyncCatalog } = require("../bot/services/local-sync/core/catalog");
const { getStatusRaidsForCharacter } = require("../bot/utils/raid/common/character");
const { parseRaidMessage } = require("../bot/services/raid/channel-monitor/channel-monitor-parser");

function baseGoldTotal(modeKey) {
  return getGatesForRaid("belgardin")
    .reduce((sum, gate) => sum + getBaseGoldForGate("belgardin", modeKey, gate), 0);
}

function boundGoldTotal(modeKey) {
  return getGatesForRaid("belgardin")
    .reduce((sum, gate) => sum + getBoundGoldForGate("belgardin", modeKey, gate), 0);
}

test("Belgardin is the newest raid: 8 players, two gates, Normal 1750 / Hard 1770 / Nightmare 1780", () => {
  assert.equal(RAID_ORDER.at(-1), "belgardin");
  assert.equal(getRaidLabel("belgardin"), "Belgardin");
  assert.deepEqual(getGatesForRaid("belgardin"), ["G1", "G2"]);

  const requirementMap = getRaidRequirementMap();
  assert.deepEqual(
    ["normal", "hard", "nightmare"].map((modeKey) => {
      const { label, minItemLevel } = requirementMap[`belgardin_${modeKey}`];
      return [label, minItemLevel];
    }),
    [["Belgardin Normal", 1750], ["Belgardin Hard", 1770], ["Belgardin Nightmare", 1780]],
  );
});

test("Belgardin Normal pays 20,000 + 30,000 with half of each gate bound", () => {
  assert.deepEqual(
    ["G1", "G2"].map((gate) => [
      getBaseGoldForGate("belgardin", "normal", gate),
      getGoldForGate("belgardin", "normal", gate),
      getBoundGoldForGate("belgardin", "normal", gate),
    ]),
    [[20000, 10000, 10000], [30000, 15000, 15000]],
  );
});

test("Belgardin Hard and Nightmare pay their published gate gold as tradeable gold", () => {
  assert.deepEqual(
    ["hard", "nightmare"].map((modeKey) => ["G1", "G2"].map((gate) => getBaseGoldForGate("belgardin", modeKey, gate))),
    [[25000, 37000], [30000, 45000]],
  );
  assert.equal(baseGoldTotal("hard"), 62000);
  assert.equal(baseGoldTotal("nightmare"), 75000);
  assert.equal(boundGoldTotal("hard"), 0);
  assert.equal(boundGoldTotal("nightmare"), 0);
});

test("a 1750 character has four active raids and Horizon earns no gold automatically", () => {
  const raids = getStatusRaidsForCharacter({ itemLevel: 1750, assignedRaids: {}, tasks: [] });
  assert.deepEqual(raids.map((raid) => raid.raidKey), RAID_ORDER);

  const locked = raids.filter((raid) => !raid.goldReceives);
  assert.equal(locked.length, 1);
  assert.equal(locked[0].raidKey, "horizon");
  assert.equal(locked[0].goldExcludedReason, "bound");
});

function goldSlots(raids) {
  return raids.map((raid) => [raid.raidKey, raid.goldSlotRank, raid.goldExcludedReason]);
}

test("a 1750 character with nothing cleared ranks its three unbound raids by total gold", () => {
  // Serca Nightmare 54,000 > Belgardin Normal 50,000 > Kazeros Hard 48,000;
  // Horizon Level 3 (50,000 bound) stays out automatically.
  const raids = getStatusRaidsForCharacter({ itemLevel: 1750, assignedRaids: {}, tasks: [] });
  assert.deepEqual(goldSlots(raids), [
    ["kazeros", 3, null],
    ["serca", 1, null],
    ["horizon", null, "bound"],
    ["belgardin", 2, null],
  ]);

  // Forcing Horizon puts four raids into three slots, leaving the cheapest
  // uncleared raid (Kazeros Hard 48,000) outside the cap.
  const forced = getStatusRaidsForCharacter({
    itemLevel: 1750,
    assignedRaids: { horizon: { goldOverride: "include" } },
    tasks: [],
  });
  assert.deepEqual(goldSlots(forced), [
    ["kazeros", null, "cap"],
    ["serca", 2, null],
    ["horizon", 1, null],
    ["belgardin", 3, null],
  ]);
});

test("a cleared raid keeps its gold slot ahead of higher-paying raids not cleared yet", () => {
  const raids = getStatusRaidsForCharacter({
    itemLevel: 1750,
    assignedRaids: {
      horizon: { goldOverride: "include" },
      kazeros: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: 200 },
      },
    },
    tasks: [],
  });
  assert.deepEqual(goldSlots(raids), [
    ["kazeros", 2, null],
    ["serca", 3, null],
    ["horizon", 1, null],
    ["belgardin", null, "cap"],
  ]);
});

test("a partly cleared raid keeps its gold slot ahead of higher-paying raids not started", () => {
  const raids = getStatusRaidsForCharacter({
    itemLevel: 1750,
    assignedRaids: {
      horizon: { goldOverride: "include" },
      kazeros: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: null },
      },
    },
    tasks: [],
  });
  assert.deepEqual(goldSlots(raids), [
    ["kazeros", 2, null],
    ["serca", 3, null],
    ["horizon", 1, null],
    ["belgardin", null, "cap"],
  ]);
});

test("a 1749 character is not offered Belgardin", () => {
  const raids = getStatusRaidsForCharacter({ itemLevel: 1749, assignedRaids: {}, tasks: [] });
  assert.equal(raids.some((raid) => raid.raidKey === "belgardin"), false);
});

test("Belgardin's combat-log boss names map to its gates for Auto Sync and the Local Reader", () => {
  // Names as lostark.bible logs spell them (NA Nightmare clears).
  const expected = [
    ["Belgardin, Arbiter of Death", { raidKey: "belgardin", gate: "G1" }],
    ["Phaetus An Kragma", { raidKey: "belgardin", gate: "G2" }],
  ];
  for (const [boss, target] of expected) {
    assert.deepEqual(getRaidGateForBoss(boss), target, boss);
  }
  const readerMap = new Map(buildLocalSyncCatalog().bossToRaidGate);
  for (const [boss, target] of expected) {
    assert.deepEqual(readerMap.get(boss), target, `${boss} in the Local Sync catalog`);
  }
});

test("the raid channel accepts belgardin and belg", () => {
  const expected = { raidKey: "belgardin", modeKey: "hard", charNames: ["qiylyn"], gate: "G1" };
  assert.deepEqual(parseRaidMessage("Belgardin HM Qiylyn G1"), expected);
  assert.deepEqual(parseRaidMessage("belg hm Qiylyn G1"), expected);
});
