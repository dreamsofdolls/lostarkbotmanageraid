process.env.LOCAL_SYNC_TOKEN_SECRET = "test-secret-at-least-16-chars-long";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} = require("discord.js");

const { UI, NoticeKind, buildNoticeEmbed, formatGold } = require("../bot/utils/raid/common/shared");
const { t } = require("../bot/services/i18n");
const {
  buildLocalSyncConsolePayload,
} = require("../bot/handlers/local-sync/discord-console-ui");
const {
  createLocalSyncDiscordConsole,
  previewSummaryForJob,
  shouldOpenRaidStatusSurface,
} = require("../bot/handlers/local-sync/discord-console");
const {
  applyPreviewJob,
  cancelPreviewJob,
  COMPANION_SCOPE,
  PREVIEW_APPLY_LEASE_MS,
} = require("../bot/services/local-sync");
const { fingerprintToken } = require("../bot/services/local-sync/core/preview-jobs");
const { subscribeLocalSyncApplied } = require("../bot/services/local-sync/core/apply-events");
const { runLocalSyncViewAction } = require("../bot/handlers/raid-status/sync/local-sync-view");

function makeJob(overrides = {}) {
  return {
    jobId: "11111111-2222-4333-8444-555555555555",
    discordId: "u1",
    scope: "full",
    status: "pending",
    failureReason: "",
    tokenFingerprint: "",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    deltas: [{
      boss: "Armoche, Sentinel of the Abyss",
      difficulty: "Hard",
      cleared: true,
      charName: "Aki",
      lastClearMs: Date.now(),
    }],
    ...overrides,
  };
}

function componentIds(payload) {
  return payload.components.flatMap((row) =>
    row.toJSON().components.map((component) => component.custom_id || component.url)
  );
}

// The roster makeJob()'s delta belongs to. Against an empty roster the preview
// projects no gates, which is a "nothing new" card without Sync.
function makeAkiRoster() {
  return [{
    accountName: "Roster",
    characters: [{
      name: "Aki",
      class: "Bard",
      itemLevel: 1750,
      isGoldEarner: true,
      assignedRaids: {},
    }],
  }];
}

test("pending Discord console renders preview details and durable job buttons", () => {
  const job = makeJob();
  const payload = buildLocalSyncConsolePayload({
    job,
    summary: {
      changes: { chars: 1, raids: 1, gates: 1 },
      changeDetails: [{
        charName: "Aki",
        raids: [{ raidKey: "armoche", modeKey: "hard", gates: ["G2"] }],
      }],
      completion: { percent: 25, projectedPercent: 50 },
      goldDelta: { total: 17_000 },
    },
    readerUrl: "https://example.test/sync?token=x",
    activeScope: "full",
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
    formatGold: (value) => `${value} G`,
  });

  const embed = payload.embeds[0].toJSON();
  assert.match(embed.title, /Local Sync Console/);
  assert.match(embed.description, /⏳ \*\*Xem trước\*\*/);
  const characterField = embed.fields.find((field) => field.name === "Aki");
  assert.ok(characterField);
  assert.match(characterField.value, /G2/);
  assert.doesNotMatch(characterField.value, /G1/);
  // One row: the three preview actions, then the link that leaves Discord.
  assert.equal(payload.components.length, 1);
  assert.deepEqual(componentIds(payload), [
    `local-sync:apply:${job.jobId}`,
    `local-sync:cancel:${job.jobId}`,
    `local-sync:refresh:${job.jobId}`,
    "https://example.test/sync?token=x",
  ]);
});

test("expired Discord console removes apply and cancel actions", () => {
  const job = makeJob({ expiresAt: new Date(Date.now() - 1) });
  const payload = buildLocalSyncConsolePayload({
    job,
    summary: { changes: { chars: 1, raids: 1, gates: 1 } },
    activeScope: "full",
    lang: "en",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
  });

  assert.deepEqual(componentIds(payload), [`local-sync:refresh:${job.jobId}`]);
  assert.match(payload.embeds[0].toJSON().description, /Expired/);
});

test("retryable write errors keep the Sync action and explain what was retained", () => {
  const job = makeJob({ failureReason: "write_error" });
  const payload = buildLocalSyncConsolePayload({
    job,
    summary: { changes: { chars: 1, raids: 1, gates: 1 } },
    activeScope: "full",
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
  });

  assert.match(payload.embeds[0].toJSON().description, /chưa ghi được vào DB/);
  assert.ok(componentIds(payload).includes(`local-sync:apply:${job.jobId}`));
});

test("party write errors identify the unfinished party propagation", () => {
  const job = makeJob({ failureReason: "party_write_error" });
  const payload = buildLocalSyncConsolePayload({
    job,
    summary: { changes: { chars: 1, raids: 1, gates: 1 } },
    activeScope: "full",
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
  });

  assert.match(payload.embeds[0].toJSON().description, /roster trong party/);
  assert.ok(componentIds(payload).includes(`local-sync:apply:${job.jobId}`));
});

test("durable Local Sync buttons reserve the review console for actionable preview states", () => {
  const scope = COMPANION_SCOPE.full;
  assert.equal(shouldOpenRaidStatusSurface(null, scope), true);
  assert.equal(shouldOpenRaidStatusSurface(makeJob(), scope), false);
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "applying" }), scope), false);
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "failed" }), scope), false);
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "applied" }), scope), true);
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "cancelled" }), scope), true);
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "superseded" }), scope), true);
  assert.equal(
    shouldOpenRaidStatusSurface(makeJob({ expiresAt: new Date(Date.now() - 1) }), scope),
    true
  );
  assert.equal(shouldOpenRaidStatusSurface(makeJob({ status: "applied" }), null), false);
});

function makeConsoleUserQuery(userDoc) {
  return {
    select() { return this; },
    async lean() { return userDoc; },
  };
}

function makeConsoleUserModel(userDoc) {
  return {
    findOne() {
      return makeConsoleUserQuery(userDoc);
    },
    async findOneAndUpdate() {
      return userDoc;
    },
    async updateOne() {
      return { matchedCount: 1 };
    },
  };
}

test("reopening a pending console re-projects it from the latest User snapshot", async () => {
  const discordId = "raid-sync-fresh-projection-user";
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [],
  };
  const pendingJob = makeJob({
    discordId,
    projection: {
      changes: { chars: 99, raids: 99, gates: 99 },
    },
  });
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: makeConsoleUserModel(userDoc),
  });
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  let payload;
  try {
    payload = await service.buildConsole(
      { id: discordId, username: "Aki" },
      { job: pendingJob, lang: "en", userDoc }
    );
  } finally {
    if (previousBaseUrl == null) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  }

  // The fresh projection finds nothing to write, so the card says so instead
  // of repeating the stale stored totals.
  const description = payload.embeds[0].toJSON().description;
  assert.match(description, /\*\*Nothing new\*\*/);
  assert.doesNotMatch(description, /\*\*99\*\*/);
});

test("an applied console still lists what it synced once that progress is written", async () => {
  const {
    projectSummary,
    bucketizeCurrentWeekDeltas,
  } = require("../bot/services/local-sync/core/preview-projection");
  const { getCurrentResetStartMs } = require("../bot/services/raid/schedulers/weekly-reset");
  const discordId = "raid-sync-applied-body-user";
  const week = getCurrentResetStartMs();
  const deltas = [{
    cleared: true,
    charName: "Qiylyn",
    boss: "Abyss Lord Kazeros",
    difficulty: "Hard",
    lastClearMs: week + 1000,
  }];
  const preview = projectSummary(
    [{
      accountName: "Qiylyn",
      characters: [{
        name: "Qiylyn",
        class: "Berserker",
        itemLevel: 1755,
        isGoldEarner: true,
        assignedRaids: { kazeros: { modeKey: "hard" } },
      }],
    }],
    bucketizeCurrentWeekDeltas(deltas, week),
    { scope: "full", currentWeekStartMs: week }
  );
  assert.equal(preview.changes.chars, 1);
  const appliedJob = makeJob({
    discordId,
    status: "applied",
    deltas,
    // The shape the preview-job endpoint stores at creation.
    projection: {
      changes: preview.changes,
      changeDetails: preview.changeDetails,
      completion: preview.completion,
      goldDelta: preview.goldDelta,
    },
    result: { applied: [{ charName: "Qiylyn" }], skipped: [], rejected: [] },
  });
  // After Sync the roster already carries these gates.
  const writtenUserDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: preview.accountsAfterSync,
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    formatGold,
    User: makeConsoleUserModel(writtenUserDoc),
  });
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  let payload;
  try {
    payload = await service.buildConsole(
      { id: discordId, username: "Qiylyn" },
      { job: appliedJob, lang: "en", userDoc: writtenUserDoc }
    );
  } finally {
    if (previousBaseUrl == null) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  }

  const embed = payload.embeds[0].toJSON();
  assert.match(embed.description, /✅ \*\*Synced\*\*/);
  assert.match(embed.description, /Artist has written the changes below\./);
  assert.match(embed.description, /\*\*Changes:\*\* \*\*1\*\* chars/);
  assert.equal(embed.fields.some((field) => field.name === "Nothing new"), false);
  // The same two-column row the pending card showed, read off the written roster.
  const written = embed.fields.find((field) => field.name.startsWith("Qiylyn ·"));
  assert.equal(written.inline, true);
  assert.match(written.value, /Kazeros Hard · 1\/2/);
});

test("a successful Discord apply replaces the console with a live raid-status session", async () => {
  const discordId = "raid-sync-apply-handoff-user";
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Roster",
      characters: [{
        name: "Aki",
        class: "Artist",
        itemLevel: 1750,
        isGoldEarner: true,
        assignedRaids: {},
      }],
    }],
  };
  const pendingJob = makeJob({ discordId });
  const PreviewModel = makePreviewModel(pendingJob);
  const handoffs = [];
  const interaction = {
    customId: `local-sync:apply:${pendingJob.jobId}`,
    user: { id: discordId, username: "Aki" },
    deferredUpdates: 0,
    edits: [],
    async deferUpdate() {
      this.deferredUpdates += 1;
    },
    async editReply(payload) {
      this.edits.push(payload);
      return payload;
    },
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: makeConsoleUserModel(userDoc),
    PreviewModel,
    applyRaidSetForDiscordId: async () => ({
      matched: true,
      updated: true,
      displayName: "Aki",
    }),
    openRaidStatusSession: async (sourceInteraction, options) => {
      handoffs.push({ sourceInteraction, options });
    },
  });

  await service.handleLocalSyncButton(interaction);

  assert.equal(interaction.deferredUpdates, 1);
  assert.equal(interaction.edits.length, 0);
  assert.equal(PreviewModel.value.status, "applied");
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].sourceInteraction, interaction);
  assert.equal(handoffs[0].options.alreadyDeferred, true);
  // The Local Sync card already states the result; a content line would repeat it.
  assert.equal(handoffs[0].options.content, undefined);
});

test("cancelling a preview replaces the console with Raid Status without writing", async () => {
  const discordId = "raid-sync-cancel-handoff-user";
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [],
  };
  const pendingJob = makeJob({ discordId });
  const PreviewModel = makePreviewModel(pendingJob);
  const handoffs = [];
  const interaction = {
    customId: `local-sync:cancel:${pendingJob.jobId}`,
    user: { id: discordId, username: "Aki" },
    deferredUpdates: 0,
    async deferUpdate() { this.deferredUpdates += 1; },
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: makeConsoleUserModel(userDoc),
    PreviewModel,
    openRaidStatusSession: async (sourceInteraction, options) => {
      handoffs.push({ sourceInteraction, options });
    },
  });

  await service.handleLocalSyncButton(interaction);

  assert.equal(interaction.deferredUpdates, 1);
  assert.equal(PreviewModel.value.status, "cancelled");
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].options.content, undefined);
});

test("global Local Sync buttons acknowledge quickly but reject a different Discord owner", async () => {
  const ownerJob = makeJob({ discordId: "preview-owner" });
  const replies = [];
  const interaction = {
    customId: `local-sync:apply:${ownerJob.jobId}`,
    user: { id: "other-user", username: "Other" },
    deferredUpdates: 0,
    async deferUpdate() { this.deferredUpdates += 1; },
    async followUp(payload) { replies.push(payload); },
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: makeConsoleUserModel({ discordId: "other-user", language: "en" }),
    PreviewModel: { findOne: () => ownerJob },
  });

  await service.handleLocalSyncButton(interaction);

  assert.equal(interaction.deferredUpdates, 1);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, 64);
  assert.equal(replies[0].content, undefined);
  // A guard card with the shared owner copy.
  const guardIcon = buildNoticeEmbed(EmbedBuilder, { kind: NoticeKind.GUARD, title: "x" }).toJSON().title.slice(0, -1);
  const card = replies[0].embeds[0].toJSON();
  assert.equal(card.title, `${guardIcon}${t("local-sync-discord.notOwnerTitle", "en")}`);
  assert.match(card.description, /different Discord account/);
  assert.equal(card.footer.text, `💡 ${t("local-sync-discord.notOwnerTip", "en")}`);
});

function matchesFilter(doc, filter) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "$or") {
      if (!expected.some((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if (Object.prototype.hasOwnProperty.call(expected, "$gt")) {
        if (!(Number(new Date(doc[key])) > Number(expected.$gt))) return false;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(expected, "$lte")) {
        if (!(Number(new Date(doc[key])) <= Number(expected.$lte))) return false;
        continue;
      }
    }
    if (expected === null) {
      if (doc[key] != null) return false;
      continue;
    }
    if (expected instanceof Date) {
      if (Number(new Date(doc[key])) !== Number(expected)) return false;
      continue;
    }
    if (doc[key] !== expected) return false;
  }
  return true;
}

function makePreviewModel(initialJob) {
  let job = { ...initialJob };
  return {
    get value() { return job; },
    findOne(filter) {
      return matchesFilter(job, filter) ? { ...job } : null;
    },
    async findOneAndUpdate(filter, update) {
      if (!matchesFilter(job, filter)) return null;
      job = { ...job, ...(update?.$set || {}) };
      return { ...job };
    },
  };
}

test("Discord apply claims a preview atomically and is idempotent", async () => {
  const job = makeJob();
  const PreviewModel = makePreviewModel(job);
  const writes = [];
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Roster",
      characters: [{
        name: "Aki",
        class: "Artist",
        itemLevel: 1750,
        isGoldEarner: true,
        assignedRaids: {},
      }],
    }],
  };
  const UserModel = {
    findOne() {
      return { select: () => ({ lean: async () => userDoc }) };
    },
    async findOneAndUpdate() {
      return userDoc;
    },
    async updateOne() {
      return { matchedCount: 1 };
    },
  };
  const deps = {
    PreviewModel,
    UserModel,
    applyRaidSetForDiscordId: async (args) => {
      writes.push(args);
      return { matched: true, updated: true, displayName: "Aki" };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  const second = await applyPreviewJob(job.jobId, "u1", deps);

  assert.equal(first.ok, true);
  assert.equal(first.state, "applied");
  assert.equal(first.result.applied.length, 1);
  assert.equal(PreviewModel.value.status, "applied");
  assert.equal(writes.length, 1);
  assert.equal(second.ok, false);
  assert.equal(second.state, "applied");
  assert.equal(writes.length, 1, "a second click must not write again");
});

test("concurrent Full preview jobs share the user sync slot and the busy job can retry", async () => {
  const firstJob = makeJob({ jobId: "11111111-2222-4333-8444-111111111111" });
  const secondJob = makeJob({ jobId: "22222222-2222-4333-8444-222222222222" });
  const firstModel = makePreviewModel(firstJob);
  const secondModel = makePreviewModel(secondJob);
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [{
      accountName: "Roster",
      characters: [{ name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const UserModel = makeConsoleUserModel(userDoc);
  let slotHeld = false;
  let markFirstWrite;
  let releaseFirstWrite;
  const firstWriteStarted = new Promise((resolve) => { markFirstWrite = resolve; });
  const firstWriteGate = new Promise((resolve) => { releaseFirstWrite = resolve; });
  let secondWrites = 0;
  const slotDeps = {
    acquireAutoManageSyncSlot: async () => {
      if (slotHeld) return { acquired: false, reason: "in-flight", release: () => {} };
      slotHeld = true;
      return { acquired: true, release: () => { slotHeld = false; } };
    },
  };
  const commonDeps = { UserModel, shrinkSourceToken: false, ...slotDeps };
  const applySecond = () => applyPreviewJob(secondJob.jobId, "u1", {
    ...commonDeps,
    PreviewModel: secondModel,
    applyRaidSetForDiscordId: async () => {
      secondWrites += 1;
      return { matched: true, updated: true, displayName: "Aki" };
    },
  });

  const firstApply = applyPreviewJob(firstJob.jobId, "u1", {
    ...commonDeps,
    PreviewModel: firstModel,
    applyRaidSetForDiscordId: async () => {
      markFirstWrite();
      await firstWriteGate;
      return { matched: true, updated: true, displayName: "Aki" };
    },
  });
  await firstWriteStarted;
  const busy = await applySecond();
  releaseFirstWrite();
  const first = await firstApply;

  assert.equal(first.state, "applied");
  assert.equal(busy.state, "busy");
  assert.equal(busy.job.status, "pending");
  assert.equal(secondModel.value.status, "pending");
  assert.equal(secondWrites, 0);

  const retried = await applySecond();
  assert.equal(retried.state, "applied");
  assert.equal(secondWrites, 1);
});

test("a Discord apply shortens the source link while a web apply keeps it", async () => {
  const sourceToken = "source-link-token";
  async function applyWith(extraDeps) {
    const PreviewModel = makePreviewModel(makeJob({ tokenFingerprint: fingerprintToken(sourceToken) }));
    const expiryWrites = [];
    const userDoc = {
      discordId: "u1",
      localSyncEnabled: true,
      autoManageEnabled: false,
      lastLocalSyncToken: sourceToken,
      accounts: [{
        accountName: "Roster",
        characters: [{ name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} }],
      }],
    };
    const outcome = await applyPreviewJob("11111111-2222-4333-8444-555555555555", "u1", {
      PreviewModel,
      UserModel: {
        findOne: () => makeConsoleUserQuery(userDoc),
        async findOneAndUpdate() { return userDoc; },
        async updateOne(filter, update) {
          if (update?.$set?.lastLocalSyncTokenExpAt) expiryWrites.push(update.$set);
          return { matchedCount: 1 };
        },
      },
      applyRaidSetForDiscordId: async () => ({ matched: true, updated: true, displayName: "Aki" }),
      ...extraDeps,
    });
    return { outcome, expiryWrites };
  }

  const discord = await applyWith({});
  const web = await applyWith({ shrinkSourceToken: false });

  assert.equal(discord.outcome.state, "applied");
  assert.equal(discord.expiryWrites.length, 1);
  assert.equal(typeof discord.outcome.result.newExpSec, "number");
  assert.equal(web.outcome.state, "applied");
  assert.equal(web.expiryWrites.length, 0);
  assert.equal(web.outcome.result.newExpSec, null);
});

test("full Local Sync applies an evidenced party gate to a registered roster owner", async () => {
  const job = makeJob();
  job.deltas[0].difficulty = "Normal";
  job.partyDeltas = [{
    ...job.deltas[0],
    charName: "Bao",
    sourceCharName: "Aki",
  }];
  const PreviewModel = makePreviewModel(job);
  const sourceUser = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Source roster",
      characters: [{
        name: "Aki",
        class: "Artist",
        itemLevel: 1750,
        assignedRaids: { armoche: { modeKey: "solo" } },
      }],
    }],
  };
  // Neither sync mode is on: the owner is reached through registration alone.
  const targetUser = {
    discordId: "u2",
    discordDisplayName: "Tinh Hoa",
    localSyncEnabled: false,
    autoManageEnabled: false,
    accounts: [{
      accountName: "Target roster",
      characters: [{
        name: "Bao",
        class: "Bard",
        itemLevel: 1750,
        assignedRaids: {},
      }],
    }],
  };
  let partyQueries = 0;
  const UserModel = {
    findOne() {
      return makeConsoleUserQuery(sourceUser);
    },
    find() {
      partyQueries += 1;
      return {
        select() { return this; },
        collation() { return this; },
        async lean() { return [targetUser]; },
      };
    },
    async findOneAndUpdate() {
      return sourceUser;
    },
    async updateOne() {
      return { matchedCount: 1 };
    },
  };
  const writes = [];

  const outcome = await applyPreviewJob(job.jobId, "u1", {
    PreviewModel,
    UserModel,
    applyRaidSetForDiscordId: async (args) => {
      writes.push(args);
      return {
        matched: true,
        updated: true,
        displayName: args.characterName,
      };
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.partyPropagation.applied, 1);
  assert.deepEqual(outcome.result.applied.map((entry) => entry.charName), ["Aki", "Bao"]);
  assert.equal(outcome.result.applied[1].propagated, true);
  assert.deepEqual(writes.map((entry) => entry.discordId), ["u1", "u2"]);
  assert.equal(writes[0].raidMeta.modeKey, "solo");
  assert.equal(writes[1].raidMeta.modeKey, "normal");
  assert.equal(writes[1].requireRaidUntouched, true);
  assert.equal(partyQueries, 1);

  // Bao is in u2's roster, not u1's, so only the stored result can name it,
  // with the class, item level and owner name kept when it was written.
  const party = renderBody(null, null, PreviewModel.value).embeds[1].toJSON();
  assert.equal(party.title, "👥 Người cùng party cũng được cập nhật (1)");
  assert.deepEqual(
    party.fields.slice(0, 2).map((f) => [f.name, f.value]),
    [["👤 Tinh Hoa (1)", "​"], ["Bao · 1750", "🟢 Act 4 Normal · 2/2"]]
  );
});

test("any Local Sync apply path refreshes the open /raid-status card of a party owner it wrote for", async (t) => {
  const { createRaidStatusLiveApplyRefresh } = require("../bot/handlers/raid-status/sync/live-apply-refresh");
  const job = makeJob();
  job.deltas[0].difficulty = "Normal";
  job.partyDeltas = [{ ...job.deltas[0], charName: "Bao", sourceCharName: "Aki" }];
  const sourceUser = {
    discordId: "u1", localSyncEnabled: true, autoManageEnabled: false, lastLocalSyncToken: null,
    accounts: [{ accountName: "Source", characters: [{ name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} }] }],
  };
  const targetUser = {
    discordId: "u2", localSyncEnabled: false, autoManageEnabled: false,
    accounts: [{ accountName: "Target", characters: [{ name: "Bao", class: "Bard", itemLevel: 1750, assignedRaids: {} }] }],
  };
  let partyOwnerRedraws = 0;
  const partyOwnerCard = createRaidStatusLiveApplyRefresh({
    viewerDiscordId: "u2",
    getAccounts: () => [],
    getCurrentView: () => "raids",
    isSessionEnded: () => false,
    reloadViewerAccounts: async () => {},
    rebuildStatusUserMeta: () => {},
    refreshLocalSyncSnapshot: async () => null,
    setLocalSyncSnapshot: () => {},
    redrawMessage: async () => { partyOwnerRedraws += 1; },
  });
  partyOwnerCard.start();
  t.after(() => partyOwnerCard.stop());

  // The core apply is what the Reader endpoint, the Discord console and the
  // in-card Local Sync view all call.
  const outcome = await applyPreviewJob(job.jobId, "u1", {
    PreviewModel: makePreviewModel(job),
    UserModel: {
      findOne() { return makeConsoleUserQuery(sourceUser); },
      find() {
        return { select() { return this; }, collation() { return this; }, async lean() { return [targetUser]; } };
      },
      async findOneAndUpdate() { return sourceUser; },
      async updateOne() { return { matchedCount: 1 }; },
    },
    applyRaidSetForDiscordId: async (args) => ({ matched: true, updated: true, displayName: args.characterName }),
  });
  await partyOwnerCard.flush();

  assert.equal(outcome.result.partyPropagation.applied, 1);
  assert.equal(partyOwnerRedraws, 1);
});

// A Full owner holding one pending job over the Aki roster, with writers that
// accept every write. `deps` overrides the models and writers.
function makeOwnerApply(discordId, { userOverrides = {}, jobOverrides = {}, deps = {} } = {}) {
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: makeAkiRoster(),
    ...userOverrides,
  };
  const job = makeJob({ discordId, ...jobOverrides });
  const PreviewModel = makePreviewModel(job);
  const UserModel = makeConsoleUserModel(userDoc);
  return {
    job,
    PreviewModel,
    UserModel,
    deps: {
      PreviewModel,
      UserModel,
      applyRaidSetForDiscordId: async () => ({ matched: true, updated: true, displayName: "Aki" }),
      ...deps,
    },
  };
}

function collectOwnerEvents(t, discordId) {
  const events = [];
  t.after(subscribeLocalSyncApplied(discordId, (event) => { events.push(event); }));
  return events;
}

test("a Discord console apply refreshes the job owner's open cards once", async (t) => {
  const discordId = "owner-console-apply";
  const { job, PreviewModel, UserModel, deps } = makeOwnerApply(discordId);
  const events = collectOwnerEvents(t, discordId);
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: UserModel,
    PreviewModel,
    applyRaidSetForDiscordId: deps.applyRaidSetForDiscordId,
    openRaidStatusSession: async () => {},
  });

  await service.handleLocalSyncButton({
    customId: `local-sync:apply:${job.jobId}`,
    user: { id: discordId, username: "Aki" },
    async deferUpdate() {},
    async editReply() {},
  });

  assert.equal(PreviewModel.value.status, "applied");
  assert.deepEqual(events, [{ discordId, jobId: job.jobId }]);
});

test("an in-card Local Sync view apply refreshes the job owner's open cards once", async (t) => {
  const discordId = "owner-view-apply";
  const { job, PreviewModel, UserModel, deps } = makeOwnerApply(discordId);
  const events = collectOwnerEvents(t, discordId);

  await runLocalSyncViewAction({
    action: "apply",
    jobId: job.jobId,
    discordId,
    User: UserModel,
    PreviewModel,
    applyRaidSetForDiscordId: deps.applyRaidSetForDiscordId,
  });

  assert.equal(PreviewModel.value.status, "applied");
  assert.deepEqual(events, [{ discordId, jobId: job.jobId }]);
});

// A preview with one clear for Aki and one for Ceri, on a roster holding both.
const AKI_AND_CERI = {
  jobOverrides: {
    deltas: [makeJob().deltas[0], { ...makeJob().deltas[0], charName: "Ceri" }],
  },
  userOverrides: {
    accounts: [{
      accountName: "Roster",
      characters: [
        ...makeAkiRoster()[0].characters,
        { name: "Ceri", class: "Bard", itemLevel: 1750, isGoldEarner: true, assignedRaids: {} },
      ],
    }],
  },
};

for (const scenario of [
  { name: "an apply that wrote", applied: true },
  {
    name: "an apply whose write error came after some gates were written",
    applied: true,
    ...AKI_AND_CERI,
    deps: {
      applyRaidSetForDiscordId: async (args) => (
        args.characterName === "Ceri"
          ? null
          : { matched: true, updated: true, displayName: args.characterName }
      ),
    },
  },
  {
    name: "an apply that threw after its writes",
    applied: true,
    failFinish: true,
  },
  {
    name: "an apply that threw after its writes and could not release its job",
    applied: true,
    failFinish: true,
    failRelease: true,
  },
  {
    name: "an apply whose only write failed",
    applied: false,
    deps: { applyRaidSetForDiscordId: async () => null },
  },
  {
    name: "an apply that found the sync slot busy",
    applied: false,
    deps: {
      acquireAutoManageSyncSlot: async () => ({ acquired: false, release: () => {} }),
    },
  },
  {
    name: "an apply refused for a disabled sync mode",
    applied: false,
    userOverrides: { localSyncEnabled: false },
  },
]) {
  test(`an in-card Local Sync view reports ${scenario.name} as applied: ${scenario.applied}`, async () => {
    const { job, PreviewModel: storedModel, UserModel, deps } = makeOwnerApply("owner-view-result", scenario);
    // Storing the applied state fails, which sends the job back to pending;
    // with failRelease the release fails too and the job stays applying.
    const PreviewModel = scenario.failFinish
      ? {
        findOne: (filter) => storedModel.findOne(filter),
        findOneAndUpdate: async (filter, update) => {
          if (update?.$set?.status === "applied") throw new Error("mongo unavailable");
          if (scenario.failRelease && update?.$set?.failureReason === "apply_failed") {
            throw new Error("mongo unavailable");
          }
          return storedModel.findOneAndUpdate(filter, update);
        },
      }
      : storedModel;

    const result = await runLocalSyncViewAction({
      action: "apply",
      jobId: job.jobId,
      discordId: "owner-view-result",
      User: UserModel,
      PreviewModel,
      applyRaidSetForDiscordId: deps.applyRaidSetForDiscordId,
      acquireAutoManageSyncSlot: deps.acquireAutoManageSyncSlot,
    });

    assert.equal(result.ok, true);
    assert.equal(result.applied, scenario.applied);
  });
}

// Two jobs of one owner: the older was superseded when the newer was created.
// Every action ends on the newer card, as the DM console does.
for (const action of ["apply", "cancel", "refresh"]) {
  test(`an in-card Local Sync view ${action} on a superseded job ends on the newer pending job`, async () => {
    const discordId = "owner-view-superseded";
    const oldJob = makeJob({
      discordId,
      jobId: "aaaaaaaa-2222-4333-8444-555555555555",
      status: "superseded",
    });
    const newJob = makeJob({ discordId, jobId: "bbbbbbbb-2222-4333-8444-555555555555" });
    const PreviewModel = {
      findOne: (filter) => [newJob, oldJob].find((job) => matchesFilter(job, filter)) || null,
      findOneAndUpdate: async () => null,
    };

    const result = await runLocalSyncViewAction({
      action,
      jobId: oldJob.jobId,
      discordId,
      User: makeConsoleUserModel({ discordId, language: "en", localSyncEnabled: true }),
      PreviewModel,
      applyRaidSetForDiscordId: async () => assert.fail("a superseded job must not write"),
    });

    assert.equal(result.job.jobId, newJob.jobId);
    assert.equal(result.applied, false);
  });
}

test("a repeated apply of an applied job does not refresh the owner again", async (t) => {
  const discordId = "owner-repeat-apply";
  const { job, deps } = makeOwnerApply(discordId);
  const events = collectOwnerEvents(t, discordId);

  const first = await applyPreviewJob(job.jobId, discordId, deps);
  const second = await applyPreviewJob(job.jobId, discordId, deps);

  assert.equal(first.state, "applied");
  assert.equal(second.state, "applied");
  assert.equal(events.length, 1);
});

test("an apply refused before it takes the sync slot has no slot to release", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const discordId = "owner-refused-before-slot";
  const { job, deps } = makeOwnerApply(discordId, { userOverrides: { localSyncEnabled: false } });

  const outcome = await applyPreviewJob(job.jobId, discordId, deps);

  assert.equal(outcome.state, "failed");
  const releaseWarnings = warn.mock.calls.filter(({ arguments: [message] }) => String(message).includes("sync slot release failed"));
  assert.equal(releaseWarnings.length, 0);
});

for (const scenario of [
  {
    name: "a busy sync slot",
    state: "busy",
    deps: {
      acquireAutoManageSyncSlot: async () => ({ acquired: false, release: () => {} }),
    },
  },
  {
    name: "a write error",
    state: "pending",
    deps: { applyRaidSetForDiscordId: async () => null },
  },
  {
    name: "a disabled Local Sync mode",
    state: "failed",
    userOverrides: { localSyncEnabled: false },
  },
  {
    name: "an expired job",
    state: "expired",
    jobOverrides: { expiresAt: new Date(Date.now() - 1000) },
  },
]) {
  test(`${scenario.name} does not refresh the job owner's open cards`, async (t) => {
    const discordId = "owner-not-applied";
    const { job, deps } = makeOwnerApply(discordId, scenario);
    const events = collectOwnerEvents(t, discordId);

    const outcome = await applyPreviewJob(job.jobId, discordId, deps);

    assert.equal(outcome.state, scenario.state);
    assert.deepEqual(events, []);
  });
}

test("an apply that lost its lease before finishing does not refresh the job owner", async (t) => {
  const discordId = "owner-lost-lease";
  const { job, PreviewModel, deps } = makeOwnerApply(discordId);
  const events = collectOwnerEvents(t, discordId);
  const lostFinish = {
    findOne: (filter) => PreviewModel.findOne(filter),
    findOneAndUpdate: async (filter, update) => (
      update.$set.status === "applied" ? null : PreviewModel.findOneAndUpdate(filter, update)
    ),
  };

  const outcome = await applyPreviewJob(job.jobId, discordId, { ...deps, PreviewModel: lostFinish });

  assert.equal(outcome.state, "applying");
  assert.deepEqual(events, []);
});

test("a failing owner refresh event leaves an applied job applied", async (t) => {
  const discordId = "owner-event-throws";
  const { job, PreviewModel, deps } = makeOwnerApply(discordId, {
    deps: {
      publishLocalSyncApplied: () => {
        throw new Error("listener down");
      },
    },
  });
  const warnings = [];
  t.mock.method(console, "warn", (...args) => { warnings.push(args.join(" ")); });

  const outcome = await applyPreviewJob(job.jobId, discordId, deps);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, "applied");
  assert.equal(PreviewModel.value.status, "applied");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /owner refresh event failed.*listener down/);
});

test("party write failures retain source authorization and retry only unfinished targets", async () => {
  const job = makeJob();
  job.partyDeltas = [{
    ...job.deltas[0],
    charName: "Bao",
    sourceCharName: "Aki",
  }];
  const PreviewModel = makePreviewModel(job);
  const sourceUser = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [{
      accountName: "Source",
      characters: [{ name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const targetUser = {
    discordId: "u2",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: "Target",
      characters: [{ name: "Bao", class: "Bard", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const UserModel = {
    findOne() { return makeConsoleUserQuery(sourceUser); },
    find() {
      return {
        select() { return this; },
        collation() { return this; },
        async lean() { return [targetUser]; },
      };
    },
    async findOneAndUpdate() { return sourceUser; },
    async updateOne() { return { matchedCount: 1 }; },
  };
  let sourceAttempts = 0;
  let targetAttempts = 0;
  const deps = {
    PreviewModel,
    UserModel,
    applyRaidSetForDiscordId: async (args) => {
      if (args.discordId === "u1") {
        sourceAttempts += 1;
        return sourceAttempts === 1
          ? { matched: true, updated: true, displayName: "Aki" }
          : { matched: true, updated: false, displayName: "Aki", alreadyComplete: true };
      }
      targetAttempts += 1;
      return targetAttempts === 1
        ? null
        : { matched: true, updated: true, displayName: "Bao" };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.ok, false);
  assert.equal(first.state, "pending");
  assert.equal(first.retryable, true);
  assert.equal(first.job.failureReason, "party_write_error");
  assert.equal(PreviewModel.value.failureReason, "party_write_error");
  assert.equal(PreviewModel.value.partyAuthorized, true);
  assert.equal(PreviewModel.value.partyDeltas.length, 1);

  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.ok, true);
  assert.equal(second.result.partyPropagation.applied, 1);
  assert.equal(sourceAttempts, 2);
  assert.equal(targetAttempts, 2);
});

test("a source write error before party propagation still propagates the gates written earlier", async () => {
  const job = makeJob();
  job.deltas.push({ ...job.deltas[0], charName: "Ceri" });
  job.partyDeltas = [{
    ...job.deltas[0],
    charName: "Bao",
    sourceCharName: "Aki",
  }];
  const PreviewModel = makePreviewModel(job);
  const sourceUser = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [{
      accountName: "Source",
      characters: [
        { name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} },
        { name: "Ceri", class: "Bard", itemLevel: 1750, assignedRaids: {} },
      ],
    }],
  };
  const targetUser = {
    discordId: "u2",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: "Target",
      characters: [{ name: "Bao", class: "Bard", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const UserModel = {
    findOne() { return makeConsoleUserQuery(sourceUser); },
    find() {
      return {
        select() { return this; },
        collation() { return this; },
        async lean() { return [targetUser]; },
      };
    },
    async findOneAndUpdate() { return sourceUser; },
    async updateOne() { return { matchedCount: 1 }; },
  };
  let akiWrites = 0;
  let ceriWrites = 0;
  const targetWrites = [];
  const deps = {
    PreviewModel,
    UserModel,
    applyRaidSetForDiscordId: async (args) => {
      if (args.discordId === "u2") {
        targetWrites.push(args.characterName);
        return { matched: true, updated: true, displayName: "Bao" };
      }
      if (args.characterName === "Aki") {
        akiWrites += 1;
        return akiWrites === 1
          ? { matched: true, updated: true, displayName: "Aki" }
          : { matched: true, updated: false, displayName: "Aki", alreadyComplete: true };
      }
      ceriWrites += 1;
      return ceriWrites === 1
        ? null
        : { matched: true, updated: true, displayName: "Ceri" };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.state, "pending");
  assert.equal(first.job.failureReason, "write_error");
  // The source write error sends the job back before party propagation runs.
  assert.deepEqual(targetWrites, []);

  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.ok, true);
  assert.deepEqual(targetWrites, ["Bao"]);
});

test("an apply that throws after its writes still propagates those gates on the retry", async () => {
  const job = makeJob();
  job.partyDeltas = [{
    ...job.deltas[0],
    charName: "Bao",
    sourceCharName: "Aki",
  }];
  const PreviewModel = makePreviewModel(job);
  // The first attempt writes Aki's gates, then the party authorization write
  // fails, so the attempt ends in the catch-all instead of a write error.
  const persist = PreviewModel.findOneAndUpdate.bind(PreviewModel);
  let authorizationFailures = 1;
  PreviewModel.findOneAndUpdate = async (filter, update) => {
    if (update?.$set?.partyAuthorized && authorizationFailures > 0) {
      authorizationFailures -= 1;
      throw new Error("mongo unavailable");
    }
    return persist(filter, update);
  };
  const sourceUser = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [{
      accountName: "Source",
      characters: [{ name: "Aki", class: "Artist", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const targetUser = {
    discordId: "u2",
    autoManageEnabled: true,
    localSyncEnabled: false,
    accounts: [{
      accountName: "Target",
      characters: [{ name: "Bao", class: "Bard", itemLevel: 1750, assignedRaids: {} }],
    }],
  };
  const UserModel = {
    findOne() { return makeConsoleUserQuery(sourceUser); },
    find() {
      return {
        select() { return this; },
        collation() { return this; },
        async lean() { return [targetUser]; },
      };
    },
    async findOneAndUpdate() { return sourceUser; },
    async updateOne() { return { matchedCount: 1 }; },
  };
  let akiWrites = 0;
  const targetWrites = [];
  const deps = {
    PreviewModel,
    UserModel,
    applyRaidSetForDiscordId: async (args) => {
      if (args.discordId === "u2") {
        targetWrites.push(args.characterName);
        return { matched: true, updated: true, displayName: "Bao" };
      }
      akiWrites += 1;
      return akiWrites === 1
        ? { matched: true, updated: true, displayName: "Aki" }
        : { matched: true, updated: false, displayName: "Aki", alreadyComplete: true };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.state, "pending");
  assert.equal(first.job.failureReason, "apply_failed");
  assert.deepEqual(targetWrites, []);

  // The retry finds Aki's gates already complete. They were written by this
  // preview, so the party still has to receive them.
  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.ok, true);
  assert.deepEqual(targetWrites, ["Bao"]);
});

test("an apply whose final write throws stays retryable and keeps what it wrote", async () => {
  const job = makeJob();
  const PreviewModel = makePreviewModel(job);
  const persist = PreviewModel.findOneAndUpdate.bind(PreviewModel);
  let finishFailures = 1;
  PreviewModel.findOneAndUpdate = async (filter, update) => {
    if (update?.$set?.status === "applied" && finishFailures > 0) {
      finishFailures -= 1;
      throw new Error("mongo unavailable");
    }
    return persist(filter, update);
  };
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: makeAkiRoster(),
  };
  let akiWrites = 0;
  const deps = {
    PreviewModel,
    UserModel: makeConsoleUserModel(userDoc),
    applyRaidSetForDiscordId: async () => {
      akiWrites += 1;
      return akiWrites === 1
        ? { matched: true, updated: true, displayName: "Aki" }
        : { matched: true, updated: false, displayName: "Aki", alreadyComplete: true };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.state, "pending");
  assert.equal(first.job.failureReason, "apply_failed");
  assert.equal(PreviewModel.value.result.applied.length, 1);

  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.state, "applied");
  assert.equal(PreviewModel.value.result.applied.length, 1);
  assert.equal(PreviewModel.value.result.skipped.length, 0);
});

test("an apply that throws and cannot release its job still reports the gates it wrote", async () => {
  const job = makeJob();
  const PreviewModel = makePreviewModel(job);
  const persist = PreviewModel.findOneAndUpdate.bind(PreviewModel);
  PreviewModel.findOneAndUpdate = async (filter, update) => {
    if (update?.$set?.status === "applied" || update?.$set?.failureReason === "apply_failed") {
      throw new Error("mongo unavailable");
    }
    return persist(filter, update);
  };
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: makeAkiRoster(),
  };
  const deps = {
    PreviewModel,
    UserModel: makeConsoleUserModel(userDoc),
    applyRaidSetForDiscordId: async () => ({ matched: true, updated: true, displayName: "Aki" }),
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);

  assert.equal(first.ok, false);
  assert.equal(first.state, "applying");
  assert.equal(first.retryable, false);
  assert.equal(first.result.applied.length, 1);
});

test("a stale applying lease can be reclaimed after a bot restart", async () => {
  const nowMs = Date.now();
  const job = makeJob({
    status: "applying",
    applyingAt: new Date(nowMs - PREVIEW_APPLY_LEASE_MS - 1),
  });
  const PreviewModel = makePreviewModel(job);
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Roster",
      characters: [{
        name: "Aki",
        class: "Artist",
        itemLevel: 1750,
        isGoldEarner: true,
        assignedRaids: {},
      }],
    }],
  };
  const writes = [];

  const outcome = await applyPreviewJob(job.jobId, "u1", {
    PreviewModel,
    UserModel: makeConsoleUserModel(userDoc),
    applyRaidSetForDiscordId: async (args) => {
      writes.push(args);
      return { matched: true, updated: true, displayName: "Aki" };
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, "applied");
  assert.equal(writes.length, 1);
  assert.equal(PreviewModel.value.status, "applied");
  assert.equal(PreviewModel.value.applyingAt, null);
});

test("an active applying lease cannot be stolen or cancelled", async () => {
  const nowMs = Date.now();
  const job = makeJob({
    status: "applying",
    applyingAt: new Date(nowMs),
  });
  const PreviewModel = makePreviewModel(job);
  let writes = 0;

  const outcome = await applyPreviewJob(job.jobId, "u1", {
    PreviewModel,
    UserModel: makeConsoleUserModel({ discordId: "u1", localSyncEnabled: true }),
    applyRaidSetForDiscordId: async () => {
      writes += 1;
      return { matched: true, updated: true };
    },
  });
  const cancelled = await cancelPreviewJob(job.jobId, "u1", {
    PreviewModel,
    nowMs,
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.state, "applying");
  assert.equal(writes, 0);
  assert.equal(cancelled, null);
  assert.equal(PreviewModel.value.status, "applying");
});

test("a transient write error stays pending, and the applied card after the retry keeps the preview totals", async () => {
  const job = makeJob({ projection: { changes: { chars: 1, raids: 1, gates: 1 } } });
  const PreviewModel = makePreviewModel(job);
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Roster",
      characters: [{
        name: "Aki",
        class: "Artist",
        itemLevel: 1750,
        isGoldEarner: true,
        assignedRaids: {},
      }],
    }],
  };
  let attempts = 0;
  const deps = {
    PreviewModel,
    UserModel: makeConsoleUserModel(userDoc),
    applyRaidSetForDiscordId: async () => {
      attempts += 1;
      if (attempts === 1) return null;
      return { matched: true, updated: true, displayName: "Aki" };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.ok, false);
  assert.equal(first.state, "pending");
  assert.equal(first.retryable, true);
  assert.equal(first.result.rejected[0].reason, "write_error");
  assert.equal(PreviewModel.value.status, "pending");
  assert.equal(PreviewModel.value.failureReason, "write_error");
  assert.equal(PreviewModel.value.applyingAt, null);

  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.ok, true);
  assert.equal(second.state, "applied");
  assert.equal(attempts, 2);
  assert.equal(PreviewModel.value.status, "applied");

  // The applied card reads the projection stored with the preview, so a
  // failed first attempt must not have taken it away.
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    formatGold,
    User: deps.UserModel,
  });
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  let payload;
  try {
    payload = await service.buildConsole(
      { id: "u1", username: "Aki" },
      { job: PreviewModel.value, lang: "en", userDoc }
    );
  } finally {
    if (previousBaseUrl == null) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  }
  assert.match(payload.embeds[0].toJSON().description, /\*\*Changes:\*\* \*\*1\*\* chars/);
});

test("a retry counts the gates an earlier attempt wrote as updated, not already present", async () => {
  const job = makeJob();
  job.deltas.push({ ...job.deltas[0], charName: "Ceri" });
  const PreviewModel = makePreviewModel(job);
  const userDoc = {
    discordId: "u1",
    localSyncEnabled: true,
    autoManageEnabled: false,
    lastLocalSyncToken: null,
    accounts: [{
      accountName: "Roster",
      characters: [
        { name: "Aki", class: "Artist", itemLevel: 1750, isGoldEarner: true, assignedRaids: {} },
        { name: "Ceri", class: "Bard", itemLevel: 1750, isGoldEarner: true, assignedRaids: {} },
      ],
    }],
  };
  let akiWrites = 0;
  let ceriWrites = 0;
  const deps = {
    PreviewModel,
    UserModel: makeConsoleUserModel(userDoc),
    applyRaidSetForDiscordId: async (args) => {
      if (args.characterName === "Aki") {
        akiWrites += 1;
        return akiWrites === 1
          ? { matched: true, updated: true, displayName: "Aki" }
          : { matched: true, updated: false, displayName: "Aki", alreadyComplete: true };
      }
      ceriWrites += 1;
      return ceriWrites === 1
        ? null
        : { matched: true, updated: true, displayName: "Ceri" };
    },
  };

  const first = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(first.state, "pending");
  assert.equal(first.job.failureReason, "write_error");

  const second = await applyPreviewJob(job.jobId, "u1", deps);
  assert.equal(second.state, "applied");
  // The merged result is what the card and party propagation both read.
  assert.equal(PreviewModel.value.result.applied.length, 2);
  assert.equal(PreviewModel.value.result.skipped.length, 0);
});

test("Refresh on an old console loads the newest actionable preview", async () => {
  const discordId = "raid-sync-refresh-latest-user";
  const oldJob = makeJob({
    discordId,
    jobId: "aaaaaaaa-2222-4333-8444-555555555555",
    status: "superseded",
  });
  const latestJob = makeJob({
    discordId,
    jobId: "bbbbbbbb-2222-4333-8444-555555555555",
  });
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: makeAkiRoster(),
  };
  const PreviewModel = {
    findOne(filter) {
      if (filter.jobId === oldJob.jobId) return oldJob;
      if (filter.discordId === discordId && !filter.jobId) return latestJob;
      return null;
    },
  };
  const interaction = {
    customId: `local-sync:refresh:${oldJob.jobId}`,
    user: { id: discordId, username: "Aki" },
    deferredUpdates: 0,
    edits: [],
    async deferUpdate() { this.deferredUpdates += 1; },
    async editReply(payload) { this.edits.push(payload); },
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    formatGold,
    User: makeConsoleUserModel(userDoc),
    PreviewModel,
    openRaidStatusSession: async () => {
      throw new Error("latest pending preview must stay in the console");
    },
  });
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  try {
    await service.handleLocalSyncButton(interaction);
  } finally {
    if (previousBaseUrl == null) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  }

  assert.equal(interaction.deferredUpdates, 1);
  assert.equal(interaction.edits.length, 1);
  assert.ok(componentIds(interaction.edits[0]).includes(
    `local-sync:apply:${latestJob.jobId}`
  ));
});

test("a cleaned-up preview button falls through to a fresh raid-status session", async () => {
  const discordId = "raid-sync-cleaned-job-user";
  const userDoc = {
    discordId,
    language: "en",
    localSyncEnabled: true,
    autoManageEnabled: false,
    accounts: [],
  };
  const handoffs = [];
  const interaction = {
    customId: "local-sync:refresh:deleted-job-id",
    user: { id: discordId, username: "Aki" },
    deferredUpdates: 0,
    async deferUpdate() { this.deferredUpdates += 1; },
  };
  const service = createLocalSyncDiscordConsole({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags: { Ephemeral: 64 },
    UI,
    User: makeConsoleUserModel(userDoc),
    PreviewModel: { findOne: () => null },
    openRaidStatusSession: async (sourceInteraction, options) => {
      handoffs.push({ sourceInteraction, options });
    },
  });

  await service.handleLocalSyncButton(interaction);

  assert.equal(interaction.deferredUpdates, 1);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].sourceInteraction, interaction);
  assert.equal(handoffs[0].options.alreadyDeferred, true);
  assert.equal(handoffs[0].options.content, undefined);
});

test("the header leads with the step tracker and keeps the expiry as a labelled value", () => {
  const render = (job) => buildLocalSyncConsolePayload({
    job,
    summary: { changes: { chars: 1, raids: 1, gates: 2 } },
    readerUrl: "https://example.test/sync?token=x",
    activeScope: "full",
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
    formatGold: (value) => `${value} G`,
  }).embeds[0].toJSON().description;

  const pending = render(makeJob()).split("\n");
  assert.equal(pending[0], "✅ Đọc log › ⏳ **Xem trước** › ⚪ Đồng bộ");
  assert.match(pending[1], /^🌐 \*\*Phạm vi:\*\* /);
  // Discord renders <t:…:R> in the viewer's own language, so it must not
  // sit inside a sentence · after a label the English fragment reads as data.
  assert.match(pending[2], /^🕐 \*\*Hết hạn:\*\* <t:\d+:R>$/);
  // The "what to do next" sentence stays icon-free, like the /raid-status
  // views it borrows from.
  assert.doesNotMatch(pending[3], /^[🌐⏳🕐✅]/);

  // The current step tracks the state.
  assert.match(render(makeJob({ status: "applied" })).split("\n")[0], /✅ \*\*Đã đồng bộ\*\*$/);
  assert.match(
    render(makeJob({ status: "failed", failureReason: "local_sync_disabled" })).split("\n")[0],
    /⚠️ \*\*Không ghi được\*\*$/
  );
  assert.match(render(makeJob({ status: "cancelled" })).split("\n")[0], /✖️ \*\*Đã huỷ\*\*/);

  // Only a preview that can still be synced carries an expiry line.
  assert.doesNotMatch(render(makeJob({ status: "applied" })), /Hết hạn/);
});

// ─── card body reuses the /raid-status raid view ───────────────

function makeSummaryFixture() {
  const {
    projectSummary,
    bucketizeCurrentWeekDeltas,
  } = require("../bot/services/local-sync/core/preview-projection");
  const { getCurrentResetStartMs } = require("../bot/services/raid/schedulers/weekly-reset");
  const week = getCurrentResetStartMs();
  const assigned = {
    armoche: { modeKey: "hard" }, kazeros: { modeKey: "hard" },
    serca: { modeKey: "hard" }, horizon: { modeKey: "level3" },
  };
  const char = (name, cls, ilvl) => ({
    name, class: cls, itemLevel: ilvl, isGoldEarner: true, assignedRaids: { ...assigned },
  });
  const clear = (name, boss, at) => ({
    cleared: true, charName: name, boss, difficulty: "Hard", lastClearMs: week + at,
  });
  return projectSummary(
    [
      { accountName: "Qiylyn", characters: [char("Qiylyn", "Berserker", 1755), char("Cweky", "Bard", 1745)] },
      { accountName: "Alt", characters: [char("Nailaduk", "Reaper", 1750)] },
    ],
    bucketizeCurrentWeekDeltas([
      clear("Qiylyn", "Abyss Lord Kazeros", 1000),
      clear("Qiylyn", "Archdemon Kazeros", 2000),
      clear("Nailaduk", "Witch of Agony, Serca", 3000),
    ], week),
    { scope: "full", currentWeekStartMs: week }
  );
}

function renderBody(summary, rosterFilter = null, job = makeJob()) {
  return buildLocalSyncConsolePayload({
    job,
    summary,
    readerUrl: "https://example.test/sync?token=x",
    activeScope: "full",
    lang: "vi",
    rosterFilter,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    truncateText: (value) => String(value),
    UI,
    formatGold: (value) => `${value} G`,
  });
}

test("the card lists only what this sync changes, every roster at once", () => {
  const summary = makeSummaryFixture();
  // projectSummary must hand back accounts whose assignedRaids already
  // reflect the preview · that is what lets the card reuse the raid rows.
  assert.ok(Array.isArray(summary.accountsAfterSync));
  assert.deepEqual(summary.accountsAfterSync.map((a) => a.accountName), ["Qiylyn", "Alt"]);

  const embed = renderBody(summary).embeds[0].toJSON();
  // Both rosters on one card, each behind a header carrying its changed count.
  assert.ok(embed.fields.some((f) => f.name === "📁 Qiylyn (1)"));
  assert.ok(embed.fields.some((f) => f.name === "📁 Alt (1)"));

  const qiylyn = embed.fields.find((f) => f.name.startsWith("Qiylyn ·"));
  assert.equal(qiylyn.inline, true);
  // Only the raids this sync flips, in the same "icon label · done/total"
  // rows formatRaidStatusLine emits everywhere else.
  assert.equal(qiylyn.value, "🟢 Kazeros Hard · 2/2");
  assert.ok(embed.fields.some((f) => f.name.startsWith("Nailaduk ·")));

  // Cweky changes nothing in this preview, so it is not on the card at all.
  assert.equal(embed.fields.some((f) => f.name.startsWith("Cweky")), false);

  // Two characters per line · the gold view's zero-width spacer packing.
  const spacers = embed.fields.filter((f) => f.inline && f.name === "​");
  assert.ok(spacers.length > 0);

  // Totals moved into the description so no row renders three-across.
  assert.match(embed.description, /📊 \*\*Thay đổi:\*\*/);
  assert.match(embed.description, /💰 \*\*Gold dự kiến:\*\*/);
});

test("the roster dropdown narrows the card to one roster", () => {
  const summary = makeSummaryFixture();
  const rows = renderBody(summary).components.map((row) => row.toJSON());
  // Two rows only: the buttons, then the dropdown under them.
  assert.equal(rows.length, 2);
  const select = rows[1].components[0];
  assert.equal(select.custom_id, `local-sync:roster:${makeJob().jobId}`);
  // Local Sync keeps an aggregate entry first, then one per roster with its
  // remaining regular-raid and Solo counts.
  assert.deepEqual(select.options.map((o) => o.value), ["__all_rosters__", "0", "1"]);
  assert.equal(select.options[0].label, "Rosters");
  assert.match(select.options[1].label, /^Qiylyn \(Còn \d+ raid · \d+ solo\)$/);
  assert.equal(select.options[0].default, true);

  // Narrowed to the second roster: only its characters. The roster header
  // stays, because Sync still writes every roster and the card must say so.
  const narrowed = renderBody(summary, 1).embeds[0].toJSON();
  assert.ok(narrowed.fields.some((f) => f.name.startsWith("Nailaduk ·")));
  assert.equal(narrowed.fields.some((f) => f.name.startsWith("Qiylyn ·")), false);
  const filteredHeader = narrowed.fields.find((f) => f.name === "📁 Alt (1)");
  assert.equal(filteredHeader.value, "Đang lọc, **Đồng bộ** vẫn ghi đủ **2** roster");
  // Unfiltered, the count in the name is all the header says.
  const unfilteredHeader = renderBody(summary).embeds[0].toJSON().fields
    .find((f) => f.name === "📁 Alt (1)");
  assert.equal(unfilteredHeader.value, "​");

  // One changed roster needs no picker · the card already shows it all.
  const single = { ...summary, accountsAfterSync: summary.accountsAfterSync.slice(0, 1) };
  const ids = componentIds(renderBody(single));
  assert.equal(ids.some((id) => String(id).includes(":roster:")), false);
});

test("a roster filter matching no changed roster falls back to every roster", () => {
  const summary = makeSummaryFixture();

  // Only the first roster changes now, so no dropdown is offered to clear a
  // filter still pointing at the second one.
  const single = { ...summary, accountsAfterSync: summary.accountsAfterSync.slice(0, 1) };
  const stale = renderBody(single, 1);
  const staleEmbed = stale.embeds[0].toJSON();
  assert.ok(staleEmbed.fields.some((f) => f.name.startsWith("Qiylyn ·")));
  assert.equal(staleEmbed.fields.some((f) => /Không có gì mới/.test(f.name)), false);
  assert.equal(componentIds(stale).some((id) => String(id).includes(":roster:")), false);

  // With several changed rosters, the dropdown shows the aggregate entry
  // instead of pointing at a roster the card is not showing.
  const outOfRange = renderBody(summary, 5);
  const outOfRangeEmbed = outOfRange.embeds[0].toJSON();
  assert.ok(outOfRangeEmbed.fields.some((f) => f.name.startsWith("Qiylyn ·")));
  assert.ok(outOfRangeEmbed.fields.some((f) => f.name.startsWith("Nailaduk ·")));
  const select = outOfRange.components.map((row) => row.toJSON())[1].components[0];
  assert.equal(select.options[0].default, true);
});

test("the preview actions and the reader link share one row", () => {
  const rows = renderBody(makeSummaryFixture()).components.map((row) => row.toJSON().components);
  assert.deepEqual(rows[0].map((c) => c.label), ["Đồng bộ", "Huỷ", "Làm mới", "Mở Local Reader"]);
  assert.equal(rows[0][3].url, "https://example.test/sync?token=x");
  // No paging left · the card shows every changed roster at once.
  assert.equal(rows.flat().some((c) => String(c.custom_id).includes("roster-")), false);
});

test("a preview that changes nothing says so instead of rendering blank", () => {
  const summary = { ...makeSummaryFixture(), charsAfterSync: [] };
  const embed = renderBody(summary).embeds[0].toJSON();

  assert.equal(embed.fields.length, 1);
  assert.match(embed.fields[0].name, /Không có gì mới/);
});

test("a summary without accountsAfterSync falls back to the delta list", () => {
  const summary = makeSummaryFixture();
  const legacy = { ...summary };
  delete legacy.accountsAfterSync;
  const embed = renderBody(legacy).embeds[0].toJSON();

  assert.equal(embed.fields.some((f) => f.value.startsWith("Roster")), false);
  const charField = embed.fields.find((f) => f.value.includes("＋"));
  assert.ok(charField, "delta-only rows still render for old stored projections");
  // Project rule: no em-dash anywhere a user can read it.
  assert.equal(embed.fields.some((f) => f.value.includes("—")), false);
});

// ─── the card follows the state table ──────────────────────────

const NO_CHANGES = { chars: 0, raids: 0, gates: 0 };

test("a preview that adds no gates drops Sync, Cancel, totals and the roster picker", () => {
  const summary = { ...makeSummaryFixture(), changes: NO_CHANGES, charsAfterSync: [] };
  const payload = renderBody(summary);
  const embed = payload.embeds[0].toJSON();

  assert.deepEqual(componentIds(payload), [
    `local-sync:refresh:${makeJob().jobId}`,
    "https://example.test/sync?token=x",
  ]);
  assert.equal(embed.description.split("\n")[0], "✅ Đọc log › ℹ️ **Không có gì mới** › ⚪ Đồng bộ");
  assert.doesNotMatch(embed.description, /\*\*Thay đổi:\*\*|🕐/);
  assert.equal((embed.fields || []).length, 0);
  assert.equal(embed.color, UI.colors.neutral);
});

test("closed previews keep one sentence and a way forward, nothing else", () => {
  const closedJobs = [
    [makeJob({ status: "cancelled" }), UI.colors.muted],
    [makeJob({ status: "superseded" }), UI.colors.muted],
    [makeJob({ expiresAt: new Date(Date.now() - 1) }), UI.colors.muted],
    [makeJob({ status: "failed", failureReason: "local_sync_disabled" }), UI.colors.danger],
  ];
  for (const [job, color] of closedJobs) {
    const payload = renderBody(makeSummaryFixture(), null, job);
    const embed = payload.embeds[0].toJSON();
    const label = job.status;
    assert.equal(embed.color, color, label);
    // The expired card's tracker says "Hết hạn", so the expiry line is matched by its icon.
    assert.doesNotMatch(embed.description, /\*\*Thay đổi:\*\*|\*\*Tiến độ tuần:\*\*|🕐/, label);
    assert.equal((embed.fields || []).length, 0, label);
    assert.deepEqual(componentIds(payload), [
      `local-sync:refresh:${job.jobId}`,
      "https://example.test/sync?token=x",
    ], label);
  }
});

test("a party retry with nothing left in the owner's roster still offers Sync and lists nothing", () => {
  const summary = { ...makeSummaryFixture(), changes: NO_CHANGES, charsAfterSync: [] };
  const job = makeJob({ failureReason: "party_write_error" });
  const payload = renderBody(summary, null, job);
  const embed = payload.embeds[0].toJSON();

  assert.ok(componentIds(payload).includes(`local-sync:apply:${job.jobId}`));
  assert.equal(embed.color, UI.colors.progress);
  assert.match(embed.description, /⚠️ \*\*Đồng bộ dở\*\*/);
  assert.match(embed.description, /roster trong party/);
  assert.equal((embed.fields || []).length, 0);
});

test("the empty card names the reader control the viewer has", () => {
  const describeEmpty = (readerUrl, activeScope) => buildLocalSyncConsolePayload({
    job: null,
    summary: null,
    readerUrl,
    activeScope,
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
  }).embeds[0].toJSON().description;

  const full = describeEmpty("https://example.test/sync?token=x", "full");
  assert.equal(full.split("\n")[0], "⏳ **Đọc log** › ⚪ Xem trước › ⚪ Đồng bộ");
  assert.match(full, /Bấm \*\*Mở Local Reader\*\*, thả/);

  const solo = describeEmpty(null, "solo");
  assert.match(solo, /Bấm \*\*Solo Local Reader\*\*/);
  assert.doesNotMatch(solo, /\*\*Mở Local Reader\*\*/);
});

test("a viewer with no sync mode sees the grey disabled card with no controls", () => {
  const payload = buildLocalSyncConsolePayload({
    job: makeJob(),
    summary: makeSummaryFixture(),
    readerUrl: null,
    activeScope: null,
    lang: "vi",
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
  });
  const embed = payload.embeds[0].toJSON();
  assert.equal(embed.color, UI.colors.muted);
  assert.match(embed.description, /^Local Sync chưa được bật/);
  assert.deepEqual(payload.components, []);
});

test("the DM card and the raid-status card differ only in their customId namespace", () => {
  const job = makeJob();
  const build = (buttonPrefix) => buildLocalSyncConsolePayload({
    job,
    summary: makeSummaryFixture(),
    readerUrl: "https://example.test/sync?token=x",
    activeScope: "full",
    lang: "vi",
    buttonPrefix,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    truncateText: (value) => String(value),
    UI,
    formatGold: (value) => `${value} G`,
  });
  const dm = build("local-sync:");
  const status = build("status-local:");
  const visible = (payload) => {
    const { title, description, fields, color } = payload.embeds[0].toJSON();
    return { title, description, fields, color };
  };

  assert.deepEqual(visible(dm), visible(status));
  assert.deepEqual(
    componentIds(dm).map((id) => String(id).replace(/^local-sync:/, "status-local:")),
    componentIds(status)
  );
});

// One Kazeros G1 clear per character, `charactersPerRoster[i]` characters in roster i.
function makeWideSummary(charactersPerRoster) {
  const {
    projectSummary,
    bucketizeCurrentWeekDeltas,
  } = require("../bot/services/local-sync/core/preview-projection");
  const { getCurrentResetStartMs } = require("../bot/services/raid/schedulers/weekly-reset");
  const week = getCurrentResetStartMs();
  const accounts = charactersPerRoster.map((count, rosterIndex) => ({
    accountName: `Roster${rosterIndex}`,
    characters: Array.from({ length: count }, (_, index) => ({
      name: `R${rosterIndex}C${index}`,
      class: "Bard",
      itemLevel: 1750,
      isGoldEarner: true,
      assignedRaids: { kazeros: { modeKey: "hard" } },
    })),
  }));
  const deltas = accounts.flatMap((account) => account.characters).map((character, index) => ({
    cleared: true,
    charName: character.name,
    boss: "Abyss Lord Kazeros",
    difficulty: "Hard",
    lastClearMs: week + (index + 1) * 1000,
  }));
  return projectSummary(accounts, bucketizeCurrentWeekDeltas(deltas, week), {
    scope: "full",
    currentWeekStartMs: week,
  });
}

test("the card shows every changed character that fits Discord's 25 fields, with no overflow field", () => {
  const fieldsOf = (summary) => renderBody(summary).embeds[0].toJSON().fields;
  const characterCount = (fields) => fields.filter((f) => f.inline && f.name !== "​").length;

  // Ten characters in two rosters fit whole.
  const both = fieldsOf(makeWideSummary([5, 5]));
  assert.equal(characterCount(both), 10);
  assert.equal(both.some((f) => f.name === "Nhân vật khác"), false);

  // Past the cap, the first roster takes 19 fields and the second fits its
  // header and one line; the header still counts all twelve.
  const wide = fieldsOf(makeWideSummary([12, 12]));
  assert.ok(wide.length <= 25);
  assert.ok(wide.some((f) => f.name === "📁 Roster1 (12)"));
  assert.equal(characterCount(wide), 14);
});

test("a filter left on the only changed roster is not announced as a filter", () => {
  const single = makeWideSummary([2]);
  const embed = renderBody(single, 0).embeds[0].toJSON();
  assert.equal(embed.fields.some((f) => /đang lọc/.test(f.value)), false);
});

// ─── the applied card is rebuilt from the roster it was written into ──

function makeAppliedFixture() {
  const {
    projectSummary,
    bucketizeCurrentWeekDeltas,
  } = require("../bot/services/local-sync/core/preview-projection");
  const { getCurrentResetStartMs } = require("../bot/services/raid/schedulers/weekly-reset");
  const week = getCurrentResetStartMs();
  const deltas = [{
    cleared: true,
    charName: "Qiylyn",
    boss: "Abyss Lord Kazeros",
    difficulty: "Hard",
    lastClearMs: week + 1000,
  }];
  const accountsBeforeSync = [{
    accountName: "Qiylyn",
    characters: [{
      name: "Qiylyn",
      class: "Berserker",
      itemLevel: 1755,
      isGoldEarner: true,
      assignedRaids: { kazeros: { modeKey: "hard" } },
    }],
  }];
  const preview = projectSummary(
    accountsBeforeSync,
    bucketizeCurrentWeekDeltas(deltas, week),
    { scope: "full", currentWeekStartMs: week }
  );
  const job = makeJob({
    status: "applied",
    deltas,
    projection: {
      changes: preview.changes,
      changeDetails: preview.changeDetails,
      completion: preview.completion,
      goldDelta: preview.goldDelta,
    },
    result: { applied: [{ charName: "Qiylyn" }], skipped: [], rejected: [] },
  });
  return { job, accountsBeforeSync, accountsAfterSync: preview.accountsAfterSync };
}

test("an applied job's summary is rebuilt from a roster that holds the written gates", () => {
  const { job, accountsAfterSync } = makeAppliedFixture();
  const summary = previewSummaryForJob({ accounts: accountsAfterSync }, job);

  assert.equal(summary.accountsAfterSync, accountsAfterSync);
  assert.deepEqual(summary.charsAfterSync, [{
    charName: "Qiylyn",
    raids: [{ raidKey: "kazeros", modeKey: "hard", incoming: true }],
  }]);
  assert.deepEqual(summary.changes, job.projection.changes);
});

test("a roster that does not hold the written gates falls back to the stored projection", () => {
  const { job, accountsBeforeSync } = makeAppliedFixture();
  // A raid-status session opened before the sync still holds this roster.
  assert.equal(previewSummaryForJob({ accounts: accountsBeforeSync }, job), null);
  // So does a character that left the roster.
  assert.equal(previewSummaryForJob({ accounts: [] }, job), null);
  // A projection from before changeDetails existed has nothing to check.
  const legacy = { ...job, projection: { changes: job.projection.changes } };
  assert.equal(previewSummaryForJob({ accounts: accountsBeforeSync }, legacy), null);
});

// ─── party members the sync also wrote to ──────────────────────

function makePropagatedEntry(charName, targetDiscordId, overrides = {}) {
  return {
    charName,
    raidKey: "kazeros",
    modeKey: "hard",
    gates: ["G1"],
    modeResetCount: 0,
    targetDiscordId,
    propagated: true,
    className: "Bard",
    itemLevel: 1750,
    ownerName: `${targetDiscordId}-nick`,
    ...overrides,
  };
}

test("party members get a second embed, grouped by owner name, in the card's two-column rows", () => {
  const { job } = makeAppliedFixture();
  job.result.applied.push(
    makePropagatedEntry("Bao", "u2", { ownerName: "Tinh Hoa" }),
    // A retry carries the earlier attempt's entry forward.
    makePropagatedEntry("Bao", "u2", { ownerName: "Tinh Hoa" }),
    makePropagatedEntry("Bao", "u2", { ownerName: "Tinh Hoa", raidKey: "armoche" }),
    makePropagatedEntry("Ciel", "u3", { ownerName: "rog", gates: ["G1", "G2"] })
  );
  const payload = renderBody(null, null, job);
  assert.equal(payload.embeds.length, 2);
  const card = payload.embeds[0].toJSON();
  const party = payload.embeds[1].toJSON();

  assert.equal(party.title, "👥 Người cùng party cũng được cập nhật (2)");
  assert.deepEqual(party.fields.map((f) => f.name), [
    "👤 Tinh Hoa (1)", "Bao · 1750", "​", "​",
    "👤 rog (1)", "Ciel · 1750", "​", "​",
  ]);
  const bao = party.fields.find((f) => f.name === "Bao · 1750");
  assert.match(bao.value, /^\S+ Kazeros Hard · 1\/2\n\S+ Act 4 Hard · 1\/2$/u);
  assert.equal(party.fields.find((f) => f.name === "Ciel · 1750").value, "🟢 Kazeros Hard · 2/2");
  // Names replace the mentions, and one timestamp sits under both embeds.
  assert.doesNotMatch(JSON.stringify(party), /<@/);
  assert.equal(card.timestamp, undefined);
  assert.ok(party.timestamp);
});

test("an owner with no cached Discord name keeps a mention under a placeholder header", () => {
  const { job } = makeAppliedFixture();
  job.result.applied.push(makePropagatedEntry("Bao", "u9", { ownerName: "" }));
  const header = renderBody(null, null, job).embeds[1].toJSON().fields[0];

  assert.equal(header.name, "👤 Chưa rõ tên (1)");
  assert.equal(header.value, "<@u9>");
});

test("a pending job holding an earlier attempt's result has no party embed", () => {
  const { job } = makeAppliedFixture();
  job.status = "pending";
  job.result.applied.push(makePropagatedEntry("Bao", "u2"));

  assert.equal(renderBody(null, null, job).embeds.length, 1);
});

test("a long party list stays inside the 25-field cap and the title still counts everyone", () => {
  const { job } = makeAppliedFixture();
  for (let index = 0; index < 40; index += 1) {
    job.result.applied.push(makePropagatedEntry(`Member${index}`, `9${String(index).padStart(17, "0")}`));
  }
  const party = renderBody(null, null, job).embeds[1].toJSON();

  assert.ok(party.fields.length <= 25);
  assert.equal(party.title, "👥 Người cùng party cũng được cập nhật (40)");
});
