"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require("discord.js");

const {
  STATUS_COMPONENT_ACTION,
} = require("../bot/handlers/raid-status/components/component-routes");
const { TRANSLATIONS } = require("../bot/locales");
const {
  createStatusComponentRouteHandlers,
} = require("../bot/handlers/raid-status/components/component-handlers");
const {
  FILTER_ALL_RAIDS,
  FILTER_ALL_ROSTERS,
  FILTER_NO_ROSTERS,
} = require("../bot/handlers/raid-status/raid-filter");
const {
  UI,
} = require("../bot/utils/raid/common/shared");
const {
  getAccessibleAccounts,
} = require("../bot/services/access/access-control");
const {
  getTargetResetKey,
} = require("../bot/services/raid/schedulers/weekly-reset");

class FakeEmbedBuilder {
  setColor(value) {
    this.color = value;
    return this;
  }

  setTitle(value) {
    this.title = value;
    return this;
  }

  setDescription(value) {
    this.description = value;
    return this;
  }

  setTimestamp(value = new Date()) {
    this.timestamp = value;
    return this;
  }

  setFooter(value) {
    this.footer = value;
    return this;
  }

  addFields(...fields) {
    this.fields = [...(this.fields || []), ...fields];
    return this;
  }
}

// The shares owner-1 still has with the viewer, as getAccessibleAccounts
// returns them: none once revoked, one view entry once downgraded.
const NO_SHARES = async () => [];
const VIEW_SHARE_OF_OWNER_1 = async () => [
  { ownerDiscordId: "owner-1", accessLevel: "view", isOwn: false },
];

// The gold dropdowns act on the characters selected on the card; each entry
// carries the status raids the card rendered, so the gold set pre-ticked
// there is Act 4 · Kazeros · Serca.
function goldSelectionEntry(name, itemLevel = 1720) {
  return {
    name,
    itemLevel,
    raids: [
      { raidKey: "armoche", goldReceives: true },
      { raidKey: "kazeros", goldReceives: true },
      { raidKey: "serca", goldReceives: true },
      { raidKey: "horizon", goldReceives: false },
    ],
  };
}

function createHandlerHarness(overrides = {}) {
  const taskFilters = new Map();
  const goldFilters = new Map();
  const session = {
    accounts: [{ accountName: "Roster A" }, { accountName: "Roster B" }],
    currentPage: 1,
    selectedRosterIndex: null,
    filterRaidId: null,
    currentView: "raid",
    statusUserMeta: {},
    userDoc: { accounts: [] },
    cachedUrl: null,
    movePage(delta) {
      this.currentPage = Math.max(
        0,
        Math.min(this.accounts.length - 1, this.currentPage + delta)
      );
      this.selectedRosterIndex = this.currentPage;
    },
    selectRoster(rosterIndex) {
      this.selectedRosterIndex = rosterIndex;
      this.currentPage = rosterIndex === null ? 0 : rosterIndex;
    },
    setCachedLocalSyncResumeUrl(value) {
      this.cachedUrl = value;
    },
    setTaskCharFilterForPage(page, value) {
      taskFilters.set(page, value);
    },
    setGoldCharSelectionForPage(page, names) {
      goldFilters.set(page, names);
    },
    ...(overrides.session || {}),
  };
  let reloadCount = 0;

  const handlers = createStatusComponentRouteHandlers({
    session,
    EmbedBuilder: FakeEmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
    User: overrides.User || {},
    saveWithRetry: overrides.saveWithRetry || (async (fn) => fn()),
    interaction: overrides.interaction || { editReply: async () => {} },
    discordId: "viewer",
    lang: "vi",
    buildStatusUserMeta: () => ({}),
    reloadViewerAccounts: overrides.reloadViewerAccounts || (async () => {
      reloadCount += 1;
    }),
    buildEmbedAndCanvas: overrides.buildEmbedAndCanvas || (async () => ({})),
    buildComponents: overrides.buildComponents || (() => []),
    runManualStatusSync: overrides.runManualStatusSync || (async () => ({ outcome: null })),
    runManualRosterRefresh: overrides.runManualRosterRefresh || (async () => ({})),
    runLocalSyncAction: overrides.runLocalSyncAction,
    canEditAccountFn: overrides.canEditAccountFn || (async (viewerId, ownerId) => viewerId === ownerId),
    getAccessibleAccountsFn: overrides.getAccessibleAccountsFn || VIEW_SHARE_OF_OWNER_1,
    formatNextCooldownRemaining: overrides.formatNextCooldownRemaining || (() => ""),
    getAutoManageCooldownMs: () => 0,
    rotateLocalSyncTokenFn: overrides.rotateLocalSyncTokenFn,
    isReplyPrivate: overrides.isReplyPrivate || (() => true),
    getGoldSelection: overrides.getGoldSelection || (() => [goldSelectionEntry("Goldie")]),
  });

  return { handlers, session, taskFilters, goldFilters, get reloadCount() { return reloadCount; } };
}

test("raid-status buttons whose defer fails log it under their own label and do nothing more", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const cases = [
    [STATUS_COMPONENT_ACTION.localNewLink, "[raid-status] local-new-link"],
    [STATUS_COMPONENT_ACTION.soloCompanion, "[raid-status] solo-companion"],
    [STATUS_COMPONENT_ACTION.localRefresh, "[raid-status] local-refresh"],
    [STATUS_COMPONENT_ACTION.rosterRefresh, "[raid-status] roster-refresh"],
  ];
  for (const [action, label] of cases) {
    warn.mock.resetCalls();
    const steps = [];
    const record = (step) => async () => { steps.push(step); };
    const { handlers } = createHandlerHarness({
      interaction: { editReply: record("card edit") },
      reloadViewerAccounts: record("reload"),
      runManualRosterRefresh: async () => { steps.push("roster refresh"); return {}; },
      rotateLocalSyncTokenFn: async () => { steps.push("rotate"); return "token"; },
    });
    const gone = () => Promise.reject(new Error("Unknown interaction"));

    const result = await handlers[action]({
      user: { id: "viewer", username: "Player" },
      deferUpdate: gone,
      deferReply: gone,
      followUp: record("follow-up"),
      editReply: record("reply edit"),
      reply: record("reply"),
    });

    assert.deepEqual(
      { result, steps, warnings: warn.mock.calls.map((call) => call.arguments) },
      { result: { redraw: false }, steps: [], warnings: [[`${label} defer failed:`, "Unknown interaction"]] },
      label
    );
  }
});

test("raid-status component handlers move pagination through session state", async () => {
  const { handlers, session } = createHandlerHarness();

  assert.deepEqual(await handlers[STATUS_COMPONENT_ACTION.prev](), { redraw: true });
  assert.equal(session.currentPage, 0);

  assert.deepEqual(await handlers[STATUS_COMPONENT_ACTION.next](), { redraw: true });
  assert.equal(session.currentPage, 1);
});

test("raid-status local refresh reloads the latest DB state before redrawing", async () => {
  const callOrder = [];
  let dbVersion = "stale";
  let editPayload = null;
  let followUpPayload = null;
  const harness = createHandlerHarness({
    async reloadViewerAccounts() {
      callOrder.push("reload");
      dbVersion = "fresh";
    },
    async buildEmbedAndCanvas() {
      callOrder.push("render");
      return { embeds: [{ dbVersion }], attachments: [] };
    },
    buildComponents() {
      return [{ dbVersion }];
    },
    interaction: {
      async editReply(payload) {
        callOrder.push("edit");
        editPayload = payload;
      },
    },
  });
  const component = {
    async deferUpdate() {
      callOrder.push("defer");
    },
    async followUp(payload) {
      callOrder.push("follow-up");
      followUpPayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.localRefresh](component);

  assert.deepEqual(result, { redraw: false });
  assert.deepEqual(callOrder, ["defer", "reload", "render", "edit", "follow-up"]);
  assert.equal(editPayload.embeds[0].dbVersion, "fresh");
  assert.equal(editPayload.components[0].dbVersion, "fresh");
  // One fixed title, so the notice reads the same every time it confirms.
  assert.match(followUpPayload.embeds[0].title, /Đã đọc lại tiến độ$/);
  assert.equal(followUpPayload.embeds[0].description, "Card phía trên đang hiện dữ liệu mới nhất từ DB.");
});

test("raid-status local refresh reports failure without claiming stale data is fresh", async () => {
  const callOrder = [];
  let followUpPayload = null;
  const harness = createHandlerHarness({
    async reloadViewerAccounts() {
      callOrder.push("reload");
      throw new Error("database unavailable");
    },
    interaction: {
      async editReply() {
        callOrder.push("edit");
      },
    },
  });
  const component = {
    async deferUpdate() {
      callOrder.push("defer");
    },
    async followUp(payload) {
      callOrder.push("follow-up");
      followUpPayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.localRefresh](component);

  assert.deepEqual(result, { redraw: false });
  assert.deepEqual(callOrder, ["defer", "reload", "follow-up"]);
  assert.match(followUpPayload.embeds[0].title, /Chưa cập nhật/);
  assert.match(followUpPayload.embeds[0].description, /giữ nguyên/);
});

test("raid-status Solo Companion defers privately before minting and keeps its URL off the public reply", async (t) => {
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://raid.example.test/";
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  });

  const callOrder = [];
  let originalEditCount = 0;
  let privatePayload = null;
  let mintArgs = null;
  const harness = createHandlerHarness({
    interaction: {
      async editReply() {
        originalEditCount += 1;
      },
    },
    async rotateLocalSyncTokenFn(...args) {
      callOrder.push("mint");
      mintArgs = args;
      return "solo token.value";
    },
  });
  const component = {
    user: {
      id: "viewer",
      globalName: "Solo Player",
      displayAvatarURL: () => "https://cdn.example.test/avatar.webp",
    },
    async deferReply(payload) {
      callOrder.push("defer");
      assert.deepEqual(payload, { flags: 64 });
    },
    async editReply(payload) {
      callOrder.push("private-edit");
      privatePayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.soloCompanion](component);

  assert.deepEqual(result, { redraw: false });
  assert.deepEqual(callOrder, ["defer", "mint", "private-edit"]);
  assert.equal(originalEditCount, 0);
  assert.equal(mintArgs[0], "viewer");
  assert.equal(mintArgs[1], "vi");
  assert.equal(mintArgs[2].scope, "solo");
  assert.deepEqual(mintArgs[2].identity, {
    username: "Solo Player",
    avatarUrl: "https://cdn.example.test/avatar.webp",
  });
  assert.match(privatePayload.embeds[0].title, /Solo Local Reader/);
  assert.equal(privatePayload.components.length, 1);
  assert.equal(privatePayload.components[0].components.length, 1);
  assert.equal(
    privatePayload.components[0].components[0].data.url,
    "https://raid.example.test/sync#token=solo%20token.value",
  );
});

test("raid-status Solo Companion reports token failures only in the deferred private reply", async (t) => {
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://raid.example.test";
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  });

  let originalEditCount = 0;
  let privatePayload = null;
  const harness = createHandlerHarness({
    interaction: {
      async editReply() {
        originalEditCount += 1;
      },
    },
    async rotateLocalSyncTokenFn() {
      throw new Error("token unavailable");
    },
  });
  const component = {
    user: { id: "viewer", username: "Player" },
    async deferReply(payload) {
      assert.deepEqual(payload, { flags: 64 });
    },
    async editReply(payload) {
      privatePayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.soloCompanion](component);

  assert.deepEqual(result, { redraw: false });
  assert.equal(originalEditCount, 0);
  assert.match(privatePayload.embeds[0].title, /Solo Local Reader/);
  // The raw error moves out of the sentence into the code-font detail field.
  assert.doesNotMatch(privatePayload.embeds[0].description, /token unavailable/);
  const detail = privatePayload.embeds[0].fields.find((field) => field.name === "🧾 Chi tiết");
  assert.match(detail.value, /token unavailable/);
  assert.equal(privatePayload.components, undefined);
});

test("raid-status local-new-link on a public reply delivers the URL only in the ephemeral follow-up", async (t) => {
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://raid.example.test";
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  });

  let originalEditCount = 0;
  let followUpPayload = null;
  const harness = createHandlerHarness({
    isReplyPrivate: () => false,
    interaction: {
      async editReply() {
        originalEditCount += 1;
      },
    },
    async rotateLocalSyncTokenFn() {
      return "rotated token.value";
    },
  });
  const component = {
    user: { id: "viewer", username: "Player" },
    async deferUpdate() {},
    async followUp(payload) {
      followUpPayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.localNewLink](component);

  assert.deepEqual(result, { redraw: false });
  // The public card itself never carries the signed URL: no in-place edit
  // happened and the session's resume-link cache stays empty.
  assert.equal(originalEditCount, 0);
  assert.equal(harness.session.cachedUrl, null);
  // The rotated link rides the ephemeral follow-up instead.
  assert.equal(followUpPayload.flags, 64);
  assert.match(
    followUpPayload.embeds[0].description,
    /https:\/\/raid\.example\.test\/sync#token=rotated%20token\.value/,
  );
});

test("raid-status local-new-link on a private reply still points the card at the new link", async (t) => {
  const previousBaseUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://raid.example.test";
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBaseUrl;
  });

  let originalEditCount = 0;
  let followUpPayload = null;
  const harness = createHandlerHarness({
    interaction: {
      async editReply() {
        originalEditCount += 1;
      },
    },
    async rotateLocalSyncTokenFn() {
      return "rotated token.value";
    },
  });
  const component = {
    user: { id: "viewer", username: "Player" },
    async deferUpdate() {},
    async followUp(payload) {
      followUpPayload = payload;
    },
  };

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.localNewLink](component);

  assert.deepEqual(result, { redraw: false });
  assert.equal(originalEditCount, 1);
  assert.equal(
    harness.session.cachedUrl,
    "https://raid.example.test/sync#token=rotated%20token.value",
  );
  assert.equal(followUpPayload.flags, 64);
  // The private notice keeps its wording; the URL lives on the card button.
  assert.doesNotMatch(followUpPayload.embeds[0].description, /token=/);
});

test("raid-status component handlers update filter and task view state", async () => {
  const { handlers, session, taskFilters, goldFilters } = createHandlerHarness();

  await handlers[STATUS_COMPONENT_ACTION.raidFilter]({ values: ["serca"] });
  assert.equal(session.filterRaidId, "serca");

  await handlers[STATUS_COMPONENT_ACTION.raidFilter]({ values: [FILTER_ALL_RAIDS] });
  assert.equal(session.filterRaidId, null);

  await handlers[STATUS_COMPONENT_ACTION.rosterFilter]({ values: ["1"] });
  assert.equal(session.currentPage, 1);
  assert.equal(session.selectedRosterIndex, 1);

  await handlers[STATUS_COMPONENT_ACTION.rosterFilter]({ values: [FILTER_ALL_ROSTERS] });
  assert.equal(session.currentPage, 0);
  assert.equal(session.selectedRosterIndex, null);

  assert.deepEqual(
    await handlers[STATUS_COMPONENT_ACTION.rosterFilter]({ values: [FILTER_NO_ROSTERS] }),
    { redraw: false }
  );

  await handlers[STATUS_COMPONENT_ACTION.viewToggle]({ values: ["task"] });
  assert.equal(session.currentView, "task");

  await handlers[STATUS_COMPONENT_ACTION.taskCharFilter]({ values: ["Aki"] });
  assert.equal(taskFilters.get(session.currentPage), "Aki");

  await handlers[STATUS_COMPONENT_ACTION.viewToggle]({ values: ["gold"] });
  assert.equal(session.currentView, "gold");

  await handlers[STATUS_COMPONENT_ACTION.goldChars]({ values: ["Goldie"] });
  assert.deepEqual(goldFilters.get(session.currentPage), ["Goldie"]);
});

test("goldChars stores every picked name and redraws without writing", async () => {
  // A User without findOne makes any write attempt throw.
  const { handlers, session, goldFilters } = createHandlerHarness({ User: {} });

  const result = await handlers[STATUS_COMPONENT_ACTION.goldChars]({ values: ["Goldie", "Silver"] });

  assert.deepEqual(result, { redraw: true });
  assert.deepEqual(goldFilters.get(session.currentPage), ["Goldie", "Silver"]);
});

function goldRosterDoc(characters) {
  const doc = {
    saves: 0,
    weeklyResetKey: getTargetResetKey(),
    accounts: [{ accountName: "Roster B", characters }],
    markedPaths: [],
    markModified(path) {
      doc.markedPaths.push(path);
    },
    async save() {
      doc.saves += 1;
    },
  };
  return doc;
}

function ownerUserModel(doc) {
  return {
    async findOne(query) {
      assert.deepEqual(query, { discordId: "viewer" });
      return doc;
    },
  };
}

function collectFollowUps(values) {
  const followUps = [];
  return {
    followUps,
    component: {
      values,
      async followUp(payload) {
        followUps.push(payload);
      },
    },
  };
}

test("goldReceive applies the ticked set to every selected character and posts one summary", async () => {
  const doc = goldRosterDoc([
    { name: "Goldie", itemLevel: 1720, assignedRaids: {} },
    { name: "Silver", itemLevel: 1720, assignedRaids: {} },
  ]);
  const harness = createHandlerHarness({
    User: ownerUserModel(doc),
    getGoldSelection: () => [goldSelectionEntry("Goldie"), goldSelectionEntry("Silver")],
  });
  const { followUps, component } = collectFollowUps(["armoche", "kazeros"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  for (const character of doc.accounts[0].characters) {
    assert.equal(character.assignedRaids.armoche.goldOverride, "include", character.name);
    assert.equal(character.assignedRaids.kazeros.goldOverride, "include", character.name);
    // Two ticks exclude the third gold slot so the character takes gold from only those two raids.
    assert.equal(character.assignedRaids.serca?.goldOverride, "exclude", character.name);
  }
  assert.deepEqual(doc.markedPaths, [
    "accounts.0.characters.0.assignedRaids",
    "accounts.0.characters.1.assignedRaids",
  ]);
  assert.equal(doc.saves, 1);
  assert.equal(harness.reloadCount, 1);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].flags, 64);
  assert.match(followUps[0].embeds[0].title, /Gold nhận đổi xong cho 2 con/);
});

test("goldReceive with the pre-ticked set unchanged saves nothing and posts nothing", async () => {
  let queried = false;
  const harness = createHandlerHarness({
    User: {
      async findOne() {
        queried = true;
        return null;
      },
    },
  });
  const { followUps, component } = collectFollowUps(["serca", "armoche", "kazeros"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  assert.equal(queried, false);
  assert.equal(harness.reloadCount, 0);
  assert.equal(followUps.length, 0);
});

test("goldReceive auto resets the selected characters", async () => {
  const doc = goldRosterDoc([
    {
      name: "Goldie",
      itemLevel: 1720,
      assignedRaids: {
        armoche: { modeKey: "hard", goldOverride: "exclude" },
        kazeros: { modeKey: "normal", goldOverride: "include" },
      },
    },
  ]);
  const harness = createHandlerHarness({ User: ownerUserModel(doc) });
  const { followUps, component } = collectFollowUps(["auto", "horizon"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  const { assignedRaids } = doc.accounts[0].characters[0];
  assert.ok(!assignedRaids.armoche.goldOverride);
  assert.ok(!assignedRaids.kazeros.goldOverride);
  assert.equal(doc.saves, 1);
  assert.equal(followUps.length, 1);
  assert.match(followUps[0].embeds[0].title, /Tớ tự chọn gold lại cho 1 con/);
  // A raid ticked on top of the pre-ticked set, together with auto, is named as ignored.
  assert.match(followUps[0].embeds[0].description, /bỏ qua/);
});

test("goldReset returns every selected character to automatic gold and posts one summary", async () => {
  const doc = goldRosterDoc([
    {
      name: "Goldie",
      itemLevel: 1720,
      assignedRaids: {
        armoche: { modeKey: "hard", goldOverride: "exclude" },
        kazeros: { modeKey: "normal", goldOverride: "include" },
      },
    },
    { name: "Silver", itemLevel: 1720, assignedRaids: { serca: { modeKey: "normal", goldOverride: "exclude" } } },
  ]);
  const harness = createHandlerHarness({
    User: ownerUserModel(doc),
    getGoldSelection: () => [goldSelectionEntry("Goldie"), goldSelectionEntry("Silver")],
  });
  const { followUps, component } = collectFollowUps(undefined);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReset](component);

  assert.deepEqual(result, { redraw: true });
  for (const character of doc.accounts[0].characters) {
    for (const [raidKey, raid] of Object.entries(character.assignedRaids)) {
      assert.ok(!raid.goldOverride, `${character.name} ${raidKey}`);
    }
  }
  assert.equal(doc.saves, 1);
  assert.equal(followUps.length, 1);
  assert.match(followUps[0].embeds[0].title, /Tớ tự chọn gold lại cho 2 con/);
  assert.doesNotMatch(followUps[0].embeds[0].description, /bỏ qua/);
});

test("goldReceive auto reached by unticking one pre-ticked raid names no ignored tick", async () => {
  // Three pre-ticked raids fill max_values, so reaching auto means unticking
  // one; the two left ticked are the card's own defaults, not a user pick.
  const doc = goldRosterDoc([
    { name: "Goldie", itemLevel: 1720, assignedRaids: { armoche: { modeKey: "hard", goldOverride: "include" } } },
  ]);
  const harness = createHandlerHarness({ User: ownerUserModel(doc) });
  const { followUps, component } = collectFollowUps(["armoche", "kazeros", "auto"]);

  await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.equal(doc.saves, 1);
  assert.equal(followUps.length, 1);
  assert.doesNotMatch(followUps[0].embeds[0].description, /bỏ qua/);
});

test("goldReceive with differing gold sets writes the ticked set to every selected character", async () => {
  const doc = goldRosterDoc([
    { name: "Goldie", itemLevel: 1720, assignedRaids: {} },
    { name: "Silver", itemLevel: 1720, assignedRaids: {} },
  ]);
  const silver = goldSelectionEntry("Silver");
  silver.raids = silver.raids.map((raid) => ({ ...raid, goldReceives: raid.raidKey !== "serca" }));
  const harness = createHandlerHarness({
    User: ownerUserModel(doc),
    getGoldSelection: () => [goldSelectionEntry("Goldie"), silver],
  });
  // Act 4 and Kazeros are what both receive; with the sets differing the card
  // pre-ticks nothing, so this pick is deliberate and must be written.
  const { followUps, component } = collectFollowUps(["armoche", "kazeros"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  assert.equal(doc.saves, 1);
  assert.equal(followUps.length, 1);
});

test("goldMode applies picks to all selected characters and posts one summary", async () => {
  const doc = goldRosterDoc([
    {
      name: "Goldie",
      itemLevel: 1720,
      assignedRaids: {
        armoche: {
          modeKey: "normal",
          G1: { difficulty: "Normal", completedDate: 1 },
          G2: { difficulty: "Normal", completedDate: null },
        },
      },
    },
    { name: "Silver", itemLevel: 1725, assignedRaids: { armoche: { modeKey: "normal" } } },
  ]);
  const reloadedDocs = [];
  const harness = createHandlerHarness({
    User: ownerUserModel(doc),
    getGoldSelection: () => [goldSelectionEntry("Goldie"), goldSelectionEntry("Silver", 1725)],
    async reloadViewerAccounts(nextOwnDoc) {
      reloadedDocs.push(nextOwnDoc);
    },
  });
  const { followUps, component } = collectFollowUps(["armoche::hard"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldMode](component);

  assert.deepEqual(result, { redraw: true });
  const [goldie, silver] = doc.accounts[0].characters;
  assert.equal(goldie.assignedRaids.armoche.modeKey, "normal");
  assert.equal(goldie.assignedRaids.armoche.pendingModeKey, "hard");
  assert.equal(silver.assignedRaids.armoche.modeKey, "hard");
  assert.deepEqual(doc.markedPaths, [
    "accounts.0.characters.0.assignedRaids",
    "accounts.0.characters.1.assignedRaids",
  ]);
  assert.equal(doc.saves, 1);
  // The viewer's own saved document feeds the reload instead of a second read.
  assert.equal(reloadedDocs.length, 1);
  assert.equal(reloadedDocs[0], doc);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].flags, 64);
  assert.match(followUps[0].embeds[0].title, /Đổi độ khó xong cho 2 con/);
});

test("old-format values write nothing", async () => {
  let queried = false;
  const harness = createHandlerHarness({
    User: {
      async findOne() {
        queried = true;
        return null;
      },
    },
  });
  for (const [action, values] of [
    [STATUS_COMPONENT_ACTION.goldMode, ["Goldie::armoche::hard"]],
    [STATUS_COMPONENT_ACTION.goldReceive, ["Goldie::horizon"]],
  ]) {
    const { followUps, component } = collectFollowUps(values);
    assert.deepEqual(await harness.handlers[action](component), { redraw: false }, action);
    assert.equal(followUps.length, 0, action);
  }
  assert.equal(queried, false);
});

test("goldReceive warns once when the save fails and still redraws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const harness = createHandlerHarness({
    User: ownerUserModel(goldRosterDoc([{ name: "Goldie", itemLevel: 1720, assignedRaids: {} }])),
    saveWithRetry: async () => {
      throw new Error("write conflict");
    },
  });
  const { followUps, component } = collectFollowUps(["armoche"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  assert.equal(followUps.length, 1);
  assert.ok(followUps[0].embeds[0].title.includes(TRANSLATIONS.vi["raid-status"].goldView.saveFailedTitle));
  assert.equal(followUps[0].embeds[0].color, UI.colors.danger);
});

test("raid-status component handlers reject gold mode writes on view-only shares", async () => {
  let queried = false;
  const harness = createHandlerHarness({
    session: {
      accounts: [
        { accountName: "Own" },
        {
          accountName: "Shared",
          _sharedFrom: { ownerDiscordId: "owner-1", accessLevel: "view" },
        },
      ],
      currentPage: 1,
    },
    User: {
      async findOne() {
        queried = true;
        return null;
      },
    },
  });

  const followUps = [];

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldMode]({
    values: ["armoche::hard"],
    async followUp(payload) {
      followUps.push(payload);
    },
  });

  assert.deepEqual(result, { redraw: false });
  assert.equal(queried, false);
  assert.equal(harness.reloadCount, 0);
  assert.equal(followUps.length, 1);
  assert.ok(followUps[0].embeds[0].title.endsWith(TRANSLATIONS.vi["raid-task"].shareViewOnly.title));
  assert.match(followUps[0].embeds[0].description, /cài đặt gold/);
});

// The card still says "edit" because _sharedFrom was read when /raid-status
// opened; the owner has revoked the share since.
function staleEditShareSession() {
  return {
    accounts: [
      { accountName: "Own" },
      {
        accountName: "Roster B",
        _sharedFrom: { ownerDiscordId: "owner-1", ownerLabel: "Mira", accessLevel: "edit" },
      },
    ],
    currentPage: 1,
  };
}

for (const [action, value] of [
  [STATUS_COMPONENT_ACTION.taskToggle, "Aki::side-1"],
  [STATUS_COMPONENT_ACTION.goldReceive, "armoche"],
  [STATUS_COMPONENT_ACTION.goldMode, "armoche::hard"],
]) {
  test(`raid-status ${action} re-checks a share revoked after the card opened`, async () => {
    let queried = false;
    const shareChecks = [];
    const harness = createHandlerHarness({
      session: staleEditShareSession(),
      async canEditAccountFn(viewerId, ownerId) {
        shareChecks.push([viewerId, ownerId]);
        return false;
      },
      User: {
        async findOne() {
          queried = true;
          return null;
        },
      },
    });

    const result = await harness.handlers[action]({ values: [value], async followUp() {} });

    assert.deepEqual(result, { redraw: false });
    assert.deepEqual(shareChecks, [["viewer", "owner-1"]]);
    assert.equal(queried, false);
  });
}

test("raid-status gold set shows the view-only notice and warns once when the share lookup fails", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let noticePayload = null;
  const harness = createHandlerHarness({
    session: staleEditShareSession(),
    canEditAccountFn: async () => false,
    async getAccessibleAccountsFn() {
      throw new Error("share lookup down");
    },
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive]({
    values: ["armoche"],
    async followUp(payload) {
      noticePayload = payload;
    },
  });

  assert.deepEqual(result, { redraw: false });
  assert.ok(noticePayload.embeds[0].title.includes(TRANSLATIONS.vi["raid-task"].shareViewOnly.title));
  assert.equal(
    noticePayload.embeds[0].description,
    TRANSLATIONS.vi["raid-status"].goldView.shareViewOnlyDescription.replace("{owner}", "Mira"),
  );
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments.join(" "), /share lookup failed.*share lookup down/);
});

test("raid-status gold refusal shows the owner's name as text, not a link", async (t) => {
  t.mock.method(console, "warn", () => {});
  let noticePayload = null;
  const session = staleEditShareSession();
  session.accounts[1]._sharedFrom.ownerLabel = "[Claim](https://x.example)";
  const harness = createHandlerHarness({
    session,
    canEditAccountFn: async () => false,
    async getAccessibleAccountsFn() {
      throw new Error("share lookup down");
    },
  });

  await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive]({
    values: ["armoche"],
    async followUp(payload) {
      noticePayload = payload;
    },
  });

  assert.ok(noticePayload.embeds[0].description.includes("\\[Claim\\](https://x.example)"));
});

// The real share lookup: the share document stays when the owner leaves the
// manager list, but the lookup no longer returns an entry for that owner.
test("raid-status gold set says the share was removed when its owner is no longer a manager", async () => {
  let noticePayload = null;
  const harness = createHandlerHarness({
    session: staleEditShareSession(),
    canEditAccountFn: async () => false,
    getAccessibleAccountsFn: (viewerId, options) => getAccessibleAccounts(viewerId, {
      ...options,
      models: {
        RosterShare: {
          find: async () => [{ ownerDiscordId: "owner-1", granteeDiscordId: viewerId, accessLevel: "view" }],
        },
        User: {
          find: async () => [{ discordId: "owner-1", accounts: [{ accountName: "Roster B" }] }],
        },
      },
      helpers: { isManagerId: () => false },
    }),
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive]({
    values: ["armoche"],
    async followUp(payload) {
      noticePayload = payload;
    },
  });

  const { shareRevokedDescription } = TRANSLATIONS.vi["raid-status"].goldView;
  assert.deepEqual(result, { redraw: false });
  assert.ok(noticePayload.embeds[0].title.includes(TRANSLATIONS.vi["raid-task"].shareRevoked.title));
  assert.equal(noticePayload.embeds[0].description, shareRevokedDescription.replace("{owner}", "Mira"));
});

// The click-time share check passes, then the owner revokes the share before
// the writer's own check on its save attempt.
for (const [action, value] of [
  [STATUS_COMPONENT_ACTION.goldReceive, "armoche"],
  [STATUS_COMPONENT_ACTION.goldMode, "armoche::hard"],
]) {
  test(`raid-status ${action} says the share was removed when the save is refused`, async () => {
    let checks = 0;
    const doc = goldRosterDoc([{ name: "Goldie", itemLevel: 1720, assignedRaids: {} }]);
    const harness = createHandlerHarness({
      session: staleEditShareSession(),
      canEditAccountFn: async () => ++checks === 1,
      getAccessibleAccountsFn: NO_SHARES,
      User: {
        async findOne() {
          return doc;
        },
      },
    });
    const { followUps, component } = collectFollowUps([value]);

    const result = await harness.handlers[action](component);

    assert.deepEqual(result, { redraw: false });
    assert.equal(doc.saves, 0);
    // The click-time check and the writer's; the writer's refusal needs no third.
    assert.equal(checks, 2);
    assert.equal(followUps.length, 1);
    assert.equal(
      followUps[0].embeds[0].description,
      TRANSLATIONS.vi["raid-status"].goldView.shareRevokedDescription.replace("{owner}", "Mira"),
    );
  });
}

test("raid-status roster refresh re-checks a share downgraded after the card opened", async () => {
  let refreshed = false;
  let noticePayload = null;
  const harness = createHandlerHarness({
    session: staleEditShareSession(),
    canEditAccountFn: async () => false,
    async runManualRosterRefresh() {
      refreshed = true;
      return {};
    },
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.rosterRefresh]({
    async deferUpdate() {},
    async followUp(payload) {
      noticePayload = payload;
    },
  });

  assert.deepEqual(result, { redraw: false });
  assert.equal(refreshed, false);
  assert.ok(noticePayload.embeds[0].title.includes(TRANSLATIONS.vi["raid-task"].shareViewOnly.title));
  assert.equal(
    noticePayload.embeds[0].description,
    TRANSLATIONS.vi["raid-status"].sync.rosterRefreshSharedLockedDescription.replace("{owner}", "Mira"),
  );
});

for (const [name, canEditAccountFn, runManualRosterRefresh] of [
  ["before the refresh runs", async () => false, async () => assert.fail("a refused share must not refresh")],
  ["while the refresh runs", async () => true, async () => ({ status: "denied" })],
]) {
  test(`raid-status roster refresh says the share was removed when it is revoked ${name}`, async () => {
    let noticePayload = null;
    const harness = createHandlerHarness({
      session: staleEditShareSession(),
      canEditAccountFn,
      getAccessibleAccountsFn: NO_SHARES,
      runManualRosterRefresh,
    });

    const result = await harness.handlers[STATUS_COMPONENT_ACTION.rosterRefresh]({
      async deferUpdate() {},
      async followUp(payload) {
        noticePayload = payload;
      },
    });

    const { rosterRefreshShareRevokedDescription } = TRANSLATIONS.vi["raid-status"].sync;
    assert.deepEqual(result, { redraw: false });
    assert.ok(noticePayload.embeds[0].title.includes(TRANSLATIONS.vi["raid-task"].shareRevoked.title));
    assert.equal(noticePayload.embeds[0].description, rosterRefreshShareRevokedDescription.replace("{owner}", "Mira"));
  });
}

test("goldReceive warns and reloads when the roster is gone from the fresh document", async () => {
  const harness = createHandlerHarness({
    User: {
      async findOne() {
        return { accounts: [] };
      },
    },
  });
  const { followUps, component } = collectFollowUps(["armoche"]);

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.goldReceive](component);

  assert.deepEqual(result, { redraw: true });
  assert.equal(harness.reloadCount, 1);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].flags, 64);
  assert.ok(followUps[0].embeds[0].title.includes(TRANSLATIONS.vi["raid-status"].goldView.nothingChangedTitle));
  // The selected character the fresh document no longer has is named.
  assert.match(followUps[0].embeds[0].description, /Goldie/);
});

test("raid-status component handlers show the view-only lock when a task is toggled on a view-only share", async () => {
  let queried = false;
  let followUpPayload = null;
  const harness = createHandlerHarness({
    session: {
      accounts: [
        { accountName: "Own" },
        {
          accountName: "Shared",
          _sharedFrom: { ownerDiscordId: "owner-1", ownerLabel: "Mira", accessLevel: "view" },
        },
      ],
      currentPage: 1,
    },
    User: {
      async findOne() {
        queried = true;
        return null;
      },
    },
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.taskToggle]({
    values: ["Aki::side-1"],
    async followUp(payload) {
      followUpPayload = payload;
    },
  });

  assert.deepEqual(result, { redraw: false });
  assert.equal(queried, false);
  assert.equal(harness.reloadCount, 0);
  assert.ok(followUpPayload, "expected the view-only lock notice");
  assert.equal(followUpPayload.flags, 64);
  assert.ok(followUpPayload.embeds[0].title.endsWith(TRANSLATIONS.vi["raid-task"].shareViewOnly.title));
  assert.match(followUpPayload.embeds[0].description, /\*\*Mira\*\*/);
});

test("raid-status component handlers say the share was removed when a task is toggled after the owner revoked it", async () => {
  let queried = false;
  let followUpPayload = null;
  const harness = createHandlerHarness({
    session: staleEditShareSession(),
    canEditAccountFn: async () => false,
    getAccessibleAccountsFn: NO_SHARES,
    User: {
      async findOne() {
        queried = true;
        return null;
      },
    },
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.taskToggle]({
    values: ["Aki::side-1"],
    async followUp(payload) {
      followUpPayload = payload;
    },
  });

  const { title, description } = TRANSLATIONS.vi["raid-task"].shareRevoked;
  assert.deepEqual(result, { redraw: false });
  assert.equal(queried, false);
  assert.equal(followUpPayload.flags, 64);
  assert.ok(followUpPayload.embeds[0].title.includes(title));
  assert.equal(followUpPayload.embeds[0].description, description.replace("{owner}", "Mira"));
});

test("raid-status component handlers warn when a task toggle cannot be saved", async () => {
  let followUpPayload = null;
  const harness = createHandlerHarness({
    User: {
      async findOne() {
        throw new Error("write conflict");
      },
    },
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.taskToggle]({
    values: ["Aki::side-1"],
    async followUp(payload) {
      followUpPayload = payload;
    },
  });

  assert.deepEqual(result, { redraw: false });
  assert.equal(harness.reloadCount, 0);
  assert.ok(followUpPayload, "expected warning follow-up when the task toggle is not saved");
  assert.equal(followUpPayload.flags, 64);
  assert.equal(
    followUpPayload.embeds[0].description,
    TRANSLATIONS.vi["raid-status"].taskView.toggleFailedDescription,
  );
  // A failed save is a failure card; it showed no error text before, so it
  // gains no detail field.
  assert.ok(followUpPayload.embeds[0].title.startsWith("❌  "));
  assert.equal(followUpPayload.embeds[0].color, UI.colors.danger);
  assert.equal(followUpPayload.embeds[0].fields, undefined);
});

test("raid-status sync cooldown is a busy card with the time left in a field", async () => {
  let replyPayload = null;
  const harness = createHandlerHarness({
    session: { statusUserMeta: { autoManageEnabled: true, lastAutoManageAttemptAt: 1 } },
    runManualStatusSync: async () => ({ status: "cooldown", outcome: null }),
    formatNextCooldownRemaining: () => "4 phút",
  });

  const result = await harness.handlers[STATUS_COMPONENT_ACTION.sync]({
    async reply(payload) {
      replyPayload = payload;
    },
  });

  assert.deepEqual(result, { redraw: false });
  const embed = replyPayload.embeds[0];
  assert.ok(embed.title.startsWith("🚦  "));
  assert.equal(embed.color, UI.colors.progress);
  assert.deepEqual(embed.fields.map((field) => [field.name, field.value]), [["⏱️ Còn lại", "4 phút"]]);
  assert.ok(embed.footer.text.startsWith("💡 "));
});

test("raid-status roster refresh of a roster no longer there is an expired card", async () => {
  let followUpPayload = null;
  const harness = createHandlerHarness({
    runManualRosterRefresh: async () => ({ status: "missing" }),
  });

  await harness.handlers[STATUS_COMPONENT_ACTION.rosterRefresh]({
    async deferUpdate() {},
    async followUp(payload) {
      followUpPayload = payload;
    },
  });

  const embed = followUpPayload.embeds[0];
  assert.ok(embed.title.startsWith("⌛  "));
  assert.equal(embed.color, UI.colors.muted);
  assert.ok(embed.footer.text.startsWith("💡 "));
});

test("raid-status Local Sync buttons pressed by someone else answer with a guard card", async () => {
  let followUpPayload = null;
  const harness = createHandlerHarness({
    runLocalSyncAction: async () => ({ ok: false, reason: "notOwner", job: null, applied: false }),
  });

  await harness.handlers[STATUS_COMPONENT_ACTION.localSyncAction]({
    customId: "status-local:apply:job-1",
    async followUp(payload) {
      followUpPayload = payload;
    },
  });

  const embed = followUpPayload.embeds[0];
  assert.ok(embed.title.startsWith("🔒  "));
  assert.equal(embed.color, UI.colors.progress);
  assert.ok(embed.footer.text.startsWith("💡 "));
});
