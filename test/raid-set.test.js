// Tests for /raid-set's core write path: applyRaidSetForDiscordId.
//
// This function is the SINGLE write entry point for raid completion
// state, driven by the slash command, the text-channel monitor parser,
// and Local Sync apply. Bugs here cascade everywhere, so the
// short-circuit semantics (alreadyComplete / alreadyReset / mode-switch
// wipe) get specific coverage.

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");

const { EmbedBuilder, MessageFlags } = require("discord.js");

const { createRaidSetCommand } = require("../bot/handlers/raid/set");
const {
  UI,
  normalizeName,
  getCharacterName,
  getCharacterClass,
  toModeLabel,
} = require("../bot/utils/raid/common/shared");
const {
  createCharacterId,
  ensureAssignedRaids,
  getStatusRaidsForCharacter,
  normalizeAssignedRaid,
  getGateKeys,
  RAID_REQUIREMENT_MAP,
} = require("../bot/utils/raid/common/character");
const {
  getRaidRequirementList,
  getGatesForRaid,
} = require("../bot/domain/raid-catalog");
const {
  clearCharacterProgress,
  ensureFreshWeek,
} = require("../bot/services/raid/schedulers/weekly-reset");
const {
  createRaidChannelMessageHandler,
} = require("../bot/services/raid/channel-monitor/channel-monitor-message-handler");
const { parseRaidMessage } = require("../bot/services/raid/channel-monitor/channel-monitor-parser");
const { getRaidLabel } = require("../bot/utils/raid/common/labels");
const { tPick } = require("../bot/services/i18n");
const User = require("../bot/models/user");

function makeUserModel() {
  const docs = new Map();
  class User {
    constructor(data = {}) {
      this.discordId = data.discordId || null;
      this.localSyncEnabled = !!data.localSyncEnabled;
      this.autoManageEnabled = !!data.autoManageEnabled;
      this.accounts = JSON.parse(JSON.stringify(data.accounts || []));
    }
    markModified() {}
    async save() {
      docs.set(this.discordId, {
        discordId: this.discordId,
        localSyncEnabled: this.localSyncEnabled,
        autoManageEnabled: this.autoManageEnabled,
        accounts: JSON.parse(JSON.stringify(this.accounts)),
      });
      return this;
    }
    static findOne(query) {
      const data = docs.get(query.discordId);
      return {
        async lean() {
          return data ? JSON.parse(JSON.stringify(data)) : null;
        },
        then(resolve, reject) {
          const result = data ? new User(JSON.parse(JSON.stringify(data))) : null;
          return Promise.resolve(result).then(resolve, reject);
        },
      };
    }
  }
  return { User, docs };
}

function makeFactory(overrides = {}) {
  const { User, docs } = makeUserModel();
  // Default loaders read from the same in-memory `docs` map seeded by
  // tests via seedUser, so resolveRosterOwner-style tests don't need
  // to wire bespoke mocks for every assertion.
  const defaultLoadUserForAutocomplete = async (discordId) => {
    const data = docs.get(discordId);
    return data ? JSON.parse(JSON.stringify(data)) : null;
  };
  const defaultLoadAccountsRegisteredBy = async (discordId) => {
    const out = [];
    for (const data of docs.values()) {
      if (!Array.isArray(data.accounts)) continue;
      const matched = data.accounts.some((a) => a.registeredBy === discordId);
      if (matched) out.push(JSON.parse(JSON.stringify(data)));
    }
    return out;
  };
  const factory = createRaidSetCommand({
    EmbedBuilder,
    MessageFlags,
    UI,
    User,
    saveWithRetry: async (op) => op(),
    ensureFreshWeek: overrides.ensureFreshWeek || (() => false),
    normalizeName,
    getCharacterName,
    getCharacterClass,
    createCharacterId,
    loadUserForAutocomplete:
      overrides.loadUserForAutocomplete || defaultLoadUserForAutocomplete,
    loadAccountsRegisteredBy:
      overrides.loadAccountsRegisteredBy || defaultLoadAccountsRegisteredBy,
    getAccessibleAccounts:
      overrides.getAccessibleAccounts || (async () => []),
    loadAccessibleAccountsForAutocomplete:
      overrides.loadAccessibleAccountsForAutocomplete || (async () => []),
    // The helper Managers these tests seed are in the allowlist unless a
    // test says otherwise.
    isManagerId: overrides.isManagerId || ((id) => /manager/.test(id)),
    getRaidRequirementList,
    RAID_REQUIREMENT_MAP,
    getGatesForRaid,
    ensureAssignedRaids,
    normalizeAssignedRaid,
    getGateKeys,
    toModeLabel,
  });
  return { factory, User, docs };
}

function makeChar(name, itemLevel, assignedRaids = {}) {
  return {
    id: `${name}-id`,
    name,
    class: "Bard",
    itemLevel,
    assignedRaids,
    tasks: [],
  };
}

function seedUser(docs, accounts, extra = {}) {
  docs.set("user-1", {
    discordId: "user-1",
    ...extra,
    accounts: JSON.parse(JSON.stringify(accounts)),
  });
}

const KAZEROS_HARD = RAID_REQUIREMENT_MAP.kazeros_hard;
const KAZEROS_NORMAL = RAID_REQUIREMENT_MAP.kazeros_normal;
const ARMOCHE_NORMAL = RAID_REQUIREMENT_MAP.armoche_normal;
const ARMOCHE_SOLO = RAID_REQUIREMENT_MAP.armoche_solo;

function makeRaidSetInteraction(values, userId = "user-1", events = []) {
  const replies = [];
  const deferred = [];
  return {
    replies,
    deferred,
    events,
    user: { id: userId },
    options: {
      getString(name) {
        return Object.prototype.hasOwnProperty.call(values, name)
          ? values[name]
          : null;
      },
    },
    async reply(payload) {
      events.push("reply");
      replies.push(payload);
      return payload;
    },
    async deferReply(payload) {
      events.push("deferReply");
      deferred.push(payload);
    },
    async editReply(payload) {
      events.push("editReply");
      replies.push(payload);
      return payload;
    },
  };
}

function getStoredChar(docs, charIndex = 0) {
  return docs.get("user-1").accounts[0].characters[charIndex];
}

function getStoredRaid(docs, raidKey, charIndex = 0) {
  return getStoredChar(docs, charIndex).assignedRaids[raidKey];
}

test("applyRaidSetForDiscordId: complete on fresh raid marks all gates done", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, true);
  assert.equal(result.updated, true);
  assert.equal(result.alreadyComplete, false);
  assert.equal(result.modeResetCount, 0);
  assert.equal(result.displayName, "Cyrano");

  const stored = docs.get("user-1");
  const kaz = stored.accounts[0].characters[0].assignedRaids.kazeros;
  assert.equal(kaz.modeKey, "hard");
  assert.equal(kaz.G1.difficulty, "Hard");
  assert.equal(kaz.G2.difficulty, "Hard");
  assert.ok(Number(kaz.G1.completedDate) > 0);
  assert.ok(Number(kaz.G2.completedDate) > 0);
});

test("applyRaidSetBatchForDiscordId: local-sync can apply multiple entries in one write", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [makeChar("Cyrano", 1730), makeChar("Lyra", 1735)],
    },
  ], { localSyncEnabled: true });

  const results = await factory.applyRaidSetBatchForDiscordId({
    discordId: "user-1",
    requireLocalSyncEnabled: true,
    entries: [
      {
        characterName: "Cyrano",
        rosterName: "Alpha",
        raidMeta: KAZEROS_HARD,
        statusType: "process",
        effectiveGates: ["G1"],
      },
      {
        characterName: "Lyra",
        rosterName: "Alpha",
        raidMeta: KAZEROS_HARD,
        statusType: "process",
        effectiveGates: ["G1", "G2"],
      },
    ],
  });

  assert.equal(results.length, 2);
  assert.equal(results[0].updated, true);
  assert.equal(results[1].updated, true);
  const [cyrano, lyra] = docs.get("user-1").accounts[0].characters;
  assert.equal(cyrano.assignedRaids.kazeros.modeKey, "hard");
  assert.equal(lyra.assignedRaids.kazeros.modeKey, "hard");
  assert.ok(Number(cyrano.assignedRaids.kazeros.G1.completedDate) > 0);
  assert.ok(Number(lyra.assignedRaids.kazeros.G1.completedDate) > 0);
  assert.ok(Number(lyra.assignedRaids.kazeros.G2.completedDate) > 0);
});

test("applyRaidSetForDiscordId: complete short-circuits to alreadyComplete on no-op re-stamp", async () => {
  // Re-stamping completedDate would surface a fresh "Raid Completed" DM
  // even though nothing changed.
  // Short-circuit must fire when every target gate already has
  // completedDate>0 at the selected difficulty AND no mode switch in
  // play.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1730, {
          kazeros: {
            G1: { difficulty: "Hard", completedDate: 111 },
            G2: { difficulty: "Hard", completedDate: 222 },
          },
        }),
      ],
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.alreadyComplete, true);
  assert.equal(result.updated, false);

  // Original timestamps must NOT have been re-stamped.
  const stored = docs.get("user-1");
  const kaz = stored.accounts[0].characters[0].assignedRaids.kazeros;
  assert.equal(kaz.G1.completedDate, 111);
  assert.equal(kaz.G2.completedDate, 222);
});

test("applyRaidSetForDiscordId: process gate marks only that gate done", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "process",
    effectiveGates: ["G1"],
  });

  assert.equal(result.updated, true);
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  assert.ok(Number(kaz.G1.completedDate) > 0, "G1 should be stamped");
  assert.ok(!(Number(kaz.G2.completedDate) > 0), "G2 should remain unstamped");
});

test("handleRaidSetCommand: process gate writes progress and replies with success embed", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);
  const interaction = makeRaidSetInteraction({
    roster: "Alpha",
    character: "Cyrano",
    raid: "kazeros_hard",
    status: "process",
    gate: "G1",
  });

  await factory.handleRaidSetCommand(interaction);

  assert.equal(interaction.events[0], "deferReply");
  assert.equal(interaction.deferred[0].flags, MessageFlags.Ephemeral);
  assert.equal(interaction.replies.length, 1);
  // The same card a clear post in the raid channel gets: the command,
  // the result, then Cyrano's /raid-status card after the write.
  const card = interaction.replies[0].embeds[0].toJSON();
  assert.match(card.title, /Raid Update$/);
  assert.match(card.description, /^💬 `\/raid-set roster:Alpha character:Cyrano raid:\S.* status:process gate:G1`/);
  const cyrano = card.fields.filter((field) => /Cyrano · 1730/.test(field.name));
  assert.equal(cyrano.length, 1);
  assert.match(cyrano[0].value, /Kazeros.* · 1\/2/);
  assert.ok(card.footer.text.length > 0, "the footer says what to do next");
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  assert.ok(Number(kaz.G1.completedDate) > 0, "G1 should be stamped");
  assert.ok(!(Number(kaz.G2.completedDate) > 0), "G2 should remain unstamped");
});

test("handleRaidSetCommand acknowledges before its first user-data lookup", async () => {
  const events = [];
  let backingDocs;
  const { factory, docs } = makeFactory({
    loadUserForAutocomplete: async (discordId) => {
      events.push("loadUser");
      const data = backingDocs.get(discordId);
      return data ? JSON.parse(JSON.stringify(data)) : null;
    },
  });
  backingDocs = docs;
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);
  const interaction = makeRaidSetInteraction({
    roster: "Alpha",
    character: "Cyrano",
    raid: "kazeros_hard",
    status: "process",
    gate: "G1",
  }, "user-1", events);

  await factory.handleRaidSetCommand(interaction);

  assert.deepEqual(events.slice(0, 2), ["deferReply", "loadUser"]);
  assert.equal(interaction.deferred[0].flags, MessageFlags.Ephemeral);
  assert.ok(!events.includes("reply"), "deferred commands must finish with editReply");
});

test("applyRaidSetForDiscordId: reset on completed raid clears every gate", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1730, {
          kazeros: {
            G1: { difficulty: "Hard", completedDate: 111 },
            G2: { difficulty: "Hard", completedDate: 222 },
          },
        }),
      ],
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "reset",
    effectiveGates: [],
  });

  assert.equal(result.updated, true);
  assert.equal(result.alreadyReset, false);
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  assert.equal(kaz.modeKey, "hard");
  assert.equal(kaz.G1.completedDate, null);
  assert.equal(kaz.G2.completedDate, null);
  assert.equal(kaz.G1.difficulty, "Hard");
  assert.equal(kaz.G2.difficulty, "Hard");
});

test("applyRaidSetForDiscordId: reset on already-empty raid short-circuits to alreadyReset", async () => {
  // Without the alreadyReset short-circuit, the Edit DM would tell the
  // user "Artist vừa Reset về 0" for a raid they never touched.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] }, // empty assignedRaids
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "reset",
    effectiveGates: [],
  });

  assert.equal(result.alreadyReset, true);
  assert.equal(result.updated, false);
});

test("applyRaidSetForDiscordId: reset preserves the stored mode preference", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1730, {
          kazeros: {
            modeKey: "normal",
            G1: { difficulty: "Normal", completedDate: 111 },
            G2: { difficulty: "Normal", completedDate: 222 },
          },
        }),
      ],
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "reset",
    effectiveGates: [],
  });

  assert.equal(result.updated, true);
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  assert.equal(kaz.modeKey, "normal");
  assert.equal(kaz.G1.difficulty, "Normal");
  assert.equal(kaz.G2.difficulty, "Normal");
  assert.equal(kaz.G1.completedDate, null);
  assert.equal(kaz.G2.completedDate, null);
});

test("modeKey lifecycle: off-mode Normal clear counts for this week only and reverts after weekly reset", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);

  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_NORMAL,
    statusType: "complete",
    effectiveGates: [],
  });
  const beforeReset = getStoredRaid(docs, "kazeros");
  assert.equal(beforeReset.modeKey, "normal");
  assert.equal(beforeReset.pendingModeKey, "hard");
  assert.equal(beforeReset.pendingModeAuto, true);

  clearCharacterProgress(getStoredChar(docs));

  const kaz = getStoredRaid(docs, "kazeros");
  assert.equal(kaz.modeKey, "hard");
  assert.equal(kaz.pendingModeKey, undefined);
  assert.equal(kaz.pendingModeAuto, undefined);
  assert.equal(kaz.G1.completedDate, null);
  assert.equal(kaz.G2.completedDate, null);
  const status = getStatusRaidsForCharacter(getStoredChar(docs)).find(
    (raid) => raid.raidKey === "kazeros"
  );
  assert.equal(status.modeKey, "hard");
  assert.equal(status.raidName, "Kazeros Hard");
});

test("modeKey lifecycle: configured mode survives repeated off-mode weeks, multi-switches, and full manual reset", async () => {
  const { factory, docs } = makeFactory();
  const SERCA_NIGHTMARE = RAID_REQUIREMENT_MAP.serca_nightmare;
  const SERCA_HARD = RAID_REQUIREMENT_MAP.serca_hard;
  const SERCA_NORMAL = RAID_REQUIREMENT_MAP.serca_normal;
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1750, {
          serca: {
            modeKey: "nightmare",
            G1: { difficulty: "Nightmare", completedDate: null },
            G2: { difficulty: "Nightmare", completedDate: null },
          },
        }),
      ],
    },
  ]);

  // Off-mode Hard clear sets Hard for this week and queues auto-revert to Nightmare.
  const hardResult = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_HARD,
    statusType: "complete",
    effectiveGates: [],
  });
  assert.equal(hardResult.updated, true);
  assert.equal(getStoredRaid(docs, "serca").modeKey, "hard");
  assert.equal(getStoredRaid(docs, "serca").pendingModeKey, "nightmare");
  assert.equal(getStoredRaid(docs, "serca").pendingModeAuto, true);

  // A second mid-week switch (Hard -> Normal) keeps the original Nightmare baseline.
  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_NORMAL,
    statusType: "process",
    effectiveGates: ["G1"],
  });
  assert.equal(getStoredRaid(docs, "serca").modeKey, "normal");
  assert.equal(getStoredRaid(docs, "serca").pendingModeKey, "nightmare");
  assert.equal(getStoredRaid(docs, "serca").pendingModeAuto, true);

  // Manual full reset back to 0/2 restores Nightmare immediately.
  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_NORMAL,
    statusType: "reset",
    effectiveGates: [],
  });
  assert.equal(getStoredRaid(docs, "serca").modeKey, "nightmare");
  assert.equal(getStoredRaid(docs, "serca").pendingModeKey, undefined);
  assert.equal(getStoredRaid(docs, "serca").pendingModeAuto, undefined);

  // Off-mode Hard clear followed by re-clearing Nightmare clears pendingModeKey.
  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_HARD,
    statusType: "complete",
    effectiveGates: [],
  });
  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_NIGHTMARE,
    statusType: "complete",
    effectiveGates: [],
  });
  assert.equal(getStoredRaid(docs, "serca").modeKey, "nightmare");
  assert.equal(getStoredRaid(docs, "serca").pendingModeKey, undefined);
  assert.equal(getStoredRaid(docs, "serca").pendingModeAuto, undefined);

  // After weekly reset, a second off-mode week also reverts cleanly to Nightmare.
  clearCharacterProgress(getStoredChar(docs));
  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: SERCA_HARD,
    statusType: "complete",
    effectiveGates: [],
  });
  clearCharacterProgress(getStoredChar(docs));
  const status = getStatusRaidsForCharacter(getStoredChar(docs)).find(
    (raid) => raid.raidKey === "serca"
  );
  assert.equal(status.modeKey, "nightmare");
  assert.equal(status.raidName, "Serca Nightmare");
  assert.deepEqual(status.completedGateKeys, []);
});

test("modeKey lifecycle: off-mode clear never queues an ineligible catalog default mode", async () => {
  const { factory, docs } = makeFactory();
  const HORIZON_L2 = RAID_REQUIREMENT_MAP.horizon_hard;
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1725)] },
  ]);

  await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: HORIZON_L2,
    statusType: "complete",
    effectiveGates: [],
  });
  const horizon = getStoredRaid(docs, "horizon");
  assert.equal(horizon.modeKey, "hard");
  assert.equal(horizon.pendingModeKey, undefined);
  assert.equal(horizon.pendingModeAuto, undefined);
});

test("applyRaidSetForDiscordId: mode-switch wipes existing different-mode gates and stamps modeResetCount", async () => {
  // Char cleared Kazeros Normal earlier in the week; now /raid-set
  // marks Kazeros Hard. The Normal stamps must be wiped before the
  // Hard write so the char doesn't end up with mixed-mode records
  // (which break the gate-status rollup logic).
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1730, {
          kazeros: {
            G1: { difficulty: "Normal", completedDate: 111 },
            G2: { difficulty: "Normal", completedDate: 222 },
          },
        }),
      ],
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.updated, true);
  assert.equal(result.modeResetCount, 1);
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  // Mode switched + new mode marked done in the same call.
  assert.equal(kaz.G1.difficulty, "Hard");
  assert.equal(kaz.G2.difficulty, "Hard");
  assert.ok(Number(kaz.G1.completedDate) > 0);
  assert.ok(Number(kaz.G2.completedDate) > 0);
});

test("applyRaidSetForDiscordId: same-mode write preserves a queued pending mode", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    {
      accountName: "Alpha",
      characters: [
        makeChar("Cyrano", 1730, {
          armoche: {
            modeKey: "normal",
            pendingModeKey: "hard",
            G1: { difficulty: "Normal", completedDate: null },
            G2: { difficulty: "Normal", completedDate: null },
          },
        }),
      ],
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: ARMOCHE_NORMAL,
    statusType: "process",
    effectiveGates: ["G1"],
  });

  assert.equal(result.updated, true);
  const raid = docs.get("user-1").accounts[0].characters[0].assignedRaids.armoche;
  assert.equal(raid.modeKey, "normal");
  assert.equal(raid.pendingModeKey, "hard");
  assert.equal(raid.G1.difficulty, "Normal");
  assert.ok(Number(raid.G1.completedDate) > 0);
  assert.equal(raid.G2.completedDate, undefined);
});

test("applyRaidSetForDiscordId: noRoster when user has no accounts", async () => {
  const { factory } = makeFactory();
  // No user doc seeded.

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.noRoster, true);
  assert.equal(result.matched, false);
  assert.equal(result.updated, false);
});

// The two write facades share one fresh-load sequence, so each case runs
// against both and gets the same answer.
const RAID_SET_FACADES = [
  ["applyRaidSetForDiscordId", (factory, params) => factory.applyRaidSetForDiscordId(params)],
  [
    "applyRaidSetBatchForDiscordId",
    async (factory, { discordId, currentWeekStartMs, ...entry }) => {
      const [result] = await factory.applyRaidSetBatchForDiscordId({
        discordId,
        currentWeekStartMs,
        entries: [entry],
      });
      return result;
    },
  ],
];

const CYRANO_KAZEROS_G1 = {
  discordId: "user-1",
  characterName: "Cyrano",
  rosterName: "Alpha",
  raidMeta: KAZEROS_HARD,
  effectiveGates: ["G1"],
};

for (const [facadeName, apply] of RAID_SET_FACADES) {
  test(`${facadeName}: a missing user reports noRoster even when the week has moved`, async () => {
    const { factory, docs } = makeFactory();

    // Any positive floor below the current reset start counts as a moved week.
    const result = await apply(factory, {
      ...CYRANO_KAZEROS_G1,
      statusType: "process",
      currentWeekStartMs: 1,
    });

    assert.equal(result.noRoster, true);
    assert.equal(result.outsideCurrentWeek, false);
    assert.equal(docs.size, 0);
  });

  test(`${facadeName}: statusType defaults to process`, async () => {
    const { factory, docs } = makeFactory();
    seedUser(docs, [
      { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
    ]);

    const result = await apply(factory, CYRANO_KAZEROS_G1);

    assert.equal(result.updated, true);
    const raid = getStoredRaid(docs, "kazeros");
    assert.ok(Number(raid.G1.completedDate) > 0);
    assert.equal(raid.G2.completedDate, undefined);
  });

  test(`${facadeName}: the save of a stored document carries the raid change`, async () => {
    const doc = User.hydrate({
      _id: "0123456789abcdef01234567",
      discordId: "user-1",
      accounts: [{
        accountName: "Alpha",
        characters: [{ id: "c1", name: "Cyrano", class: "Bard", itemLevel: 1730, assignedRaids: {} }],
      }],
    });
    let delta = null;
    doc.save = async () => { delta = doc.$getChanges(); };
    const { factory, User: FakeUser } = makeFactory();
    FakeUser.findOne = async () => doc;

    const result = await apply(factory, { ...CYRANO_KAZEROS_G1, statusType: "process" });

    assert.equal(result.updated, true);
    const written = delta.$set["accounts.0.characters.0.assignedRaids"];
    assert.ok(written, "the save writes the changed character's raids");
    assert.ok(Number(written.kazeros.G1.completedDate) > 0);
  });
}

function batchEntry(characterName, raidMeta) {
  return {
    characterName,
    rosterName: "Alpha",
    raidMeta,
    statusType: "process",
    effectiveGates: ["G1"],
  };
}

test("applyRaidSetBatchForDiscordId: every changed character reaches the save of a stored document", async () => {
  const doc = User.hydrate({
    _id: "0123456789abcdef01234567",
    discordId: "user-1",
    accounts: [{
      accountName: "Alpha",
      characters: [
        { id: "c1", name: "Cyrano", class: "Bard", itemLevel: 1730, assignedRaids: {} },
        { id: "c2", name: "Lyra", class: "Bard", itemLevel: 1730, assignedRaids: {} },
      ],
    }],
  });
  let delta = null;
  doc.save = async () => { delta = doc.$getChanges(); };
  const { factory, User: FakeUser } = makeFactory();
  FakeUser.findOne = async () => doc;

  const results = await factory.applyRaidSetBatchForDiscordId({
    discordId: "user-1",
    entries: [
      batchEntry("Cyrano", KAZEROS_HARD),
      batchEntry("Cyrano", RAID_REQUIREMENT_MAP.armoche_hard),
      batchEntry("Lyra", RAID_REQUIREMENT_MAP.serca_hard),
    ],
  });

  assert.deepEqual(results.map((result) => result.updated), [true, true, true]);
  const cyrano = delta.$set["accounts.0.characters.0.assignedRaids"];
  const lyra = delta.$set["accounts.0.characters.1.assignedRaids"];
  assert.ok(Number(cyrano.kazeros.G1.completedDate) > 0);
  assert.ok(Number(cyrano.armoche.G1.completedDate) > 0);
  assert.ok(Number(lyra.serca.G1.completedDate) > 0);
});

// Replays the $set, $unset and $inc paths that doc.$getChanges() emits for
// these tests onto a plain copy of the stored document, so a test can compare
// what a save writes with the in-memory document.
function replayDelta(stored, delta) {
  const operators = {
    $set: (parent, key, value) => { parent[key] = JSON.parse(JSON.stringify(value)); },
    $unset: (parent, key) => { delete parent[key]; },
    $inc: (parent, key, by) => { parent[key] = (parent[key] || 0) + by; },
  };
  assert.deepEqual(
    Object.keys(delta).filter((operator) => !operators[operator]),
    [],
    "the replay understands every operator in the delta"
  );
  const replayed = JSON.parse(JSON.stringify(stored));
  for (const [operator, fields] of Object.entries(delta)) {
    for (const [path, value] of Object.entries(fields)) {
      const keys = path.split(".");
      const last = keys.pop();
      operators[operator](keys.reduce((node, key) => node[key], replayed), last, value);
    }
  }
  return replayed;
}

test("applyRaidSetBatchForDiscordId: the save of a stored document carries the week reset beside the raid changes", async () => {
  const staleTask = (id) => ({ id, completions: 3, completionDate: 7 });
  const doc = User.hydrate({
    _id: "0123456789abcdef01234567",
    discordId: "user-1",
    weeklyResetKey: "2000-W01",
    accounts: [
      {
        accountName: "Alpha",
        characters: [
          {
            id: "c1",
            name: "Cyrano",
            class: "Bard",
            itemLevel: 1730,
            assignedRaids: {
              kazeros: {
                modeKey: "normal",
                G1: { difficulty: "Normal", completedDate: 5 },
                G2: { difficulty: "Normal", completedDate: 6 },
              },
            },
            tasks: [staleTask("t1")],
          },
          { id: "c2", name: "Lyra", class: "Bard", itemLevel: 1730, assignedRaids: {}, tasks: [staleTask("t2")] },
        ],
      },
      {
        accountName: "Beta",
        characters: [
          { id: "c3", name: "Mira", class: "Bard", itemLevel: 1730, assignedRaids: {}, tasks: [staleTask("t3")] },
        ],
      },
    ],
  });
  // Unminimized, so an empty assignedRaids reads the same as the delta writes it.
  const snapshot = () => JSON.parse(JSON.stringify(doc.toObject({ minimize: false })));
  const stored = snapshot();
  let delta = null;
  doc.save = async () => { delta = doc.$getChanges(); };
  const { factory, User: FakeUser } = makeFactory({ ensureFreshWeek });
  FakeUser.findOne = async () => doc;

  const results = await factory.applyRaidSetBatchForDiscordId({
    discordId: "user-1",
    entries: [
      batchEntry("Cyrano", RAID_REQUIREMENT_MAP.armoche_hard),
      batchEntry("Lyra", RAID_REQUIREMENT_MAP.serca_hard),
    ],
  });

  assert.deepEqual(results.map((result) => result.updated), [true, true]);
  const inMemory = snapshot();
  assert.notEqual(inMemory.weeklyResetKey, "2000-W01");
  const characters = inMemory.accounts.flatMap((account) => account.characters);
  for (const character of characters) {
    const [task] = character.tasks;
    assert.deepEqual([task.completions, task.completionDate], [0, null]);
  }
  assert.ok(!characters[0].assignedRaids.kazeros.G1.completedDate, "the stale raid clear is gone");
  assert.ok(Number(characters[0].assignedRaids.armoche.G1.completedDate) > 0);
  assert.ok(Number(characters[1].assignedRaids.serca.G1.completedDate) > 0);

  // Nothing set in memory, by the reset or the raid changes, may be missing
  // from what the save writes.
  const replayed = replayDelta(stored, delta);
  assert.deepEqual(replayed.accounts, inMemory.accounts);
  assert.equal(replayed.weeklyResetKey, inMemory.weeklyResetKey);
});

test("applyRaidSetForDiscordId: local-sync guard blocks stale POST writes after reset", async () => {
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{ accountName: "Roster", characters: [makeChar("Cyrano", 1730)] }],
    { localSyncEnabled: false }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: KAZEROS_HARD,
    statusType: "process",
    effectiveGates: ["G1"],
    requireLocalSyncEnabled: true,
  });

  assert.equal(result.syncDisabled, true);
  assert.equal(result.updated, false);
  const stored = docs.get("user-1");
  assert.equal(stored.accounts[0].characters[0].assignedRaids?.kazeros?.G1, undefined);
});

test("applyRaidSetForDiscordId: party propagation protects a raid after any current-week progress", async () => {
  const currentWeekStartMs = Date.now() - 10_000;
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{
      accountName: "Roster",
      characters: [makeChar("Cyrano", 1730, {
        kazeros: {
          modeKey: "hard",
          G1: { difficulty: "Hard", completedDate: currentWeekStartMs + 1 },
          G2: { difficulty: "Hard", completedDate: null },
        },
      })],
    }],
    { localSyncEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: KAZEROS_HARD,
    statusType: "process",
    effectiveGates: ["G1", "G2"],
    requireRaidUntouched: true,
    currentWeekStartMs,
  });

  assert.equal(result.progressProtected, true);
  assert.equal(result.updated, false);
  assert.equal(getStoredRaid(docs, "kazeros").G2.completedDate, null);
});

test("applyRaidSetForDiscordId: previous-week progress does not block party propagation", async () => {
  const currentWeekStartMs = Date.now() - 10_000;
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{
      accountName: "Roster",
      characters: [makeChar("Cyrano", 1730, {
        kazeros: {
          modeKey: "hard",
          G1: { difficulty: "Hard", completedDate: currentWeekStartMs - 1 },
          G2: { difficulty: "Hard", completedDate: null },
        },
      })],
    }],
    { autoManageEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: KAZEROS_HARD,
    statusType: "process",
    effectiveGates: ["G1", "G2"],
    requireRaidUntouched: true,
    currentWeekStartMs,
  });

  assert.equal(result.progressProtected, false);
  assert.equal(result.updated, true);
  assert.ok(Number(getStoredRaid(docs, "kazeros").G2.completedDate) >= currentWeekStartMs);
});

test("applyRaidSetForDiscordId: Solo companion requires auto-sync on the fresh user doc", async () => {
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{ accountName: "Roster", characters: [makeChar("Cyrano", 1730)] }],
    { autoManageEnabled: false }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: ARMOCHE_SOLO,
    statusType: "process",
    effectiveGates: ["G1"],
    requiredCompanionScope: "solo",
  });

  assert.equal(result.syncDisabled, true);
  assert.equal(result.syncDisabledReason, "auto_sync_disabled");
  assert.equal(result.updated, false);
});

test("applyRaidSetForDiscordId: Solo companion cannot write a non-Solo raid mode", async () => {
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{ accountName: "Roster", characters: [makeChar("Cyrano", 1730)] }],
    { autoManageEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: ARMOCHE_NORMAL,
    statusType: "process",
    effectiveGates: ["G1"],
    requiredCompanionScope: "solo",
  });

  assert.equal(result.scopeNotAllowed, true);
  assert.equal(result.updated, false);
});

test("applyRaidSetForDiscordId: Solo companion preserves positive progress in another mode", async () => {
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{
      accountName: "Roster",
      characters: [makeChar("Cyrano", 1730, {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: Date.now() },
          G2: { difficulty: "Normal", completedDate: null },
        },
      })],
    }],
    { autoManageEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: ARMOCHE_SOLO,
    statusType: "process",
    effectiveGates: ["G1", "G2"],
    requiredCompanionScope: "solo",
  });

  assert.equal(result.progressConflict, true);
  assert.equal(result.updated, false);
  const raid = docs.get("user-1").accounts[0].characters[0].assignedRaids.armoche;
  assert.equal(raid.modeKey, "normal");
  assert.ok(Number(raid.G1.completedDate) > 0);
});

test("applyRaidSetForDiscordId: Solo companion ignores stale progress even when reset key is current", async () => {
  const currentWeekStartMs = Date.now() - 10_000;
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{
      accountName: "Roster",
      characters: [makeChar("Cyrano", 1730, {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: currentWeekStartMs - 1 },
          G2: { difficulty: "Normal", completedDate: null },
        },
      })],
    }],
    { autoManageEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: ARMOCHE_SOLO,
    statusType: "process",
    effectiveGates: ["G1", "G2"],
    requiredCompanionScope: "solo",
    currentWeekStartMs,
  });

  assert.equal(result.progressConflict, false);
  assert.equal(result.updated, true);
  const raid = docs.get("user-1").accounts[0].characters[0].assignedRaids.armoche;
  assert.equal(raid.modeKey, "solo");
  assert.ok(Number(raid.G1.completedDate) >= currentWeekStartMs);
  assert.ok(Number(raid.G2.completedDate) >= currentWeekStartMs);
});

test("applyRaidSetForDiscordId: same-mode stale gates do not short-circuit a current Solo clear", async () => {
  const currentWeekStartMs = Date.now() - 10_000;
  const { factory, docs } = makeFactory();
  seedUser(
    docs,
    [{
      accountName: "Roster",
      characters: [makeChar("Cyrano", 1730, {
        armoche: {
          modeKey: "solo",
          G1: { difficulty: "Solo", completedDate: currentWeekStartMs - 2 },
          G2: { difficulty: "Solo", completedDate: currentWeekStartMs - 1 },
        },
      })],
    }],
    { autoManageEnabled: true }
  );

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    raidMeta: ARMOCHE_SOLO,
    statusType: "process",
    effectiveGates: ["G1", "G2"],
    requiredCompanionScope: "solo",
    currentWeekStartMs,
  });

  assert.equal(result.alreadyComplete, false);
  assert.equal(result.updated, true);
  const raid = docs.get("user-1").accounts[0].characters[0].assignedRaids.armoche;
  assert.ok(Number(raid.G1.completedDate) >= currentWeekStartMs);
  assert.ok(Number(raid.G2.completedDate) >= currentWeekStartMs);
});

test("applyRaidSetForDiscordId: char not found returns matched=false without touching state", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Bardella", // not in roster
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, false);
  assert.equal(result.updated, false);
  assert.equal(result.noRoster, false);
});

test("applyRaidSetForDiscordId: ineligible itemLevel surfaces ineligibleItemLevel and skips write", async () => {
  // Char at iLvl 1720 trying Kazeros Hard (min 1730): must reject
  // without writing.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("LowGear", 1720)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "LowGear",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, true);
  assert.equal(result.updated, false);
  assert.equal(result.ineligibleItemLevel, 1720);
});

test("applyRaidSetForDiscordId: rosterName scopes lookup so same-named chars across rosters don't collide", async () => {
  // User has TWO accounts both with a char named "Cyrano". Without
  // roster scoping, the first-by-iteration match would always hit
  // account[0]'s char regardless of which roster the user picked.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1700)] }, // ineligible for Hard
    { accountName: "Bravo", characters: [makeChar("Cyrano", 1740)] }, // eligible for Hard
  ]);

  // Target the Bravo Cyrano explicitly via rosterName.
  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Bravo",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, true);
  assert.equal(result.updated, true);
  // Bravo's Cyrano got the stamp; Alpha's stayed clean.
  const stored = docs.get("user-1");
  const alphaCyrano = stored.accounts[0].characters[0];
  const bravoCyrano = stored.accounts[1].characters[0];
  assert.ok(!(Number(alphaCyrano.assignedRaids?.kazeros?.G1?.completedDate) > 0));
  assert.ok(Number(bravoCyrano.assignedRaids.kazeros.G1.completedDate) > 0);
});

test("applyRaidSetForDiscordId: null rosterName falls back to first-by-iteration (text-monitor path)", async () => {
  // Text-channel parser only has the char name (no roster context). This
  // path must still resolve to a character (first match wins).
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1740)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: null, // text-monitor path
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, true);
  assert.equal(result.updated, true);
});

test("applyRaidSetForDiscordId: characterName matching is case-insensitive (text-monitor lowercases)", async () => {
  // Text-channel monitor parser lowercases char names for alias matching;
  // applyRaidSetForDiscordId must still find the char even when the
  // input case mismatches the saved case. The displayName field returns
  // the saved case so the embed reads correctly.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1740)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "cyrano", // lowercased
    rosterName: null,
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.matched, true);
  assert.equal(result.displayName, "Cyrano", "should return saved-case display name");
});

test("applyRaidSetForDiscordId: complete cumulative: process G2 marks G1 too via mark-target list", async () => {
  // Lost Ark sequential progression: process G2 means G1 was cleared
  // first. The /raid-set command and text monitor pre-compute the
  // effectiveGates list as G1..G_N for cumulative semantics. Test that
  // applyRaidSetForDiscordId honors whatever gate list it gets; the
  // cumulative expansion is the caller's responsibility.
  const { factory, docs } = makeFactory();
  seedUser(docs, [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_HARD,
    statusType: "process",
    effectiveGates: ["G1", "G2"], // caller passes cumulative list
  });

  assert.equal(result.updated, true);
  const kaz = docs.get("user-1").accounts[0].characters[0].assignedRaids.kazeros;
  assert.ok(Number(kaz.G1.completedDate) > 0);
  assert.ok(Number(kaz.G2.completedDate) > 0);
});

// ---------------------------------------------------------------------------
// normalizeAssignedRaid: auto-upgrade to best-eligible mode when iLvl bumps
// ---------------------------------------------------------------------------

test("normalizeAssignedRaid: auto-upgrades stale Normal stamp to Hard when iLvl now qualifies", () => {
  // Bug surfaced by Traine: char crossed the 1720 Act 4 Hard threshold
  // but Act 4 still rendered as Normal. Cause: a previous /raid-add-roster
  // (or /raid-edit-roster Confirm) at sub-threshold iLvl stamped
  // assignedRaids.armoche.G1.difficulty="Normal", and bible refresh's
  // iLvl bump never recomputed assignedRaids. normalizeAssignedRaid
  // had been preferring the stored G1.difficulty over the
  // best-eligible fallback for the no-completion case, which made the
  // upgrade impossible without manual /raid-set intervention. Pin the
  // fix: with no completion stamped and stored mode below the best
  // eligible mode, the canonical difficulty should auto-bump up to
  // match the current iLvl tier.
  const stale = {
    G1: { difficulty: "Normal", completedDate: undefined },
    G2: { difficulty: "Normal", completedDate: undefined },
  };
  // armoche Hard threshold = 1720 in RAID_REQUIREMENT_MAP. Pass "Hard"
  // as the fallback (== best-eligible at this iLvl) and confirm both
  // gates flip to Hard.
  const result = normalizeAssignedRaid(stale, "Hard", "armoche");
  assert.equal(result.G1.difficulty, "Hard");
  assert.equal(result.G2.difficulty, "Hard");
});

test("normalizeAssignedRaid: raid-level modeKey preserves lower-mode preference after reset", () => {
  const preferredNormal = {
    modeKey: "normal",
    G1: { difficulty: "Normal", completedDate: null },
    G2: { difficulty: "Normal", completedDate: null },
  };
  const result = normalizeAssignedRaid(preferredNormal, "Hard", "armoche");
  assert.equal(result.modeKey, "normal");
  assert.equal(result.G1.difficulty, "Normal");
  assert.equal(result.G2.difficulty, "Normal");
});

test("normalizeAssignedRaid: normalizes legacy goldDisabled to goldOverride exclude", () => {
  const source = {
    modeKey: "hard",
    goldDisabled: true,
    G1: { difficulty: "Hard", completedDate: null },
    G2: { difficulty: "Hard", completedDate: null },
  };
  const result = normalizeAssignedRaid(source, "Hard", "armoche");
  assert.equal(result.goldOverride, "exclude");
  assert.equal(result.modeKey, "hard");
});

test("normalizeAssignedRaid: preserves raid-level goldOverride include", () => {
  const source = {
    modeKey: "hard",
    goldOverride: "include",
    G1: { difficulty: "Hard", completedDate: null },
    G2: { difficulty: "Hard", completedDate: null },
  };
  const result = normalizeAssignedRaid(source, "Hard", "armoche");
  assert.equal(result.goldOverride, "include");
  assert.equal(result.modeKey, "hard");
});

test("clearCharacterProgress: preserves goldOverride across weekly reset and cleans legacy flags", () => {
  const character = {
    assignedRaids: {
      armoche: {
        goldOverride: "exclude",
        goldDisabled: true,
        goldForced: true,
        G1: { difficulty: "Hard", completedDate: 111 },
        G2: { difficulty: "Hard", completedDate: 222 },
      },
      horizon: {
        goldOverride: "include",
        G1: { difficulty: "Nightmare", completedDate: 333 },
        G2: { difficulty: "Nightmare", completedDate: 444 },
      },
    },
    tasks: [],
  };

  clearCharacterProgress(character);
  assert.equal(character.assignedRaids.armoche.goldOverride, "exclude");
  assert.equal(character.assignedRaids.armoche.goldDisabled, undefined);
  assert.equal(character.assignedRaids.armoche.goldForced, undefined);
  assert.equal(character.assignedRaids.armoche.G1.completedDate, null);
  assert.equal(character.assignedRaids.armoche.G2.completedDate, null);
  assert.equal(character.assignedRaids.horizon.goldOverride, "include");
  assert.equal(character.assignedRaids.horizon.G1.completedDate, null);
  assert.equal(character.assignedRaids.horizon.G2.completedDate, null);
});

// A real User document, because `delete` on the strict:false assignedRaids
// subdoc behaves differently from a plain object: toObject() shows what save()
// would write.
for (const pendingModeKey of [undefined, "hard"]) {
  test(`clearCharacterProgress preserves goldOverride and clears legacy flags on a real User document (pending=${pendingModeKey || "none"})`, () => {
    const doc = new User({
      discordId: "reset-user",
      accounts: [{
        accountName: "Roster",
        characters: [{
          id: "c1",
          name: "Aki",
          class: "Bard",
          itemLevel: 1730,
          assignedRaids: {
            armoche: {
              modeKey: "normal",
              ...(pendingModeKey ? { pendingModeKey } : {}),
              goldOverride: "exclude",
              goldDisabled: true,
              goldForced: true,
              G1: { difficulty: "Normal", completedDate: 111 },
              G2: { difficulty: "Normal", completedDate: 222 },
            },
          },
        }],
      }],
    });

    clearCharacterProgress(doc.accounts[0].characters[0]);

    const raid = doc.toObject().accounts[0].characters[0].assignedRaids.armoche;
    assert.equal(raid.goldOverride, "exclude");
    assert.equal(raid.goldDisabled, undefined);
    assert.equal(raid.goldForced, undefined);
    assert.equal(raid.G1.completedDate, null);
    assert.equal(raid.modeKey, pendingModeKey || "normal");
  });
}

test("clearCharacterProgress keeps goldOverride in the save delta while dropping legacy flags on a stored document", () => {
  const doc = User.hydrate({
    _id: "0123456789abcdef01234567",
    discordId: "reset-user",
    accounts: [{
      accountName: "Roster",
      characters: [{
        id: "c1",
        name: "Aki",
        class: "Bard",
        itemLevel: 1730,
        assignedRaids: {
          armoche: {
            modeKey: "normal",
            goldOverride: "exclude",
            goldDisabled: true,
            goldForced: true,
            G1: { difficulty: "Normal", completedDate: 111 },
          },
        },
      }],
    }],
  });

  clearCharacterProgress(doc.accounts[0].characters[0]);

  const sets = doc.$getChanges().$set || {};
  const raidPath = "accounts.0.characters.0.assignedRaids";
  const written = sets[raidPath]?.armoche ?? sets[`${raidPath}.armoche`];
  assert.ok(written, "the save rewrites the raid so gate resets and legacy cleanup reach MongoDB");
  assert.equal(written.goldOverride, "exclude");
  assert.equal(written.goldDisabled, undefined);
  assert.equal(written.goldForced, undefined);
});

test("normalizeAssignedRaid: preserves over-tier stamped difficulty (no auto-downgrade)", () => {
  // Inverse of the auto-upgrade case: an over-tier stored difficulty
  // (e.g. Hard manually stamped via /raid-set on a 1700 char that
  // wouldn't actually clear it in-game) may be a deliberate user
  // choice. Auto-downgrading it on every read would silently overwrite
  // intent. Only auto-promote, never auto-demote.
  const stale = {
    G1: { difficulty: "Hard", completedDate: undefined },
    G2: { difficulty: "Hard", completedDate: undefined },
  };
  const result = normalizeAssignedRaid(stale, "Normal", "armoche");
  assert.equal(result.G1.difficulty, "Hard");
  assert.equal(result.G2.difficulty, "Hard");
});

test("normalizeAssignedRaid: in-progress completion locks mode against auto-upgrade", () => {
  // If the player has actually cleared a gate at the lower mode this
  // week, weekly lockout makes the cleared mode the only option until
  // reset. Auto-upgrading would silently invalidate the completion
  // (Lost Ark weekly entries are mode-scoped). The diffTally branch
  // already handled this case, but the regression test pins the
  // contract so refactors can't accidentally drop it.
  const partiallyCleared = {
    G1: { difficulty: "Normal", completedDate: 1700000000000 }, // done
    G2: { difficulty: "Normal", completedDate: undefined },
  };
  const result = normalizeAssignedRaid(partiallyCleared, "Hard", "armoche");
  assert.equal(result.G1.difficulty, "Normal", "completed Normal mode wins over Hard fallback");
  assert.equal(result.G2.difficulty, "Normal", "G2 inherits the canonical mode for coherence");
  assert.ok(Number(result.G1.completedDate) > 0, "G1 completion preserved");
});

// ---------------------------------------------------------------------------
// resolveRosterOwner: helper-Manager routing for /raid-set
// ---------------------------------------------------------------------------
//
// Manager M runs `/raid-add-roster target:U` -> account stamped with
// `registeredBy = M`. Later when M runs `/raid-set`, the resolver lets M
// edit U's progress while M is still in RAID_MANAGER_ID. These tests
// pin the four branches (own match, helper match, miss, ambiguous) so a
// future refactor of the lookup order or label preference can't silently
// change semantics.

function seedUserAccounts(docs, discordId, accounts, identityFields = {}) {
  docs.set(discordId, {
    discordId,
    discordUsername: identityFields.discordUsername || "",
    discordGlobalName: identityFields.discordGlobalName || "",
    discordDisplayName: identityFields.discordDisplayName || "",
    accounts: JSON.parse(JSON.stringify(accounts)),
  });
}

test("resolveRosterOwner: own-roster match returns executor as owner with actingForOther=false", async () => {
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);
  const resolved = await factory.resolveRosterOwner("manager-1", "Alpha");
  assert.equal(resolved.ownerDiscordId, "manager-1");
  assert.equal(resolved.actingForOther, false);
  assert.equal(resolved.account.accountName, "Alpha");
  assert.equal(resolved.ambiguous, undefined);
});

test("resolveRosterOwner: helper-added roster routes the manager to the registered user's doc", async () => {
  const { factory, docs } = makeFactory();
  // Manager-1 has no own roster but registered Bravo for User-2.
  seedUserAccounts(docs, "manager-1", []);
  seedUserAccounts(
    docs,
    "user-2",
    [
      {
        accountName: "Bravo",
        characters: [makeChar("Senko", 1740)],
        registeredBy: "manager-1",
      },
    ],
    { discordDisplayName: "Senko-chan" }
  );
  const resolved = await factory.resolveRosterOwner("manager-1", "Bravo");
  assert.equal(resolved.ownerDiscordId, "user-2");
  assert.equal(resolved.actingForOther, true);
  assert.equal(resolved.ownerLabel, "Senko-chan");
  assert.equal(resolved.account.accountName, "Bravo");
});

test("resolveRosterOwner: own match wins when same accountName exists in both own + helper-added", async () => {
  // Defensive ordering: if a Manager somehow has an account with the same
  // name as one they registered for someone else (rare across-region
  // edge case), the executor's own roster takes precedence so they
  // can't accidentally write to the wrong user.
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);
  seedUserAccounts(docs, "user-2", [
    {
      accountName: "Alpha",
      characters: [makeChar("Senko", 1740)],
      registeredBy: "manager-1",
    },
  ]);
  const resolved = await factory.resolveRosterOwner("manager-1", "Alpha");
  assert.equal(resolved.ownerDiscordId, "manager-1");
  assert.equal(resolved.actingForOther, false);
});

test("resolveRosterOwner: roster not found in own or helper-added returns null", async () => {
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", [
    { accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] },
  ]);
  const resolved = await factory.resolveRosterOwner("manager-1", "NonExistent");
  assert.equal(resolved, null);
});

test("resolveRosterOwner: same accountName registered for two different users returns ambiguous", async () => {
  // Pathological cross-region case: char names should be unique within a
  // region, but if a Manager registered "Belmont" for U1 (NA) and another
  // "Belmont" for U2 (different region or LA name reuse after deletion),
  // the resolver must NOT silently pick one - surface ambiguity so the
  // command reply can tell the executor to clean up.
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", []);
  seedUserAccounts(
    docs,
    "user-2",
    [
      {
        accountName: "Belmont",
        characters: [makeChar("Belmont", 1740)],
        registeredBy: "manager-1",
      },
    ],
    { discordDisplayName: "User Two" }
  );
  seedUserAccounts(
    docs,
    "user-3",
    [
      {
        accountName: "Belmont",
        characters: [makeChar("Belmont", 1730)],
        registeredBy: "manager-1",
      },
    ],
    { discordDisplayName: "User Three" }
  );
  const resolved = await factory.resolveRosterOwner("manager-1", "Belmont");
  assert.equal(resolved.ambiguous, true);
  assert.equal(resolved.matches.length, 2);
  const ownerIds = resolved.matches.map((m) => m.ownerDiscordId).sort();
  assert.deepEqual(ownerIds, ["user-2", "user-3"]);
});

test("resolveRosterOwner starts helper/share lookups together and reuses shared ownerDoc", async () => {
  const ownerDoc = {
    discordId: "owner-1",
    discordDisplayName: "Owner One",
    accounts: [{ accountName: "Shared", characters: [] }],
  };
  let releaseRegistered;
  let accessibleStarted = false;
  let accessibleOptions = null;
  const { factory } = makeFactory({
    isManagerId: () => true,
    loadUserForAutocomplete: async () => ({ accounts: [] }),
    loadAccountsRegisteredBy: async () => new Promise((resolve) => {
      releaseRegistered = resolve;
    }),
    getAccessibleAccounts: async (_executorId, options) => {
      accessibleStarted = true;
      accessibleOptions = options;
      return [{
        ownerDiscordId: "owner-1",
        ownerLabel: "Owner One",
        accountName: "Shared",
        account: ownerDoc.accounts[0],
        ownerDoc,
        accessLevel: "edit",
        isOwn: false,
      }];
    },
  });

  const pending = factory.resolveRosterOwner("viewer-1", "Shared");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accessibleStarted, true, "share lookup should overlap the helper lookup");
  releaseRegistered([]);

  const resolved = await pending;
  assert.deepEqual(accessibleOptions, { includeOwn: false });
  assert.equal(resolved.ownerDoc, ownerDoc);
  assert.equal(resolved.account, ownerDoc.accounts[0]);
  assert.equal(resolved.viaShare, true);
});

test("resolveRosterOwner prefers an edit share over a view share with the same roster name", async () => {
  const shareFrom = (ownerDiscordId, accessLevel) => {
    const ownerDoc = { discordId: ownerDiscordId, accounts: [{ accountName: "Shared", characters: [] }] };
    return {
      ownerDiscordId, ownerLabel: ownerDiscordId, accountName: "Shared", account: ownerDoc.accounts[0],
      ownerDoc, accessLevel, isOwn: false,
    };
  };
  const { factory } = makeFactory({
    isManagerId: () => true,
    loadUserForAutocomplete: async () => ({ accounts: [] }),
    loadAccountsRegisteredBy: async () => [],
    getAccessibleAccounts: async () => [shareFrom("viewer-owner", "view"), shareFrom("editor-owner", "edit")],
  });

  const resolved = await factory.resolveRosterOwner("grantee-1", "Shared");

  assert.equal(resolved.ownerDiscordId, "editor-owner");
  assert.equal(resolved.shareLevel, "edit");
});

test("resolveRosterOwner: empty rosterName returns null without DB calls", async () => {
  let loadCalled = false;
  const { factory } = makeFactory({
    loadUserForAutocomplete: async () => {
      loadCalled = true;
      return null;
    },
  });
  const resolved = await factory.resolveRosterOwner("manager-1", "");
  assert.equal(resolved, null);
  assert.equal(loadCalled, false, "should short-circuit before any DB read");
});

test("applyRaidSetForDiscordId via helper-Manager flow: write lands on registered user, not executor", async () => {
  // End-to-end sanity check that the resolver + write path agree: even
  // if Manager M is the executor, the actual save target is User U's
  // doc (the owner of the helper-added account). M's doc must stay
  // untouched.
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", [
    { accountName: "Manager-Own", characters: [makeChar("MgrChar", 1730)] },
  ]);
  seedUserAccounts(docs, "user-2", [
    {
      accountName: "TargetRoster",
      characters: [makeChar("Senko", 1740)],
      registeredBy: "manager-1",
    },
  ]);

  // Manager-1 picks "TargetRoster" -> resolves to user-2 -> write lands
  // on user-2.
  const resolved = await factory.resolveRosterOwner(
    "manager-1",
    "TargetRoster"
  );
  assert.equal(resolved.actingForOther, true);
  const result = await factory.applyRaidSetForDiscordId({
    discordId: resolved.ownerDiscordId,
    executorId: "manager-1",
    characterName: "Senko",
    rosterName: "TargetRoster",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });
  assert.equal(result.matched, true);
  assert.equal(result.updated, true);

  // Target's roster got the stamp; manager's own roster is untouched.
  const target = docs.get("user-2");
  const targetKaz = target.accounts[0].characters[0].assignedRaids.kazeros;
  assert.ok(Number(targetKaz.G1.completedDate) > 0);
  assert.ok(Number(targetKaz.G2.completedDate) > 0);

  const manager = docs.get("manager-1");
  const mgrChar = manager.accounts[0].characters[0];
  assert.ok(
    !mgrChar.assignedRaids ||
      !Number(mgrChar.assignedRaids?.kazeros?.G1?.completedDate),
    "manager's own roster must remain unchanged"
  );
});

test("applyRaidSetForDiscordId via helper-Manager flow: re-checks registeredBy before writing", async () => {
  // Resolve happens before the save retry closure. If the target roster is
  // removed/re-added or its helper ownership changes in between, the write
  // path must re-check registeredBy on the fresh doc and refuse to stamp.
  const { factory, docs } = makeFactory();
  seedUserAccounts(docs, "manager-1", []);
  seedUserAccounts(docs, "user-2", [
    {
      accountName: "TargetRoster",
      characters: [makeChar("Senko", 1740)],
      registeredBy: "manager-1",
    },
  ]);

  const resolved = await factory.resolveRosterOwner(
    "manager-1",
    "TargetRoster"
  );
  assert.equal(resolved.actingForOther, true);

  // Simulate a race after resolveRosterOwner: same owner doc and same roster
  // name still exist, but this account is no longer authorized for manager-1.
  seedUserAccounts(docs, "user-2", [
    {
      accountName: "TargetRoster",
      characters: [makeChar("Senko", 1740)],
      registeredBy: "other-manager",
    },
  ]);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: resolved.ownerDiscordId,
    executorId: "manager-1",
    characterName: "Senko",
    rosterName: "TargetRoster",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });

  assert.equal(result.authLost, true);
  assert.equal(result.updated, false);
  assert.equal(result.matched, false);

  const target = docs.get("user-2");
  const targetKaz = target.accounts[0].characters[0].assignedRaids?.kazeros;
  assert.ok(
    !Number(targetKaz?.G1?.completedDate),
    "stale helper authorization must not stamp the target roster"
  );
});

test("a Manager removed from RAID_MANAGER_ID keeps their own roster but loses helper-added ones", async () => {
  const { factory, docs } = makeFactory({ isManagerId: () => false });
  seedUserAccounts(docs, "manager-1", [
    { accountName: "Own", characters: [makeChar("Cyrano", 1730)] },
  ]);
  seedUserAccounts(docs, "user-2", [
    { accountName: "TargetRoster", characters: [makeChar("Senko", 1740)], registeredBy: "manager-1" },
  ]);

  assert.equal((await factory.resolveRosterOwner("manager-1", "Own")).actingForOther, false);
  assert.equal(await factory.resolveRosterOwner("manager-1", "TargetRoster"), null);

  const result = await factory.applyRaidSetForDiscordId({
    discordId: "user-2",
    executorId: "manager-1",
    characterName: "Senko",
    rosterName: "TargetRoster",
    raidMeta: KAZEROS_HARD,
    statusType: "complete",
    effectiveGates: [],
  });
  assert.equal(result.authLost, true);
  assert.equal(result.updated, false);
  assert.ok(!Number(docs.get("user-2").accounts[0].characters[0].assignedRaids?.kazeros?.G1?.completedDate));
});

// ---------------------------------------------------------------------------
// normalizeAssignedRaid: auto-upgrade to best-eligible mode when iLvl bumps
// ---------------------------------------------------------------------------

test("normalizeAssignedRaid: empty stored difficulty falls back to best-eligible", () => {
  // Fresh char path: assignedRaid is `{}` (or missing G1/G2 difficulty
  // strings). With nothing to preserve, the best-eligible fallback is
  // the natural choice.
  const result = normalizeAssignedRaid({}, "Hard", "armoche");
  assert.equal(result.G1.difficulty, "Hard");
  assert.equal(result.G2.difficulty, "Hard");
});

// The raid channel's `done` names no mode: the writer finishes the mode the
// character already has.
const KAZEROS_DONE = Object.freeze({
  raidKey: "kazeros",
  modeKey: null,
  label: "Kazeros",
  minItemLevel: 0,
  useCurrentMode: true,
});

function applyDone(factory) {
  return factory.applyRaidSetForDiscordId({
    discordId: "user-1",
    characterName: "Cyrano",
    rosterName: "Alpha",
    raidMeta: KAZEROS_DONE,
    statusType: "complete",
    effectiveGates: [],
  });
}

test("applyRaidSetForDiscordId: useCurrentMode finishes the stored mode without switching it", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [{ accountName: "Alpha", characters: [makeChar("Cyrano", 1730, {
    kazeros: {
      modeKey: "normal",
      G1: { difficulty: "Normal", completedDate: Date.now() },
      G2: { difficulty: "Normal", completedDate: null },
    },
  })] }]);

  const result = await applyDone(factory);

  assert.equal(result.updated, true);
  assert.equal(result.modeResetCount, 0);
  assert.deepEqual(result.resolvedRaidMeta, {
    raidKey: "kazeros",
    modeKey: "normal",
    label: KAZEROS_NORMAL.label,
    minItemLevel: KAZEROS_NORMAL.minItemLevel,
  });
  const kaz = getStoredRaid(docs, "kazeros");
  assert.equal(kaz.modeKey, "normal");
  assert.equal(kaz.G1.difficulty, "Normal");
  assert.equal(kaz.G2.difficulty, "Normal");
  assert.ok(Number(kaz.G1.completedDate) > 0);
  assert.ok(Number(kaz.G2.completedDate) > 0);
});

test("applyRaidSetForDiscordId: useCurrentMode on an untouched raid uses the mode the card shows", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [{ accountName: "Alpha", characters: [makeChar("Cyrano", 1730)] }]);

  const result = await applyDone(factory);

  assert.equal(result.updated, true);
  assert.equal(result.resolvedRaidMeta.modeKey, "hard");
  assert.equal(getStoredRaid(docs, "kazeros").modeKey, "hard");
  assert.equal(getStoredRaid(docs, "kazeros").G2.difficulty, "Hard");
});

test("applyRaidSetForDiscordId: useCurrentMode on a finished raid reports it already complete", async () => {
  const { factory, docs } = makeFactory();
  const doneAt = Date.now();
  seedUser(docs, [{ accountName: "Alpha", characters: [makeChar("Cyrano", 1730, {
    kazeros: {
      modeKey: "hard",
      G1: { difficulty: "Hard", completedDate: doneAt },
      G2: { difficulty: "Hard", completedDate: doneAt },
    },
  })] }]);

  const result = await applyDone(factory);

  assert.equal(result.alreadyComplete, true);
  assert.equal(result.updated, false);
  assert.equal(getStoredRaid(docs, "kazeros").G2.completedDate, doneAt);
});

test("applyRaidSetForDiscordId: useCurrentMode refuses a character below its mode's item level", async () => {
  const { factory, docs } = makeFactory();
  const itemLevel = KAZEROS_NORMAL.minItemLevel - 5;
  seedUser(docs, [{ accountName: "Alpha", characters: [makeChar("Cyrano", itemLevel, {
    kazeros: { modeKey: "normal" },
  })] }]);

  const result = await applyDone(factory);

  assert.equal(result.updated, false);
  assert.equal(result.ineligibleItemLevel, itemLevel);
  assert.equal(result.resolvedRaidMeta?.minItemLevel, KAZEROS_NORMAL.minItemLevel, "the reply names the floor it missed");
  assert.equal(getStoredRaid(docs, "kazeros").modeKey, "normal");
});

test("raid channel: `final done` finishes each character in the mode it already has", async () => {
  const { factory, docs } = makeFactory();
  seedUser(docs, [{ accountName: "Alpha", characters: [
    makeChar("Cyrano", 1735, { kazeros: {
      modeKey: "hard",
      G1: { difficulty: "Hard", completedDate: null },
      G2: { difficulty: "Hard", completedDate: null },
    } }),
    makeChar("Lyra", 1735, { kazeros: {
      modeKey: "normal",
      G1: { difficulty: "Normal", completedDate: Date.now() },
      G2: { difficulty: "Normal", completedDate: null },
    } }),
  ] }]);
  const rendered = [];
  const channelPosts = [];
  const { handleRaidChannelMessage } = createRaidChannelMessageHandler({
    GuildConfig: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({ announcements: { whisperAck: { enabled: false } } }),
        }),
      }),
    },
    RAID_REQUIREMENT_MAP,
    UI,
    applyRaidSetBatchForDiscordId: factory.applyRaidSetBatchForDiscordId,
    applyRaidSetForDiscordId: factory.applyRaidSetForDiscordId,
    buildRaidChannelReceiptEmbed: (args) => {
      rendered.push(args);
      return { data: { title: "receipt" } };
    },
    checkUserMonitorCooldown: () => ({ accepted: true }),
    clearPendingHint: async () => {},
    commitUserMonitorActivity: () => {},
    getAccessibleAccounts: async () => docs.get("user-1").accounts.map((account) => ({
      ownerDiscordId: "user-1",
      accountName: account.accountName,
      isOwn: true,
      accessLevel: "edit",
      account,
    })),
    getAnnouncementsConfig: () => ({ whisperAck: { enabled: false } }),
    getCachedMonitorChannelId: () => "channel-1",
    getGatesForRaid,
    getRaidLabel,
    getUserLanguage: async () => "vi",
    hintKey: () => "hint-key",
    parseRaidMessage,
    postEmptyContentWarning: async () => {},
    postPersistentHint: async (message, content) => channelPosts.push(content),
    postSpamWarning: async () => {},
    t: tPick,
    UserModel: {},
  });

  await handleRaidChannelMessage({
    id: "message-1",
    guildId: "guild-1",
    channelId: "channel-1",
    guild: { name: "Raid Guild" },
    content: "final done Cyrano Lyra",
    author: {
      id: "user-1",
      bot: false,
      send: async () => {
        throw new Error("DMs disabled");
      },
    },
    channel: {
      send: async (payload) => {
        channelPosts.push(payload.content);
        return { delete: async () => {} };
      },
    },
    delete: async () => {},
  });

  const cyrano = getStoredRaid(docs, "kazeros", 0);
  const lyra = getStoredRaid(docs, "kazeros", 1);
  assert.deepEqual([cyrano.modeKey, cyrano.G1.difficulty, cyrano.G2.difficulty], ["hard", "Hard", "Hard"]);
  assert.deepEqual([lyra.modeKey, lyra.G1.difficulty, lyra.G2.difficulty], ["normal", "Normal", "Normal"]);
  assert.ok(Number(cyrano.G2.completedDate) > 0 && Number(lyra.G2.completedDate) > 0);
  assert.equal(rendered.length, 1);
  assert.equal(channelPosts.length, 1, channelPosts.join("\n"));
  assert.match(channelPosts[0], /\*\*Cyrano\*\* · Final Hard; .*\*\*Lyra\*\* · Final Normal\./);
});

test("applyRaidSetForDiscordId publishes a progress update once after commit and skips no-ops or opt-outs", async () => {
  const { subscribeLocalSyncApplied } = require("../bot/services/local-sync/core/apply-events");
  const events = [];
  const unsubscribe = subscribeLocalSyncApplied("raid-set-live-user", (event) => {
    events.push(event);
  });

  try {
    let saveAttempts = 0;
    const { factory, docs } = makeFactory({
      saveWithRetry: async (operation) => {
        saveAttempts += 1;
        // Simulate one optimistic retry before the commit succeeds.
        if (saveAttempts === 1) {
          await operation();
          saveAttempts += 1;
        }
        return operation();
      },
    });
    seedUserAccounts(docs, "raid-set-live-user", [
      { accountName: "Main", characters: [makeChar("Senko", 1740)] },
    ]);

    const first = await factory.applyRaidSetForDiscordId({
      discordId: "raid-set-live-user",
      characterName: "Senko",
      rosterName: "Main",
      raidMeta: KAZEROS_HARD,
      statusType: "complete",
      effectiveGates: ["G1"],
    });
    assert.equal(first.updated, true);
    assert.deepEqual(events, [{ discordId: "raid-set-live-user", jobId: "" }]);

    // No-op repeat write must not publish.
    const repeat = await factory.applyRaidSetForDiscordId({
      discordId: "raid-set-live-user",
      characterName: "Senko",
      rosterName: "Main",
      raidMeta: KAZEROS_HARD,
      statusType: "complete",
      effectiveGates: ["G1"],
    });
    assert.equal(repeat.alreadyComplete, true);
    assert.equal(events.length, 1);

    // Local Sync apply path opts out via publishProgressEvent: false.
    const silent = await factory.applyRaidSetForDiscordId({
      discordId: "raid-set-live-user",
      characterName: "Senko",
      rosterName: "Main",
      raidMeta: KAZEROS_HARD,
      statusType: "complete",
      effectiveGates: ["G2"],
      publishProgressEvent: false,
    });
    assert.equal(silent.updated, true);
    assert.equal(events.length, 1);
  } finally {
    unsubscribe();
  }
});
