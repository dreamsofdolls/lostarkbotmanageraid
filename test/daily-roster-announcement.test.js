"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildDailyRosterSummaryPipeline,
  buildUnfinishedRosterQuery,
  createDailyRosterAnnouncementService,
} = require("../bot/services/raid/schedulers/daily-roster-announcement");

const TARGET_DAY_KEY = "2026-10-02";
// 10:00 VN: a daytime clock, so Artist's sleep never decides these tests.
const AWAKE_CLOCK = () => new Date("2026-10-03T03:00:00.000Z");

function makeGuildConfigCursor(configs, findQueries = [], lifecycle = null) {
  return {
    find(query) {
      findQueries.push(query);
      return {
        select() {
          return this;
        },
        lean() {
          return this;
        },
        cursor() {
          const cursor = (async function* stream() {
            for (const cfg of configs) yield cfg;
          })();
          cursor.close = async () => {
            if (lifecycle) lifecycle.closeCalls = (lifecycle.closeCalls || 0) + 1;
          };
          return cursor;
        },
      };
    },
  };
}

function makeClient(channelId = "channel-1", channel = { id: channelId }) {
  return {
    guilds: {
      cache: new Map([["guild-1", {
        channels: {
          cache: new Map([[channelId, channel]]),
          fetch: async () => null,
        },
      }]]),
    },
  };
}

function makeService({
  User,
  GuildConfig,
  posts = [],
  postResult = { id: "message-1" },
  nowDate = AWAKE_CLOCK,
  lang = "vi",
} = {}) {
  return createDailyRosterAnnouncementService({
    User,
    GuildConfig,
    getAnnouncementsConfig: (cfg) => cfg.announcements,
    getGuildLanguage: async () => lang,
    postChannelAnnouncement: async (...args) => {
      posts.push(args);
      return postResult;
    },
    t: (key, lang, vars) => `${key}:${lang}:${JSON.stringify(vars)}`,
    nowDate,
  });
}

function completeUser(summary = {
  userCount: 3,
  rosterCount: 5,
  syncedCount: 1,
  settledCount: 1,
  retryExhaustedCount: 1,
}) {
  const existsQueries = [];
  const aggregatePipelines = [];
  return {
    existsQueries,
    aggregatePipelines,
    model: {
      async exists(query) {
        existsQueries.push(query);
        return null;
      },
      async aggregate(pipeline) {
        aggregatePipelines.push(pipeline);
        return [summary];
      },
    },
  };
}

test("daily roster completion waits while any registered user is unfinished", async () => {
  const lifecycle = { closeCalls: 0 };
  const User = {
    async exists(query) {
      assert.deepEqual(query, buildUnfinishedRosterQuery(TARGET_DAY_KEY));
      return { _id: "unfinished-user" };
    },
    async aggregate() {
      assert.fail("aggregate must wait until every registered user settles");
    },
  };
  const GuildConfig = makeGuildConfigCursor([{
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: true, channelId: null },
    },
  }], [], lifecycle);
  const service = makeService({ User, GuildConfig });

  const result = await service.notifyDailyRosterSync(
    makeClient(),
    { targetDayKey: TARGET_DAY_KEY }
  );

  assert.deepEqual(result, { notifiedCount: 0, reason: "unfinished" });
  assert.equal(lifecycle.closeCalls, 1, "early exit must close the guild cursor");
});

test("a completed steady-state tick skips every User query when no guild remains", async () => {
  let existsCalls = 0;
  let aggregateCalls = 0;
  const User = {
    async exists() {
      existsCalls += 1;
      return null;
    },
    async aggregate() {
      aggregateCalls += 1;
      return [];
    },
  };
  const GuildConfig = makeGuildConfigCursor([]);
  const service = makeService({ User, GuildConfig });

  const result = await service.notifyDailyRosterSync(
    makeClient(),
    { targetDayKey: TARGET_DAY_KEY }
  );

  assert.deepEqual(result, { notifiedCount: 0, reason: "no-target-guilds" });
  assert.equal(existsCalls, 0);
  assert.equal(aggregateCalls, 0);
});

test("an unresolvable configured channel skips every User query", async () => {
  let existsCalls = 0;
  let aggregateCalls = 0;
  const User = {
    async exists() {
      existsCalls += 1;
      return null;
    },
    async aggregate() {
      aggregateCalls += 1;
      return [];
    },
  };
  const GuildConfig = makeGuildConfigCursor([{
    guildId: "guild-1",
    raidChannelId: "missing-channel",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: true, channelId: null },
    },
  }]);
  const service = makeService({ User, GuildConfig });

  const result = await service.notifyDailyRosterSync(
    makeClient("channel-1"),
    { targetDayKey: TARGET_DAY_KEY }
  );

  assert.deepEqual(result, { notifiedCount: 0, reason: "no-deliverable-guilds" });
  assert.equal(existsCalls, 0);
  assert.equal(aggregateCalls, 0);
});

test("daily roster summary counts users and rosters in Mongo instead of loading account arrays", async () => {
  const pipeline = buildDailyRosterSummaryPipeline(TARGET_DAY_KEY);
  assert.deepEqual(pipeline[0], {
    $match: {
      "accounts.0": { $exists: true },
      lastAutoManageDailyFinishedDayKey: TARGET_DAY_KEY,
    },
  });
  assert.deepEqual(pipeline[1].$group.rosterCount, {
    $sum: { $size: { $ifNull: ["$accounts", []] } },
  });
  assert.deepEqual(
    pipeline[1].$group.settledCount.$sum.$cond[0].$in[1],
    ["all-private", "no-actionable"]
  );
  assert.deepEqual(
    pipeline[1].$group.retryExhaustedCount.$sum.$cond[0].$in[1],
    ["retry-exhausted", "rate-limited"]
  );
});

test("overlapping replicas claim once and post one aggregate completion", async () => {
  const userFixture = completeUser();
  let storedKey = null;
  let sends = 0;
  const cfg = {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: true, channelId: null },
    },
  };
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async (filter, update) => {
    if (filter.lastDailyRosterSyncKey?.$ne === TARGET_DAY_KEY) {
      if (storedKey === TARGET_DAY_KEY) return null;
      const previous = { ...cfg, lastDailyRosterSyncKey: storedKey };
      storedKey = update.$set.lastDailyRosterSyncKey;
      return previous;
    }
    return null;
  };
  const service = createDailyRosterAnnouncementService({
    User: userFixture.model,
    GuildConfig,
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async () => {
      sends += 1;
      return { id: `message-${sends}` };
    },
    t: (key) => key,
    nowDate: AWAKE_CLOCK,
  });

  await Promise.all([
    service.notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY }),
    service.notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY }),
  ]);

  assert.equal(sends, 1);
  assert.equal(storedKey, TARGET_DAY_KEY);
});

test("send failure rolls back the exact daily claim so a later tick can retry", async () => {
  const userFixture = completeUser();
  const mutations = [];
  const cfg = {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: "2026-10-01",
    announcements: {
      dailyRosterSync: { enabled: true, channelId: null },
    },
  };
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async (filter, update, options) => {
    mutations.push({ filter, update, options });
    return { ...cfg };
  };
  const service = makeService({
    User: userFixture.model,
    GuildConfig,
    postResult: null,
  });

  await service.notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY });

  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], {
    filter: {
      guildId: "guild-1",
      lastDailyRosterSyncKey: TARGET_DAY_KEY,
    },
    update: { $set: { lastDailyRosterSyncKey: "2026-10-01" } },
    options: { returnDocument: "after" },
  });
});

test("a channel config change invalidates the stale scan before it can claim", async () => {
  const userFixture = completeUser();
  const cfg = {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: true, channelId: "channel-1" },
    },
  };
  let claimFilter = null;
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async (filter) => {
    claimFilter = filter;
    return null;
  };
  const posts = [];
  const service = makeService({ User: userFixture.model, GuildConfig, posts });

  const result = await service.notifyDailyRosterSync(
    makeClient(),
    { targetDayKey: TARGET_DAY_KEY }
  );

  assert.equal(result.notifiedCount, 0);
  assert.equal(claimFilter.raidChannelId, "channel-1");
  assert.equal(
    claimFilter["announcements.dailyRosterSync.channelId"],
    "channel-1"
  );
  assert.equal(posts.length, 0);
});

test("disabled daily roster announcements are skipped without a claim", async () => {
  const userFixture = completeUser();
  const cfg = {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: false, channelId: null },
    },
  };
  let claimed = false;
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async () => {
    claimed = true;
    return cfg;
  };
  const service = makeService({ User: userFixture.model, GuildConfig });

  await service.notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY });

  assert.equal(claimed, false);
});

function cleanupRider(overrides = {}) {
  return {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    autoCleanupEnabled: true,
    lastDailyRosterSyncKey: "2026-10-01",
    announcements: { dailyRosterSync: { enabled: true, channelId: null } },
    ...overrides,
  };
}
// 02:00 VN on 2026-10-03: the finished day is TARGET_DAY_KEY.
const AFTER_TARGET_DAY = new Date("2026-10-02T19:00:00.000Z");
const ownChannel = { dailyRosterSync: { enabled: true, channelId: "channel-2" } };

test("a guild whose cleanup notice carries the report gets no separate post", async () => {
  const posts = [];
  const service = makeService({
    User: completeUser().model,
    GuildConfig: makeGuildConfigCursor([cleanupRider()]),
    posts,
  });

  const result = await service.notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY });

  assert.deepEqual(result, { notifiedCount: 0, reason: "no-deliverable-guilds" });
  assert.equal(posts.length, 0);
});

test("a report with its own channel still posts alone when cleanup is on", async () => {
  const posts = [];
  const cfg = cleanupRider({ announcements: ownChannel });
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async () => ({ ...cfg });
  const service = makeService({ User: completeUser().model, GuildConfig, posts });

  const result = await service.notifyDailyRosterSync(makeClient("channel-2"), { targetDayKey: TARGET_DAY_KEY });

  assert.equal(result.notifiedCount, 1);
  assert.equal(posts.length, 1);
});

test("the cleanup notice claims the finished day's report once, dated in the guild language", async () => {
  for (const [lang, date] of [["vi", "02/10"], ["jp", "10/02"], ["en", "2 Oct"]]) {
    const claims = [];
    const GuildConfig = {
      findOneAndUpdate: async (filter, update) => {
        claims.push({ filter, update });
        return claims.length === 1 ? cleanupRider() : null;
      },
    };
    const service = makeService({ User: completeUser().model, GuildConfig });

    const digest = await service.claimCleanupDigest({ cfg: cleanupRider(), lang, now: AFTER_TARGET_DAY });

    assert.match(digest.content, new RegExp(`^announcements\\.daily-roster-sync\\.body:${lang}:`));
    assert.equal(JSON.parse(digest.content.split(`:${lang}:`)[1]).date, date);
    assert.equal(claims[0].update.$set.lastDailyRosterSyncKey, TARGET_DAY_KEY);
    assert.equal(
      await service.claimCleanupDigest({ cfg: cleanupRider(), lang, now: AFTER_TARGET_DAY }),
      null,
      "an overlapping replica loses the claim"
    );
  }
});

test("the cleanup notice carries no report before every roster settles, after it was sent, or when it has its own channel", async () => {
  const GuildConfig = { findOneAndUpdate: async () => assert.fail("nothing to claim") };
  const busy = makeService({
    User: { exists: async () => ({ _id: "busy" }), aggregate: async () => assert.fail("still unfinished") },
    GuildConfig,
  });
  const done = makeService({ User: completeUser().model, GuildConfig });

  assert.equal(await busy.claimCleanupDigest({ cfg: cleanupRider(), lang: "vi", now: AFTER_TARGET_DAY }), null);
  assert.equal(await done.claimCleanupDigest({
    cfg: cleanupRider({ lastDailyRosterSyncKey: TARGET_DAY_KEY }), lang: "vi", now: AFTER_TARGET_DAY,
  }), null);
  assert.equal(await done.claimCleanupDigest({
    cfg: cleanupRider({ announcements: ownChannel }), lang: "vi", now: AFTER_TARGET_DAY,
  }), null);
});

test("daily roster report waits for Artist to wake up", async () => {
  const userFixture = completeUser();
  const claims = [];
  const posts = [];
  const cfg = {
    guildId: "guild-1",
    raidChannelId: "channel-1",
    lastDailyRosterSyncKey: null,
    announcements: {
      dailyRosterSync: { enabled: true, channelId: null },
    },
  };
  const GuildConfig = makeGuildConfigCursor([cfg]);
  GuildConfig.findOneAndUpdate = async (filter, update) => {
    claims.push(update);
    return { ...cfg };
  };
  const run = (iso) => makeService({
    User: userFixture.model,
    GuildConfig,
    posts,
    nowDate: () => new Date(iso),
  }).notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY });

  const night = await run("2026-10-02T20:00:00.000Z"); // 03:00 VN
  assert.equal(night.notifiedCount, 0);
  assert.equal(claims.length, 0);
  assert.equal(posts.length, 0);

  const morning = await run("2026-10-03T02:00:00.000Z"); // 09:00 VN
  assert.equal(morning.notifiedCount, 1);
  assert.equal(claims.length, 1);
  assert.equal(posts.length, 1);
});

test("daily roster report follows the guild's clock: en sleeps at 04:00 UTC while vi is awake", async () => {
  const postsFor = async (lang) => {
    const posts = [];
    const cfg = {
      guildId: "guild-1",
      raidChannelId: "channel-1",
      lastDailyRosterSyncKey: null,
      announcements: { dailyRosterSync: { enabled: true, channelId: null } },
    };
    const GuildConfig = makeGuildConfigCursor([cfg]);
    GuildConfig.findOneAndUpdate = async () => ({ ...cfg });
    await makeService({
      User: completeUser().model,
      GuildConfig,
      posts,
      lang,
      nowDate: () => new Date("2026-10-03T04:00:00.000Z"), // 11:00 VN
    }).notifyDailyRosterSync(makeClient(), { targetDayKey: TARGET_DAY_KEY });
    return posts.length;
  };

  assert.equal(await postsFor("en"), 0);
  assert.equal(await postsFor("vi"), 1);
});
