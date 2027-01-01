"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createMaintenanceSchedulerService,
} = require("../bot/services/raid/schedulers/maintenance-scheduler");
const { docMatchesQuery } = require("./helpers/mongo-match");

function makeGuild(channel) {
  return {
    channels: {
      cache: new Map([["override-1", channel]]),
      fetch: async () => null,
    },
  };
}

test("maintenance scheduler claims the matching group and posts to override channel", async () => {
  const now = new Date(Date.UTC(2026, 3, 22, 4, 0, 0, 0)); // Wed 11:00 VN = T-3h
  const claims = [];
  const posts = [];
  const channel = {};
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    announcements: {
      maintenanceEarly: { enabled: true, channelId: "override-1" },
      maintenanceCountdown: { enabled: true, channelId: null },
    },
  };
  const GuildConfig = {
    find: (query) => {
      assert.ok(Array.isArray(query.$or));
      return { lean: async () => [cfg] };
    },
    findOneAndUpdate: async (filter, update, options) => {
      claims.push({ filter, update, options });
      return { ...cfg };
    },
  };
  const service = createMaintenanceSchedulerService({
    deleteReplacedMessages: async () => {},
    GuildConfig,
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    nowDate: () => now,
  });

  await service.runMaintenanceTick({
    guilds: { cache: new Map([["guild-1", makeGuild(channel)]]) },
  });

  assert.equal(claims.length, 1);
  assert.equal(claims[0].filter.guildId, "guild-1");
  assert.deepEqual(claims[0].filter.lastMaintenanceEarlyKey, { $ne: "2026-04-22:T-3h" });
  assert.deepEqual(claims[0].filter["announcements.maintenanceEarly.enabled"], { $ne: false });
  assert.deepEqual(claims[0].update.$set, { lastMaintenanceEarlyKey: "2026-04-22:T-3h" });
  assert.deepEqual(claims[0].options, { returnDocument: "before" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], channel);
  assert.equal(typeof posts[0][1], "string");
  assert.equal(posts[0][3], "maintenance T-3h");
});

test("the maintenance tick asks Mongo only for guilds where the group is on and this tick is not posted", async () => {
  const now = new Date(Date.UTC(2026, 3, 22, 4, 0, 0, 0)); // Wed 11:00 VN = T-3h, early group
  let query = null;
  const service = createMaintenanceSchedulerService({
    deleteReplacedMessages: async () => {},
    GuildConfig: { find: (filter) => { query = filter; return { lean: async () => [] }; } },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async () => ({ id: "message-1" }),
    nowDate: () => now,
  });

  await service.runMaintenanceTick({ guilds: { cache: new Map() } });

  const guild = (fields) => ({ raidChannelId: "raid-1", ...fields });
  const cases = [
    ["on by default", guild({}), true],
    ["switched on", guild({ announcements: { maintenanceEarly: { enabled: true } } }), true],
    ["switched off", guild({ announcements: { maintenanceEarly: { enabled: false } } }), false],
    ["already posted this tick", guild({ lastMaintenanceEarlyKey: "2026-04-22:T-3h" }), false],
    ["posted an earlier tick", guild({ lastMaintenanceEarlyKey: "2026-04-15:T-3h" }), true],
    ["only the other group switched off", guild({ announcements: { maintenanceCountdown: { enabled: false } } }), true],
    ["no destination channel", { announcements: {} }, false],
  ];
  for (const [name, doc, expected] of cases) {
    assert.equal(docMatchesQuery(doc, query), expected, name);
  }
});

test("maintenance scheduler claims and posts a countdown slot under the countdown keys", async () => {
  const now = new Date(Date.UTC(2026, 3, 22, 6, 45, 0, 0)); // Wed 13:45 VN = T-15m
  const claims = [];
  const posts = [];
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    announcements: {
      maintenanceEarly: { enabled: true, channelId: null },
      maintenanceCountdown: { enabled: true, channelId: "override-1" },
    },
  };
  const service = createMaintenanceSchedulerService({
    deleteReplacedMessages: async () => {},
    GuildConfig: {
      find: () => ({ lean: async () => [cfg] }),
      findOneAndUpdate: async (filter, update) => {
        claims.push({ filter, update });
        return { ...cfg };
      },
    },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return { id: "message-1" };
    },
    nowDate: () => now,
  });

  await service.runMaintenanceTick({ guilds: { cache: new Map([["guild-1", makeGuild({})]]) } });

  assert.deepEqual(claims.map((claim) => claim.update.$set), [{ lastMaintenanceCountdownKey: "2026-04-22:T-15m" }]);
  assert.deepEqual(claims[0].filter["announcements.maintenanceCountdown.enabled"], { $ne: false });
  assert.deepEqual(posts.map((args) => args[3]), ["maintenance T-15m"]);
});

test("maintenance scheduler retries once then releases a failed announcement claim", async () => {
  const now = new Date(Date.UTC(2026, 3, 22, 4, 0, 0, 0));
  const mutations = [];
  const posts = [];
  const waits = [];
  const channel = {};
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    lastMaintenanceEarlyKey: null,
    announcements: {
      maintenanceEarly: { enabled: true, channelId: "override-1" },
      maintenanceCountdown: { enabled: true, channelId: null },
    },
  };
  const GuildConfig = {
    find: () => ({ lean: async () => [cfg] }),
    findOneAndUpdate: async (filter, update, options) => {
      mutations.push({ filter, update, options });
      return { ...cfg };
    },
  };
  const service = createMaintenanceSchedulerService({
    deleteReplacedMessages: async () => {},
    GuildConfig,
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return null;
    },
    nowDate: () => now,
    waitBeforeRetry: async (ms) => waits.push(ms),
  });

  await service.runMaintenanceTick({
    guilds: { cache: new Map([["guild-1", makeGuild(channel)]]) },
  });

  assert.equal(posts.length, 2);
  assert.deepEqual(waits, [1_000]);
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], {
    filter: {
      guildId: "guild-1",
      lastMaintenanceEarlyKey: "2026-04-22:T-3h",
    },
    update: { $set: { lastMaintenanceEarlyKey: null } },
    options: { returnDocument: "after" },
  });
});

async function runMaintenanceTickFor(lang, now) {
  const claims = [];
  const posts = [];
  const cfg = {
    guildId: "guild-1",
    raidChannelId: null,
    announcements: {
      maintenanceEarly: { enabled: true, channelId: "override-1" },
      maintenanceCountdown: { enabled: true, channelId: null },
    },
  };
  const service = createMaintenanceSchedulerService({
    deleteReplacedMessages: async () => {},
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
    nowDate: () => now,
  });
  await service.runMaintenanceTick({
    guilds: { cache: new Map([["guild-1", makeGuild({})]]) },
  });
  return { claims, posts };
}

test("maintenance reminders skip an en guild whose maintenance start falls in Artist's sleep", async () => {
  // Maintenance starts Wed 07:00 UTC (00:00 PDT): 07:00 on an en guild's clock, 14:00 VN.
  const now = new Date(Date.UTC(2026, 3, 22, 4, 0, 0, 0)); // T-3h

  const en = await runMaintenanceTickFor("en", now);
  assert.equal(en.claims.length, 0);
  assert.equal(en.posts.length, 0);

  const vi = await runMaintenanceTickFor("vi", now);
  assert.equal(vi.claims.length, 1);
  assert.equal(vi.posts.length, 1);
});

test("maintenance scheduler passes winter startMs to T-1h copy so vi/jp show 15:00 and 17:00", async (t) => {
  const originalRandom = Math.random;
  Math.random = () => 0;
  t.after(() => { Math.random = originalRandom; });

  // Winter (PST): Wed Jan 6 2027 00:00 PT = 08:00 UTC = 15:00 VN = 17:00 JST.
  // T-1h fires at 07:00 UTC (14:00 VN / 16:00 JST).
  const now = new Date(Date.UTC(2027, 0, 6, 7, 0, 0, 0));

  const vi = await runMaintenanceTickFor("vi", now);
  assert.equal(vi.posts.length, 1);
  assert.ok(vi.posts[0][1].includes("15:00"), `expected 15:00 in vi post: ${vi.posts[0][1]}`);
  assert.ok(!vi.posts[0][1].includes("14:00"), `unexpected 14:00 in vi post: ${vi.posts[0][1]}`);

  const jp = await runMaintenanceTickFor("jp", now);
  assert.equal(jp.posts.length, 1);
  assert.ok(jp.posts[0][1].includes("17:00"), `expected 17:00 in jp post: ${jp.posts[0][1]}`);
  assert.ok(!jp.posts[0][1].includes("16:00"), `unexpected 16:00 in jp post: ${jp.posts[0][1]}`);
});
