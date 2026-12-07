"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createAutoManageGatherer,
} = require("../bot/services/auto-manage/runtime/pipeline/gather");

test("auto-manage builds one fetched-roster index for every account fallback", async () => {
  const characters = Array.from({ length: 40 }, (_, index) => ({
    name: "char-" + index,
    class: "Artist",
  }));
  const fetchedRoster = characters.map((character) => ({
    charName: character.name.toUpperCase(),
  }));
  let fetchCalls = 0;
  let indexBuildCalls = 0;

  const gatherer = createAutoManageGatherer({
    autoManageEntryKey: (accountName, charName) => accountName + ":" + charName,
    buildFetchedRosterIndexes: (fetched) => {
      indexBuildCalls += 1;
      return new Map(fetched.map((entry) => [entry.charName.toLowerCase(), entry]));
    },
    fetchBibleCharacterMetaWithLimiter: async (name) => {
      if (name === name.toLowerCase()) throw new Error("direct lookup missed");
      return { sn: "sn-" + name, cid: "cid", rid: "rid" };
    },
    fetchBibleLogsSinceWeekReset: async () => [],
    fetchRosterCharacters: async () => {
      fetchCalls += 1;
      return fetchedRoster;
    },
    findFetchedRosterMatchForCharacter: (character, indexes) => {
      const match = indexes.get(character.name.toLowerCase());
      return match ? { match, matchType: "normalized" } : null;
    },
    getCharacterClass: (character) => character.class,
    getCharacterName: (character) => character.name,
    normalizeName: (value) => String(value || "").trim().toLowerCase(),
  });

  const originalWarn = console.warn;
  let entries;
  console.warn = () => {};
  try {
    entries = await gatherer.gatherAutoManageLogsForUserDoc({
      accounts: [{ accountName: "Roster", characters }],
    }, 0);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(entries.length, characters.length);
  assert.equal(fetchCalls, 1, "the shared account seed should fetch once");
  assert.equal(indexBuildCalls, 1, "the same fetched roster should be indexed once");
  assert.ok(entries.every((entry) => entry.error === null));
});

test("auto-manage does not start roster fallback after a direct Bible 429", async () => {
  let rosterFetchCalls = 0;
  const rateLimitError = new Error("Bible roster page returned HTTP 429");
  rateLimitError.status = 429;
  const gatherer = createAutoManageGatherer({
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    buildFetchedRosterIndexes: () => new Map(),
    fetchBibleCharacterMetaWithLimiter: async () => {
      throw rateLimitError;
    },
    fetchBibleLogsSinceWeekReset: async () => [],
    fetchRosterCharacters: async () => {
      rosterFetchCalls += 1;
      return [];
    },
    findFetchedRosterMatchForCharacter: () => null,
    getCharacterClass: (character) => character.class,
    getCharacterName: (character) => character.name,
    normalizeName: (value) => String(value || "").trim().toLowerCase(),
  });

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const [entry] = await gatherer.gatherAutoManageLogsForUserDoc({
      accounts: [{
        accountName: "Roster",
        characters: [{ name: "Aki", class: "Artist" }],
      }],
    }, 0);

    assert.match(entry.error, /HTTP 429/);
    assert.equal(rosterFetchCalls, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test("auto-manage refreshes stale cached Bible metadata once on HTTP 400 roster mismatch", async () => {
  const logCalls = [];
  let metaFetchCalls = 0;
  const gatherer = createAutoManageGatherer({
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    buildFetchedRosterIndexes: () => new Map(),
    fetchBibleCharacterMetaWithLimiter: async () => {
      metaFetchCalls += 1;
      return { sn: "sn-fresh", cid: 222, rid: 999 };
    },
    fetchBibleLogsSinceWeekReset: async (args) => {
      logCalls.push(args);
      if (args.rid === 111) {
        const err = new Error('Bible logs API returned HTTP 400 - {"error":"Character is not part of the given roster"}');
        err.status = 400;
        throw err;
      }
      return [{ id: "enc1", name: "Xiaolinhie", boss: "Corvus Tul Rak" }];
    },
    fetchRosterCharacters: async () => [],
    findFetchedRosterMatchForCharacter: () => null,
    getCharacterClass: (character) => character.class,
    getCharacterName: (character) => character.name,
    normalizeName: (value) => String(value || "").trim().toLowerCase(),
  });

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const [entry] = await gatherer.gatherAutoManageLogsForUserDoc({
      accounts: [{
        accountName: "Roster",
        characters: [{
          name: "Xiaolinhie",
          class: "Bard",
          bibleSerial: "sn-stale",
          bibleCid: 222,
          bibleRid: 111,
        }],
      }],
    }, 0);

    assert.equal(entry.error, null);
    assert.deepEqual(entry.meta, { sn: "sn-fresh", cid: 222, rid: 999 });
    assert.equal(entry.logs.length, 1);
    assert.equal(metaFetchCalls, 1);
    assert.deepEqual(logCalls.map((call) => call.rid), [111, 999]);
  } finally {
    console.warn = originalWarn;
  }
});

test("auto-manage does not retry HTTP 400 roster mismatch when metadata was freshly fetched", async () => {
  let metaFetchCalls = 0;
  let logFetchCalls = 0;
  const gatherer = createAutoManageGatherer({
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    buildFetchedRosterIndexes: () => new Map(),
    fetchBibleCharacterMetaWithLimiter: async () => {
      metaFetchCalls += 1;
      return { sn: "sn-fresh", cid: 222, rid: 999 };
    },
    fetchBibleLogsSinceWeekReset: async () => {
      logFetchCalls += 1;
      const err = new Error('Bible logs API returned HTTP 400 - {"error":"Character is not part of the given roster"}');
      err.status = 400;
      throw err;
    },
    fetchRosterCharacters: async () => [],
    findFetchedRosterMatchForCharacter: () => null,
    getCharacterClass: (character) => character.class,
    getCharacterName: (character) => character.name,
    normalizeName: (value) => String(value || "").trim().toLowerCase(),
  });

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const [entry] = await gatherer.gatherAutoManageLogsForUserDoc({
      accounts: [{
        accountName: "Roster",
        characters: [{ name: "Xiaolinhie", class: "Bard" }],
      }],
    }, 0);

    assert.match(entry.error, /Character is not part of the given roster/);
    assert.equal(metaFetchCalls, 1);
    assert.equal(logFetchCalls, 1);
  } finally {
    console.warn = originalWarn;
  }
});
