"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createAutoManageGatherer,
} = require("../bot/services/auto-manage/runtime/pipeline/gather");
const {
  createBibleClient,
} = require("../bot/services/auto-manage/bible/client");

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

test("auto-manage paced gather runs sequentially with requestGapMs and stops sleeping after HTTP 429", async () => {
  const events = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const receivedArgs = [];
  const waitFn = async (ms) => { events.push(`wait:${ms}`); };

  const gatherer = createAutoManageGatherer({
    autoManageEntryKey: (accountName, charName) => `${accountName}:${charName}`,
    buildFetchedRosterIndexes: () => new Map(),
    fetchBibleCharacterMetaWithLimiter: async () => assert.fail("cached metadata should be used"),
    fetchBibleLogsSinceWeekReset: async (args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      receivedArgs.push(args);
      events.push(`logs:${args.cid}`);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      if (args.cid === 2) {
        const err = new Error("Bible logs API returned HTTP 429");
        err.status = 429;
        throw err;
      }
      if (args.cid === 3) {
        const err = new Error("LostArk Bible HTTP 429 - global backoff active for 60s");
        err.status = 429;
        err.isBibleBackoff = true;
        throw err;
      }
      return [];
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
    const entries = await gatherer.gatherAutoManageLogsForUserDoc(
      {
        accounts: [{
          accountName: "Roster",
          characters: [
            { name: "Char1", class: "Bard", bibleSerial: "sn1", bibleCid: 1, bibleRid: 10 },
            { name: "Char2", class: "Bard", bibleSerial: "sn2", bibleCid: 2, bibleRid: 10 },
            { name: "Char3", class: "Bard", bibleSerial: "sn3", bibleCid: 3, bibleRid: 10 },
          ],
        }],
      },
      0,
      { concurrency: 1, requestGapMs: 1500, waitFn }
    );

    assert.equal(maxInFlight, 1);
    assert.deepEqual(events, ["logs:1", "wait:1500", "logs:2", "logs:3"]);
    assert.equal(receivedArgs[0].requestGapMs, 1500);
    assert.equal(receivedArgs[0].waitFn, waitFn);
    assert.equal(entries[0].error, null);
    assert.match(entries[1].error, /HTTP 429/);
    assert.match(entries[2].error, /HTTP 429/);
  } finally {
    console.warn = originalWarn;
  }
});

test("fetchBibleLogsSinceWeekReset sleeps requestGapMs between pages only", async () => {
  const events = [];
  const fullPage = Array.from({ length: 25 }, (_, i) => ({
    id: `p1-${i}`,
    timestamp: 2000 + i,
  }));
  const client = createBibleClient({
    bibleLimiter: { run: (fn) => fn() },
    fetchImpl: async (_url, options) => {
      const { page } = JSON.parse(options.body);
      events.push(`page:${page}`);
      const payload = page === 1 ? fullPage : [{ id: "p2-0", timestamp: 2100 }];
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  });

  const logs = await client.fetchBibleLogsSinceWeekReset({
    serial: "sn1",
    cid: 1,
    rid: 10,
    className: "Bard",
    weekResetStart: 1000,
    requestGapMs: 1500,
    waitFn: async (ms) => { events.push(`wait:${ms}`); },
  });

  assert.equal(logs.length, 26);
  assert.deepEqual(events, ["page:1", "wait:1500", "page:2"]);
});

test("fetchBibleLogsSinceWeekReset uses default utils/async sleep when waitFn is omitted", async () => {
  const fullPage = Array.from({ length: 25 }, (_, i) => ({
    id: `p1-${i}`,
    timestamp: 2000 + i,
  }));
  const client = createBibleClient({
    bibleLimiter: { run: (fn) => fn() },
    fetchImpl: async (_url, options) => {
      const { page } = JSON.parse(options.body);
      const payload = page === 1 ? fullPage : [{ id: "p2-0", timestamp: 2100 }];
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  });

  const logs = await client.fetchBibleLogsSinceWeekReset({
    serial: "sn1",
    cid: 1,
    rid: 10,
    className: "Bard",
    weekResetStart: 1000,
    requestGapMs: 1,
  });

  assert.equal(logs.length, 26);
});
