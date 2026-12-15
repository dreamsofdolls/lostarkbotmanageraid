"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const GuildConfigModel = require("../bot/models/guildConfig");
const {
  announcementSubdocDefaultEnabled,
  announcementSubdocKeys,
  announcementOverridableTypeKeys,
  announcementTypeEntry,
} = require("../bot/utils/raid/schedule/announcements");
const {
  createSchedulingHelpers,
} = require("../bot/utils/raid/schedule/scheduling");
const {
  WORLD_EVENT_REMINDER_TTL_MS,
  buildWorldEventReminderConfigQuery,
  nextWorldEventReminderBoundaryMs,
  resolveWorldEventReminderForNow,
  worldEventReminderMessageKey,
} = require("../bot/utils/raid/schedule/world-events");
const {
  createWorldEventReminderSchedulerService,
} = require("../bot/services/raid/schedulers/world-event-reminder-scheduler");
const { docMatchesQuery } = require("./helpers/mongo-match");
const { t } = require("../bot/services/i18n");

function utc(year, month, day, hour, minute, second = 0) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, 0));
}

function makeGuild(channel) {
  return {
    channels: {
      cache: new Map([["override-1", channel]]),
      fetch: async () => null,
    },
  };
}

test("world-event reminder matches Chaos Gate inside its window and catches up", () => {
  // Mon Apr 27 2026 11:00 UTC-4 = 15:00 UTC.
  const exact = resolveWorldEventReminderForNow(utc(2026, 4, 27, 14, 55, 30));
  const catchUp = resolveWorldEventReminderForNow(utc(2026, 4, 27, 14, 57));

  assert.deepEqual(exact?.presetKeys, ["chaos_gate"]);
  assert.equal(exact?.spawnAtMs, Date.UTC(2026, 3, 27, 15, 0, 0, 0));
  assert.equal(catchUp?.key, exact?.key);
});
test("world-event reminder follows US Eastern standard time in winter", () => {
  // Thu Nov 5 2026: 11:00 EST = 16:00 UTC = 23:00 VN; the last spawn is
  // Fri 05:00 EST = 10:00 UTC.
  const daylightTime = resolveWorldEventReminderForNow(utc(2026, 11, 5, 14, 55));
  const firstSpawn = resolveWorldEventReminderForNow(utc(2026, 11, 5, 15, 55));
  const lastSpawn = resolveWorldEventReminderForNow(utc(2026, 11, 6, 9, 55));

  assert.equal(daylightTime, null);
  assert.deepEqual(firstSpawn?.presetKeys, ["chaos_gate"]);
  assert.equal(firstSpawn?.spawnAtMs, Date.UTC(2026, 10, 5, 16, 0, 0, 0));
  assert.equal(lastSpawn?.spawnAtMs, Date.UTC(2026, 10, 6, 10, 0, 0, 0));
});

test("world-event reminder opens 20 minutes before Friday's Field Boss and names it alone", () => {
  // Fri Nov 6 2026 11:00 EST = 16:00 UTC: Field Boss only, no Chaos Gate.
  const opens = resolveWorldEventReminderForNow(utc(2026, 11, 6, 15, 40));
  const tooEarly = resolveWorldEventReminderForNow(utc(2026, 11, 6, 15, 39));

  assert.deepEqual(opens?.presetKeys, ["field_boss"]);
  assert.equal(opens?.spawnAtMs, Date.UTC(2026, 10, 6, 16, 0, 0, 0));
  assert.equal(opens?.reminderAtMs, Date.UTC(2026, 10, 6, 15, 40, 0, 0));
  assert.equal(worldEventReminderMessageKey(opens?.presetKeys), "announcements.world-event-reminder.fieldBoss");
  assert.equal(tooEarly, null);
});

test("the Sunday reminder tells players to clear Chaos Gate first, then the Field Boss", () => {
  // Chaos Gate opens on the hour and the Field Boss spawns a few minutes
  // later, so players do both in that order rather than pick one.
  const vars = { spawnUnix: 1762444800, ttlMinutes: 21 };
  const copy = {
    vi: t("announcements.world-event-reminder.both", "vi", vars),
    en: t("announcements.world-event-reminder.both", "en", vars),
    jp: t("announcements.world-event-reminder.both", "jp", vars),
  };
  assert.match(copy.vi, /làm Chaos Gate trước rồi chạy qua boss/);
  assert.doesNotMatch(copy.vi, /chọn event/);
  assert.match(copy.en, /clear Chaos Gate first, then run to the boss/);
  assert.doesNotMatch(copy.en, /pick the event/);
  assert.match(copy.jp, /Chaos Gate を済ませてからボスへ/);
});

test("world-event reminder matches Field Boss alone on Tuesday", () => {
  const match = resolveWorldEventReminderForNow(utc(2026, 4, 28, 14, 56));
  assert.deepEqual(match?.presetKeys, ["field_boss"]);
  assert.equal(match?.spawnAtMs, Date.UTC(2026, 3, 28, 15, 0, 0, 0));
});

test("world-event reminder combines Sunday Chaos Gate and Field Boss", () => {
  const match = resolveWorldEventReminderForNow(utc(2026, 4, 26, 14, 55, 30));
  assert.deepEqual(match?.presetKeys, ["chaos_gate", "field_boss"]);
  assert.equal(worldEventReminderMessageKey(match?.presetKeys), "announcements.world-event-reminder.both");
});

test("overnight window includes the 05:00 spawn but not a synthetic 06:00 spawn", () => {
  // Saturday's source-day window crosses midnight. Final real spawn is
  // Sunday 05:00 UTC-4 = 09:00 UTC; 06:00 is only the window end.
  const finalSpawn = resolveWorldEventReminderForNow(utc(2026, 4, 26, 8, 55));
  const windowEnd = resolveWorldEventReminderForNow(utc(2026, 4, 26, 9, 55));

  assert.deepEqual(finalSpawn?.presetKeys, ["chaos_gate"]);
  assert.equal(finalSpawn?.spawnAtMs, Date.UTC(2026, 3, 26, 9, 0, 0, 0));
  assert.equal(windowEnd, null);
});

test("next reminder boundary advances past a reminder window already in progress", () => {
  const beforeWindow = nextWorldEventReminderBoundaryMs(utc(2026, 4, 27, 14, 0));
  const insideWindow = nextWorldEventReminderBoundaryMs(utc(2026, 4, 27, 14, 57));

  assert.equal(beforeWindow, Date.UTC(2026, 3, 27, 14, 40, 0, 0));
  assert.equal(insideWindow, Date.UTC(2026, 3, 27, 15, 40, 0, 0));
});

test("world-event reminder helpers reject invalid dates and lead windows consistently", () => {
  for (const [now, leadMs] of [
    ["not-a-date", 5 * 60 * 1000],
    [utc(2026, 4, 27, 14, 0), 0],
    [utc(2026, 4, 27, 14, 0), Number.NaN],
  ]) {
    assert.equal(resolveWorldEventReminderForNow(now, leadMs), null);
    assert.equal(nextWorldEventReminderBoundaryMs(now, leadMs), null);
  }
});

test("world-event reminder is opt-in for both lean legacy config and new schema docs", () => {
  const { getAnnouncementsConfig } = createSchedulingHelpers({
    announcementSubdocKeys,
    announcementSubdocDefaultEnabled,
  });
  const normalized = getAnnouncementsConfig({ guildId: "legacy" });
  const fresh = new GuildConfigModel({ guildId: "new-guild" });

  assert.equal(normalized.weeklyReset.enabled, true);
  assert.equal(normalized.worldEventReminder.enabled, false);
  assert.equal(fresh.announcements.worldEventReminder.enabled, false);
  assert.ok(announcementOverridableTypeKeys().includes("world-event-reminder"));
});

test("world-event config query requires explicit opt-in and a destination", () => {
  const query = buildWorldEventReminderConfigQuery();
  assert.equal(query["announcements.worldEventReminder.enabled"], true);
  assert.deepEqual(query.$or, [
    { raidChannelId: { $ne: null } },
    { "announcements.worldEventReminder.channelId": { $ne: null } },
  ]);
});

test("world-event scheduler claims once and posts the combined Sunday message", async () => {
  const now = utc(2026, 4, 26, 14, 57);
  const channel = { id: "override-1" };
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastWorldEventReminderKey: null,
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  const finds = [];
  const claims = [];
  const posts = [];
  const GuildConfig = {
    find: (query) => {
      finds.push(query);
      return { lean: async () => [cfg] };
    },
    findOneAndUpdate: async (filter, update, options) => {
      claims.push({ filter, update, options });
      return { ...cfg };
    },
  };
  const service = createWorldEventReminderSchedulerService({
    GuildConfig,
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "en",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    t: (key, lang, vars) => `${key}:${lang}:${vars.spawnUnix}`,
    nowDate: () => now,
  });
  const client = {
    guilds: {
      cache: new Map([
        [
          "guild-1",
          {
            channels: {
              cache: new Map([["override-1", channel]]),
              fetch: async () => null,
            },
          },
        ],
      ]),
    },
  };

  await service.runWorldEventReminderTick(client);

  assert.equal(finds.length, 1);
  assert.equal(finds[0]["announcements.worldEventReminder.enabled"], true);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].filter.guildId, "guild-1");
  assert.equal(claims[0].filter["announcements.worldEventReminder.enabled"], true);
  assert.match(claims[0].update.$set.lastWorldEventReminderKey, /^world-event:/);
  assert.deepEqual(claims[0].options, { returnDocument: "before" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], channel);
  assert.match(posts[0][1], /^announcements\.world-event-reminder\.both:en:/);
  assert.equal(posts[0][2], WORLD_EVENT_REMINDER_TTL_MS);
  assert.equal(posts[0][3], "world-event reminder");
});

test("the world-event tick asks Mongo only for opted-in guilds that have not had this reminder", async () => {
  const now = utc(2026, 4, 26, 14, 57);
  const { key } = resolveWorldEventReminderForNow(now);
  let query = null;
  const service = createWorldEventReminderSchedulerService({
    GuildConfig: { find: (filter) => { query = filter; return { lean: async () => [] }; } },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "en",
    postChannelAnnouncement: async () => ({ id: "message-1" }),
    t: (messageKey) => messageKey,
    nowDate: () => now,
  });

  await service.runWorldEventReminderTick({ guilds: { cache: new Map() } });

  const guild = (fields) => ({ raidChannelId: "raid-1", announcements: { worldEventReminder: { enabled: true } }, ...fields });
  const cases = [
    ["opted in", guild({}), true],
    ["never opted in (off by default)", guild({ announcements: {} }), false],
    ["switched off", guild({ announcements: { worldEventReminder: { enabled: false } } }), false],
    ["already reminded of this spawn", guild({ lastWorldEventReminderKey: key }), false],
    ["reminded of an earlier spawn", guild({ lastWorldEventReminderKey: "world-event:earlier" }), true],
  ];
  for (const [name, doc, expected] of cases) {
    assert.equal(docMatchesQuery(doc, query), expected, name);
  }
});

test("world-event scheduler releases its dedup claim when Discord send fails", async () => {
  const now = utc(2026, 4, 26, 14, 57);
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    // A key from an earlier spawn, so the rollback must restore it rather than clear it.
    lastWorldEventReminderKey: "previous-spawn",
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  const mutations = [];
  const GuildConfig = {
    find: () => ({ lean: async () => [cfg] }),
    findOneAndUpdate: async (filter, update, options) => {
      mutations.push({ filter, update, options });
      return { ...cfg };
    },
  };
  const service = createWorldEventReminderSchedulerService({
    GuildConfig,
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "en",
    postChannelAnnouncement: async () => null,
    t: (key) => key,
    nowDate: () => now,
  });
  const client = {
    guilds: {
      cache: new Map([["guild-1", makeGuild({})]]),
    },
  };

  await service.runWorldEventReminderTick(client);

  assert.equal(mutations.length, 2);
  const reminderKey = mutations[0].update.$set.lastWorldEventReminderKey;
  assert.deepEqual(mutations[1], {
    filter: { guildId: "guild-1", lastWorldEventReminderKey: reminderKey },
    update: { $set: { lastWorldEventReminderKey: "previous-spawn" } },
    options: { returnDocument: "after" },
  });
});

test("the reminder post clears at the spawn boundary (20 minutes) and its copy says how long", async () => {
  // Fri Nov 6 2026, 20 minutes before the 11:00 EST Field Boss.
  const now = utc(2026, 11, 6, 15, 40);
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastWorldEventReminderKey: null,
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  const posts = [];
  const service = createWorldEventReminderSchedulerService({
    GuildConfig: {
      find: () => ({ lean: async () => [cfg] }),
      findOneAndUpdate: async () => ({ ...cfg }),
    },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    t,
    nowDate: () => now,
  });

  await service.runWorldEventReminderTick({
    guilds: { cache: new Map([["guild-1", makeGuild({ id: "override-1" })]]) },
  });

  assert.equal(posts.length, 1);
  assert.equal(posts[0][2], 20 * 60 * 1000);
  assert.match(posts[0][1], /Field Boss/);
  assert.doesNotMatch(posts[0][1], /Chaos Gate/);
  assert.match(posts[0][1], /sau 20 phút/);
});

test("/raid-announce show describes the reminder with its real lead and clear-up time", () => {
  const entry = announcementTypeEntry("world-event-reminder");

  assert.match(entry.label, /T-20m/);
  assert.match(entry.trigger, /^20 phút trước /);
  assert.match(entry.dedup, /T-20m → T-0/);
  assert.match(entry.messageTtl, /^20 phút /);
  assert.match(entry.previewContent, /sau 20 phút/);
});

async function runReminderTickAt(now, lang) {
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastWorldEventReminderKey: null,
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  const claims = [];
  const posts = [];
  const service = createWorldEventReminderSchedulerService({
    GuildConfig: {
      find: () => ({ lean: async () => [cfg] }),
      findOneAndUpdate: async (filter, update) => {
        claims.push({ filter, update });
        return { ...cfg };
      },
    },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => lang,
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    t,
    nowDate: () => now,
  });
  await service.runWorldEventReminderTick({
    guilds: { cache: new Map([["guild-1", makeGuild({ id: "override-1" })]]) },
  });
  return { claims, posts };
}

test("world-event reminder stays silent for a spawn inside Artist's sleep", async () => {
  // Sunday 17:00 ET = 21:00 UTC = 04:00 VN Monday.
  const now = utc(2026, 4, 26, 20, 45);
  assert.equal(resolveWorldEventReminderForNow(now)?.spawnAtMs, Date.UTC(2026, 3, 26, 21, 0, 0, 0));

  const { claims, posts } = await runReminderTickAt(now, "vi");

  assert.equal(claims.length, 0);
  assert.equal(posts.length, 0);
});

test("a 09:00 spawn is still reminded at 08:45 while Artist wakes up", async () => {
  // Sunday 22:00 ET = 02:00 UTC = 09:00 VN Monday; the tick runs at 08:45 VN.
  const now = utc(2026, 4, 27, 1, 45);
  assert.equal(resolveWorldEventReminderForNow(now)?.spawnAtMs, Date.UTC(2026, 3, 27, 2, 0, 0, 0));

  const { claims, posts } = await runReminderTickAt(now, "vi");

  assert.equal(claims.length, 1);
  assert.equal(posts.length, 1);
});

test("world-event reminder follows each guild's clock: en sleeps at 04:00 UTC while vi is awake", async () => {
  // Sunday 00:00 ET = 04:00 UTC = 11:00 VN Monday.
  const now = utc(2026, 4, 27, 3, 45);
  assert.equal(resolveWorldEventReminderForNow(now)?.spawnAtMs, Date.UTC(2026, 3, 27, 4, 0, 0, 0));

  assert.equal((await runReminderTickAt(now, "en")).posts.length, 0);
  assert.equal((await runReminderTickAt(now, "vi")).posts.length, 1);
});

test("world-event reminder and scheduled slots stay accurate across US Eastern Fall Back and Spring Forward DST transitions", () => {
  const { resolveScheduledSharedTaskState } = require("../bot/utils/raid/tasks/shared-tasks/schedule");

  // Fall Back (Sun 2026-11-01): 05:00Z is 01:00 EDT, 06:00Z is 01:00 EST (13:00 VN).
  const firstOneAm = resolveScheduledSharedTaskState({ preset: "chaos_gate" }, utc(2026, 11, 1, 5, 10));
  const secondOneAm = resolveScheduledSharedTaskState({ preset: "chaos_gate" }, utc(2026, 11, 1, 6, 10));
  assert.equal(firstOneAm.slotStartAtMs, Date.UTC(2026, 10, 1, 5, 0));
  assert.equal(firstOneAm.slotEndAtMs, Date.UTC(2026, 10, 1, 6, 0));
  assert.equal(secondOneAm.slotStartAtMs, Date.UTC(2026, 10, 1, 6, 0));
  assert.equal(secondOneAm.slotEndAtMs, Date.UTC(2026, 10, 1, 7, 0));
  assert.notEqual(firstOneAm.key, secondOneAm.key);

  const fallBackReminder = resolveWorldEventReminderForNow(utc(2026, 11, 1, 5, 40));
  assert.deepEqual(fallBackReminder?.presetKeys, ["chaos_gate"]);
  assert.equal(fallBackReminder?.spawnAtMs, Date.UTC(2026, 10, 1, 6, 0));

  // Spring Forward (Sun 2026-03-08): 06:00Z is 01:00 EST, 07:00Z is 03:00 EDT (02:00 ET skipped).
  const springSlot = resolveScheduledSharedTaskState({ preset: "chaos_gate" }, utc(2026, 3, 8, 6, 15));
  assert.equal(springSlot.slotStartAtMs, Date.UTC(2026, 2, 8, 6, 0));
  assert.equal(springSlot.slotEndAtMs, Date.UTC(2026, 2, 8, 7, 0));

  const nextBoundary = nextWorldEventReminderBoundaryMs(utc(2026, 3, 8, 5, 45));
  assert.equal(nextBoundary, Date.UTC(2026, 2, 8, 6, 40));
});

test("server status client fails open when unconfigured, rejects remote HTTP, caches fresh reads, and dedupes failure logs", async () => {
  const { createServerStatusClient } = require("../bot/services/raid/schedulers/server-status-client");
  let fetchCalls = 0;

  const unconfigured = createServerStatusClient({
    baseUrl: "http://loalogs.example",
    secret: "a".repeat(24),
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response("{}");
    },
  });
  assert.equal(unconfigured.isConfigured(), false);
  assert.deepEqual(await unconfigured.fetchServerStatus(), {
    down: false,
    stale: true,
    status: null,
    server: null,
    checked: false,
  });
  assert.equal(fetchCalls, 0);

  let now = 10_000;
  const warnings = [];
  const requests = [];
  const responses = [
    () => new Response(JSON.stringify({
      ok: true,
      server: "Thaemine",
      status: "maintenance",
      recoveryPending: true,
      down: true,
      stale: false,
      lastCheckTime: "2026-12-10T16:48:00.000Z",
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
    () => new Response(JSON.stringify({
      ok: true,
      server: "Thaemine",
      status: "maintenance",
      recoveryPending: false,
      down: true,
      stale: true,
      lastCheckTime: null,
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
    () => new Response("nope", { status: 503 }),
    () => new Response("nope", { status: 503 }),
    () => { throw new Error("ECONNREFUSED"); },
    () => new Response(JSON.stringify({ ok: false }), { status: 200 }),
    () => new Response(JSON.stringify({
      ok: true,
      server: "Thaemine",
      status: "online",
      recoveryPending: false,
      down: false,
      stale: false,
      lastCheckTime: "2026-12-10T17:00:00.000Z",
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  ];

  const client = createServerStatusClient({
    baseUrl: "https://loalogs.internal/",
    secret: "secret-token-1234567890",
    cacheTtlMs: 30_000,
    nowMs: () => now,
    log: { warn: (...args) => warnings.push(args.join(" ")) },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return responses.shift()();
    },
  });

  const down = await client.fetchServerStatus();
  assert.deepEqual(down, {
    down: true,
    stale: false,
    status: "maintenance",
    server: "Thaemine",
    checked: true,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://loalogs.internal/internal/server-status");
  assert.equal(requests[0].init.headers.Authorization, "Bearer secret-token-1234567890");

  // Inside 30s TTL: cached result reused without another HTTP request.
  now += 15_000;
  assert.equal((await client.fetchServerStatus()).down, true);
  assert.equal(requests.length, 1);

  // Past TTL: stale response always fails open even if down was true.
  now += 20_000;
  const stale = await client.fetchServerStatus();
  assert.equal(stale.down, false);
  assert.equal(stale.stale, true);
  assert.equal(requests.length, 2);

  // HTTP 503 x2 warns once and fails open.
  now += 35_000;
  assert.equal((await client.fetchServerStatus()).down, false);
  now += 35_000;
  assert.equal((await client.fetchServerStatus()).down, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 503/);

  // Network error warns once on transition.
  now += 35_000;
  assert.equal((await client.fetchServerStatus()).down, false);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /ECONNREFUSED/);

  // Invalid payload warns once on transition.
  now += 35_000;
  assert.equal((await client.fetchServerStatus()).down, false);
  assert.equal(warnings.length, 3);
  assert.match(warnings[2], /invalid payload/);

  // Recovery clears error dedupe and caches online state.
  now += 35_000;
  const online = await client.fetchServerStatus();
  assert.deepEqual(online, {
    down: false,
    stale: false,
    status: "online",
    server: "Thaemine",
    checked: true,
  });
});

test("world-event reminder suppresses posts while server is down without claiming, and posts if server recovers before spawn", async () => {
  // Sunday 22:00 ET = 02:00 UTC = 09:00 VN Monday; lead window starts at 01:40 UTC.
  let now = utc(2026, 4, 27, 1, 42);
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastWorldEventReminderKey: null,
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  let findCalls = 0;
  let claims = 0;
  const posts = [];
  const logs = [];
  let serverStatus = { down: true, stale: false, status: "maintenance", server: "Thaemine" };

  const service = createWorldEventReminderSchedulerService({
    GuildConfig: {
      find: () => {
        findCalls += 1;
        return { lean: async () => [cfg] };
      },
      findOneAndUpdate: async () => {
        claims += 1;
        return { ...cfg };
      },
    },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    t,
    nowDate: () => now,
    checkServerStatus: async () => serverStatus,
    log: { log: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) },
  });

  const client = {
    guilds: { cache: new Map([["guild-1", makeGuild({ id: "override-1" })]]) },
  };

  // Tick 1 & Tick 2 while server is down: no Mongo query, no claim, no post, logged once.
  await service.runWorldEventReminderTick(client);
  now = utc(2026, 4, 27, 1, 45);
  await service.runWorldEventReminderTick(client);
  assert.equal(findCalls, 0);
  assert.equal(claims, 0);
  assert.equal(posts.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /suppressing/);

  // Server comes back online before spawn: reminder posts cleanly!
  serverStatus = { down: false, stale: false, status: "online", server: "Thaemine" };
  now = utc(2026, 4, 27, 1, 50);
  await service.runWorldEventReminderTick(client);
  assert.equal(findCalls, 1);
  assert.equal(claims, 1);
  assert.equal(posts.length, 1);
});

test("world-event reminder fails open when server status check is stale or throws, and skips check outside lead window", async () => {
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastWorldEventReminderKey: null,
    announcements: {
      worldEventReminder: { enabled: true, channelId: "override-1" },
    },
  };
  let statusCalls = 0;
  const posts = [];
  let now = utc(2026, 4, 27, 1, 10); // outside 20m lead window
  let mode = "stale";
  const service = createWorldEventReminderSchedulerService({
    GuildConfig: {
      find: () => ({ lean: async () => [cfg] }),
      findOneAndUpdate: async () => ({ ...cfg }),
    },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    t,
    nowDate: () => now,
    checkServerStatus: async () => {
      statusCalls += 1;
      if (mode === "throw") throw new Error("bridge boom");
      return { down: true, stale: true, status: "maintenance", server: "Thaemine" };
    },
    log: { log: () => {}, warn: () => {} },
  });
  const client = {
    guilds: { cache: new Map([["guild-1", makeGuild({ id: "override-1" })]]) },
  };

  // Outside lead window: zero HTTP status checks.
  await service.runWorldEventReminderTick(client);
  assert.equal(statusCalls, 0);
  assert.equal(posts.length, 0);

  // Inside lead window with stale status: fails open and posts.
  now = utc(2026, 4, 27, 1, 45);
  await service.runWorldEventReminderTick(client);
  assert.equal(statusCalls, 1);
  assert.equal(posts.length, 1);

  // Inside lead window with thrown status error: fails open and posts.
  mode = "throw";
  await service.runWorldEventReminderTick(client);
  assert.equal(statusCalls, 2);
  assert.equal(posts.length, 2);
});
