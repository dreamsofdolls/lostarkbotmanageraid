"use strict";

process.env.LOCAL_SYNC_TOKEN_SECRET = "test-secret-at-least-16-chars-long";

const { PassThrough } = require("node:stream");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");

const User = require("../bot/models/user");
const { createDiscordIdentityCache } = require("../bot/services/discord/user-identity-cache");
const { createApplyEndpoint } = require("../bot/services/local-sync/http/endpoints/apply-endpoint");
const { mintToken } = require("../bot/services/local-sync");
const { recordLocalSyncSuccess } = require("../bot/services/local-sync/core/state");
const { createRaidSetCommand } = require("../bot/handlers/raid/set");
const {
  createDailyRosterAnnouncementService,
} = require("../bot/services/raid/schedulers/daily-roster-announcement");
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
  normalizeAssignedRaid,
  getGateKeys,
  RAID_REQUIREMENT_MAP,
} = require("../bot/utils/raid/common/character");
const {
  getRaidRequirementList,
  getGatesForRaid,
} = require("../bot/domain/raid-catalog");

test("discord identity cache skips repeated updateOne when unchanged, refreshes on rename, and does not cache errors", async () => {
  let nowMs = 1_000_000;
  let updateCalls = 0;
  let nextResult = { matchedCount: 1 };
  let shouldThrow = false;

  const cacheIdentity = createDiscordIdentityCache({
    User: {
      async updateOne() {
        updateCalls += 1;
        if (shouldThrow) throw new Error("transient write fail");
        return nextResult;
      },
    },
    buildDiscordIdentityFields: (interaction) => ({
      discordUsername: interaction.user.username,
      discordDisplayName: interaction.user.displayName,
    }),
    nowFn: () => nowMs,
    matchedTtlMs: 10_000,
    unmatchedTtlMs: 2_000,
    maxEntries: 2,
    log: { warn() {} },
  });

  const makeInteraction = (id, username, displayName) => ({
    user: { id, username, displayName },
  });

  await cacheIdentity(makeInteraction("u1", "alice", "Alice"));
  assert.equal(updateCalls, 1);

  // Same identity within matchedTtlMs skips DB write.
  nowMs += 5_000;
  await cacheIdentity(makeInteraction("u1", "alice", "Alice"));
  assert.equal(updateCalls, 1);

  // Display-name change writes immediately.
  await cacheIdentity(makeInteraction("u1", "alice", "Alice New"));
  assert.equal(updateCalls, 2);

  // Unmatched result uses shorter TTL.
  nextResult = { matchedCount: 0 };
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 3);
  nowMs += 1_000;
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 3);
  nowMs += 1_500;
  await cacheIdentity(makeInteraction("u2", "bob", "Bob"));
  assert.equal(updateCalls, 4);

  // Error is never cached.
  shouldThrow = true;
  await cacheIdentity(makeInteraction("u3", "carol", "Carol"));
  assert.equal(updateCalls, 5);
  shouldThrow = false;
  await cacheIdentity(makeInteraction("u3", "carol", "Carol"));
  assert.equal(updateCalls, 6);
});

test("apply endpoint requests only the scope field when validating the preview job", async () => {
  const jobId = "11111111-2222-4333-8444-555555555555";
  const token = mintToken("u1", undefined, "en", null, "full");
  const selectedFields = [];
  const handler = createApplyEndpoint({
    User: {
      findOne() {
        return {
          select: () => ({
            lean: async () => ({
              discordId: "u1",
              localSyncEnabled: true,
              autoManageEnabled: false,
              lastLocalSyncToken: token,
              lastLocalSyncTokenExpAt: 9_999_999_999,
            }),
          }),
        };
      },
    },
    PreviewModel: {
      findOne() {
        return {
          select(fields) {
            selectedFields.push(fields);
            return {
              lean: async () => ({ scope: "full" }),
            };
          },
        };
      },
    },
    applyPreviewJob: async () => ({
      ok: true,
      state: "applied",
      result: { applied: [], rejected: [] },
    }),
    log: { error() {} },
  });

  const req = new PassThrough();
  req.method = "POST";
  req.headers = { authorization: `Bearer ${token}` };
  process.nextTick(() => req.end(JSON.stringify({ jobId })));
  const res = {
    status: null,
    body: "",
    writeHead(status) { this.status = status; },
    end(body) { this.body = body || ""; },
  };

  await handler(req, res);
  assert.equal(res.status, 200);
  assert.deepEqual(selectedFields, ["scope"]);
});

test("recordLocalSyncSuccess projects only _id with lean when supported by the Mongoose query", async () => {
  let selected = null;
  let leaned = false;
  const result = await recordLocalSyncSuccess("u1", {
    UserModel: {
      findOneAndUpdate() {
        return {
          select(fields) {
            selected = fields;
            return {
              lean: async () => {
                leaned = true;
                return { _id: "abc" };
              },
            };
          },
        };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(selected, "_id");
  assert.equal(leaned, true);
});

test("/raid-set reuses the committed document for its receipt instead of re-reading User from Mongo", async () => {
  let findOneCalls = 0;
  let stored = {
    discordId: "user-1",
    language: "en",
    accounts: [
      {
        accountName: "MainRoster",
        characters: [
          {
            id: "c1",
            name: "Aria",
            class: "Bard",
            itemLevel: 1740,
            assignedRaids: {},
          },
        ],
      },
    ],
  };

  const UserStub = {
    findOne({ discordId }) {
      findOneCalls += 1;
      const snapshot = discordId === stored.discordId ? structuredClone(stored) : null;
      const doc = snapshot
        ? {
            ...structuredClone(snapshot),
            markModified() {},
            toObject() {
              return structuredClone({
                discordId: this.discordId,
                language: this.language,
                accounts: this.accounts,
              });
            },
            async save() {
              stored = this.toObject();
              return this;
            },
          }
        : null;
      return {
        lean: async () => snapshot,
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    },
  };

  const command = createRaidSetCommand({
    EmbedBuilder,
    MessageFlags,
    UI,
    User: UserStub,
    saveWithRetry: async (op) => op(),
    ensureFreshWeek: () => false,
    normalizeName,
    getCharacterName,
    getCharacterClass,
    createCharacterId,
    loadUserForAutocomplete: async () => structuredClone(stored),
    loadAccountsRegisteredBy: async () => [],
    getAccessibleAccounts: async () => [],
    loadAccessibleAccountsForAutocomplete: async () => [],
    isManagerId: () => false,
    getRaidRequirementList,
    RAID_REQUIREMENT_MAP,
    getGatesForRaid,
    ensureAssignedRaids,
    normalizeAssignedRaid,
    getGateKeys,
    toModeLabel,
  });

  const replies = [];
  await command.handleRaidSetCommand({
    user: { id: "user-1" },
    deferReply: async () => {},
    editReply: async (payload) => { replies.push(payload); },
    options: {
      getString: (name) => ({
        roster: "MainRoster",
        character: "Aria",
        raid: "kazeros_hard",
        status: "complete",
        gate: null,
      }[name] ?? null),
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(findOneCalls, 1, "only the write-loop User.findOne should run; no post-save receipt re-read");
});

test("claimCleanupDigest memoizes daily roster summary within one cleanup tick Date across multiple guilds", async () => {
  let existsCalls = 0;
  let aggregateCalls = 0;
  const service = createDailyRosterAnnouncementService({
    User: {
      exists: async () => {
        existsCalls += 1;
        return null;
      },
      aggregate: async () => {
        aggregateCalls += 1;
        return [{ userCount: 2, rosterCount: 3 }];
      },
    },
    GuildConfig: {
      findOneAndUpdate: async () => ({ lastDailyRosterSyncKey: null }),
    },
    getAnnouncementsConfig: () => ({ dailyRosterSync: { enabled: true, channelId: null } }),
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: async () => ({ id: "m1" }),
    t: (key) => key,
  });

  const tickNow = new Date("2026-10-03T02:00:00.000Z");
  const cfg1 = { guildId: "g1", autoCleanupEnabled: true, raidChannelId: "c1", lastDailyRosterSyncKey: null };
  const cfg2 = { guildId: "g2", autoCleanupEnabled: true, raidChannelId: "c2", lastDailyRosterSyncKey: null };

  const d1 = await service.claimCleanupDigest({ cfg: cfg1, lang: "vi", now: tickNow });
  const d2 = await service.claimCleanupDigest({ cfg: cfg2, lang: "vi", now: tickNow });
  assert.ok(d1?.content);
  assert.ok(d2?.content);
  assert.equal(existsCalls, 1);
  assert.equal(aggregateCalls, 1);

  // A new tick Date refreshes the summary.
  const nextTickNow = new Date("2026-10-03T02:05:00.000Z");
  await service.claimCleanupDigest({ cfg: cfg1, lang: "vi", now: nextTickNow });
  assert.equal(existsCalls, 2);
  assert.equal(aggregateCalls, 2);
});

test("User schema omits dead multikey raid-check indexes while keeping active query indexes", () => {
  const indexNames = User.schema.indexes().map(([, opts]) => opts?.name).filter(Boolean);
  assert.ok(!indexNames.includes("raid_check_item_level_scan"));
  assert.ok(!indexNames.includes("raid_check_refresh_scan"));
  assert.ok(indexNames.includes("registered_by_scan"));
  assert.ok(indexNames.includes("sync_party_character_lookup"));
  assert.ok(indexNames.includes("daily_roster_outcome_scan"));
});
