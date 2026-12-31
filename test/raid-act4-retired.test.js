"use strict";

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require("discord.js");

const {
  RAID_ORDER,
  getGatesForRaid,
  getRaidGateForBoss,
  getRaidLabel,
  getRaidRequirementList,
  getRaidRequirementMap,
  hasRaidMode,
  isSelectableMode,
} = require("../bot/domain/raid-catalog");
const User = require("../bot/models/user");
const {
  ensureAssignedRaids,
  normalizeAssignedRaid,
} = require("../bot/utils/raid/common/character/assigned-raids");
const {
  buildCharacterRecord,
  formatRaidStatusLine,
  getGateKeys,
  getStatusRaidsForCharacter,
  summarizeAccountGold,
  summarizeCharacterGold,
  summarizeRaidProgress,
} = require("../bot/utils/raid/common/character");
const {
  UI,
  formatGold,
  getCharacterClass,
  getCharacterName,
  normalizeName,
  toModeLabel,
  truncateText,
} = require("../bot/utils/raid/common/shared");
const { createRaidStatusView } = require("../bot/handlers/raid-status/view/view");
const { buildRaidDropdownState } = require("../bot/handlers/raid-status/raid-filter");
const {
  applyGoldReceive,
  parseGoldModeValues,
  parseGoldReceiveValues,
  parseRaidVisibilityValues,
  saveBulkRaidVisibility,
} = require("../bot/handlers/raid-status/gold/gold-actions");
const {
  computeBulkGoldModeOptions,
  computeGoldModeOptions,
  computeGoldReceiveOptions,
  computeRaidVisibilityOptions,
} = require("../bot/handlers/raid-status/gold/gold-ui/options");
const { createGoldFilterState } = require("../bot/handlers/raid-status/gold/gold-ui/filters");
const { isRaidCheckVisibleRaid } = require("../bot/handlers/raid-check/visibility");
const { createRaidSetCommand } = require("../bot/handlers/raid/set");
const { createAutoManageReconciler } = require("../bot/services/auto-manage/runtime/pipeline/reconcile");
const { createAutoManageResetHandler } = require("../bot/handlers/raid/auto-manage/core/reset");
const { clearCharacterProgress, getTargetResetKey } = require("../bot/services/raid/schedulers/weekly-reset");
const { buildLocalSyncCatalog } = require("../bot/services/local-sync/core/catalog");
const { applyLocalSyncDeltas, resolveTarget } = require("../bot/services/local-sync/core/apply/apply");
const { bucketizeCurrentWeekDeltas, projectSummary } = require("../bot/services/local-sync/core/preview-projection");
const { parseRaidMessage } = require("../bot/services/raid/channel-monitor/channel-monitor-parser");
const { resolveParsedRaidUpdate } = require("../bot/services/raid/channel-monitor/channel-monitor-parse-validation");
const { normalizeCatalogLogs } = require("../bot/services/raid-log/catalog");
const { buildListView } = require("../bot/handlers/raid/log/list-view");

const STORED_ARMOCHE = Object.freeze({
  modeKey: "hard",
  goldOverride: "include",
  hidden: true,
  G1: Object.freeze({ difficulty: "Hard", completedDate: 1700000001000 }),
  G2: Object.freeze({ difficulty: "Hard", completedDate: 1700000002000 }),
});

function cloneStoredArmoche() {
  return structuredClone(STORED_ARMOCHE);
}

function makeCharacter(overrides = {}) {
  return {
    id: "char-1",
    name: "Qiaoli",
    class: "Aeromancer",
    itemLevel: 1750,
    combatScore: "4200",
    isGoldEarner: true,
    assignedRaids: { armoche: cloneStoredArmoche() },
    tasks: [],
    sideTasks: [],
    ...overrides,
  };
}

test("Act 4 is retired from catalog lists, requirement maps, modes and pickers", () => {
  assert.equal(RAID_ORDER.includes("armoche"), false);
  assert.equal(getRaidRequirementList().some((req) => req.raidKey === "armoche"), false);
  const reqMap = getRaidRequirementMap();
  for (const mode of ["normal", "solo", "hard"]) {
    assert.equal(reqMap[`armoche_${mode}`], undefined);
    assert.equal(hasRaidMode("armoche", mode), false);
    assert.equal(isSelectableMode("armoche", mode), false);
  }
});

test("Act 4 never appears in /raid-status, gold/visibility pickers, /raid-check or /raid-set even when stored", async () => {
  const char1750 = makeCharacter({ itemLevel: 1750 });
  const raids = getStatusRaidsForCharacter(char1750);
  assert.equal(raids.some((raid) => raid.raidKey === "armoche"), false);
  assert.equal(raids.filter(isRaidCheckVisibleRaid).some((raid) => raid.raidKey === "armoche"), false);

  const dropdown = buildRaidDropdownState([{ accountName: "Main", characters: [char1750] }], getStatusRaidsForCharacter);
  assert.equal(dropdown.raidDropdownEntries.some((entry) => entry.raidKey === "armoche"), false);

  const entries = [{ name: char1750.name, itemLevel: char1750.itemLevel, raids }];
  assert.equal(computeGoldReceiveOptions(entries).some((opt) => opt.raidKey === "armoche"), false);
  assert.equal(computeGoldModeOptions(raids, char1750.itemLevel).some((opt) => opt.raidKey === "armoche"), false);
  assert.equal(computeBulkGoldModeOptions(entries).some((opt) => opt.raidKey === "armoche"), false);
  assert.equal(computeRaidVisibilityOptions(entries).some((opt) => opt.raidKey === "armoche"), false);

  assert.equal(parseGoldReceiveValues(["armoche"]).kind, "invalid");
  assert.equal(parseGoldModeValues(["armoche::hard"]).invalid, true);
  assert.equal(parseRaidVisibilityValues(["armoche"]).kind, "invalid");

  // /raid-set autocomplete never offers Act 4 (plain or for a char with stored armoche).
  const userDoc = {
    discordId: "u1",
    language: "en",
    accounts: [{ accountName: "Main", characters: [char1750] }],
  };
  const raidSet = createRaidSetCommand({
    EmbedBuilder,
    UI,
    User: { findOne: async () => userDoc },
    saveWithRetry: (op) => op(),
    ensureFreshWeek: () => false,
    normalizeName,
    getCharacterName,
    getCharacterClass,
    createCharacterId: () => "id-1",
    loadUserForAutocomplete: async () => userDoc,
    getRaidRequirementList,
    RAID_REQUIREMENT_MAP: getRaidRequirementMap(),
    getGatesForRaid,
    ensureAssignedRaids,
    normalizeAssignedRaid,
    getGateKeys,
    toModeLabel,
  });

  const captured = [];
  const makeAutocompleteInteraction = (character) => ({
    user: { id: "u1" },
    options: {
      getFocused: () => ({ name: "raid", value: "" }),
      getString: (name) => (name === "roster" ? "Main" : name === "character" ? character : ""),
    },
    respond: async (choices) => { captured.push(choices); },
  });
  await raidSet.handleRaidSetAutocomplete(makeAutocompleteInteraction(""));
  await raidSet.handleRaidSetAutocomplete(makeAutocompleteInteraction("Qiaoli"));
  assert.equal(captured.length, 2);
  for (const choices of captured) {
    assert.equal(choices.some((choice) => choice.value.startsWith("armoche_")), false);
  }
});

test("characters at 1700 to 1709 have no active raids and render cleanly on card and filters", () => {
  const lowChar = makeCharacter({
    name: "Lowbie",
    itemLevel: 1705,
    assignedRaids: {
      armoche: {
        modeKey: "normal",
        G1: { difficulty: "Normal", completedDate: null },
        G2: { difficulty: "Normal", completedDate: null },
      },
    },
  });
  const account = { accountName: "LowRoster", characters: [lowChar], lastRefreshedAt: 0 };
  const raids = getStatusRaidsForCharacter(lowChar);
  assert.deepEqual(raids, []);

  const dropdown = buildRaidDropdownState([account], getStatusRaidsForCharacter);
  assert.deepEqual(dropdown.raidDropdownEntries, []);
  assert.equal(dropdown.totalRaidPending, 0);

  const view = createRaidStatusView({
    EmbedBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatNextCooldownRemaining: () => null,
    summarizeRaidProgress,
    summarizeAccountGold,
    formatGold,
    formatRaidStatusLine,
    formatRosterRefreshCooldownRemaining: () => null,
    ROSTER_REFRESH_COOLDOWN_MS: 1,
    AUTO_MANAGE_SYNC_COOLDOWN_MS: 1,
    getAutoManageCooldownMs: () => 1,
    getRosterRefreshCooldownMs: () => 1,
  });
  const embed = view.buildAccountPageEmbed(
    account,
    0,
    1,
    { characters: 1, progress: { completed: 0, partial: 0, total: 0 }, solo: 0, gold: { earned: 0, total: 0, earnedBound: 0, totalBound: 0, earnedUnbound: 0, totalUnbound: 0 } },
    getStatusRaidsForCharacter,
    null,
    { lang: "en" },
  ).toJSON();
  assert.match(embed.fields[0].name, /Lowbie/);
  assert.match(embed.fields[0].value, /Not eligible yet/);
  assert.doesNotMatch(embed.fields[0].value, /Act 4/);

  const goldFilter = createGoldFilterState({
    getAccounts: () => [account],
    getCurrentPage: () => 0,
    getGoldCharSelection: () => undefined,
    getCharacterName,
    getRaidsFor: getStatusRaidsForCharacter,
  });
  assert.deepEqual(goldFilter.goldCharactersOnPage(), []);
  assert.deepEqual(goldFilter.visibilityCharactersOnPage(), []);
});

test("saving a user keeps stored assignedRaids.armoche byte for byte across all non-reset writes", async () => {
  const doc = new User({
    discordId: "u-keep",
    weeklyResetKey: getTargetResetKey(),
    accounts: [{ accountName: "Main", characters: [makeCharacter()] }],
  });
  const before = JSON.stringify(doc.accounts[0].characters[0].toObject().assignedRaids.armoche);
  assert.equal(before, JSON.stringify(STORED_ARMOCHE));

  // Normalization and record building keep armoche untouched.
  const ensured = ensureAssignedRaids(doc.accounts[0].characters[0]);
  assert.equal(JSON.stringify(ensured.armoche), before);
  const built = buildCharacterRecord(doc.accounts[0].characters[0]);
  assert.equal(JSON.stringify(built.assignedRaids.armoche), before);

  // /raid-set on an active raid keeps armoche untouched.
  let savedDoc = null;
  doc.save = async () => { savedDoc = doc.toObject(); };
  const raidSet = createRaidSetCommand({
    EmbedBuilder,
    UI,
    User: { findOne: async () => doc },
    saveWithRetry: (op) => op(),
    ensureFreshWeek: () => false,
    normalizeName,
    getCharacterName,
    getCharacterClass,
    createCharacterId: () => "id-1",
    loadUserForAutocomplete: async () => doc,
    getRaidRequirementList,
    RAID_REQUIREMENT_MAP: getRaidRequirementMap(),
    getGatesForRaid,
    ensureAssignedRaids,
    normalizeAssignedRaid,
    getGateKeys,
    toModeLabel,
  });
  const res = await raidSet.applyRaidSetForDiscordId({
    discordId: "u-keep",
    characterName: "Qiaoli",
    rosterName: "Main",
    raidMeta: getRaidRequirementMap().kazeros_hard,
    statusType: "process",
    effectiveGates: ["G1"],
    publishProgressEvent: false,
  });
  assert.equal(res.updated, true);
  assert.equal(JSON.stringify(savedDoc.accounts[0].characters[0].assignedRaids.armoche), before);

  // Gold reset (auto), visibility show_all, and weekly reset all leave stored armoche untouched.
  const char = doc.accounts[0].characters[0];
  applyGoldReceive(char, { kind: "auto" });
  assert.equal(JSON.stringify(char.toObject().assignedRaids.armoche), before);

  const visResult = await saveBulkRaidVisibility({
    User: { findOne: async () => doc },
    saveWithRetry: (op) => op(),
    discordId: "u-keep",
    targetAccountName: "Main",
    targetCharNames: ["Qiaoli"],
    visibility: { kind: "show_all" },
  });
  assert.equal(visResult.ok, false);
  assert.equal(visResult.results[0].status, "unchanged");
  assert.equal(JSON.stringify(char.toObject().assignedRaids.armoche), before);

  clearCharacterProgress(char);
  assert.equal(JSON.stringify(char.toObject().assignedRaids.armoche), before);
});

test("user-initiated /raid-auto-manage reset still wipes assignedRaids.armoche", async () => {
  const userDoc = {
    accounts: [{ characters: [makeCharacter()] }],
    save: async () => {},
  };
  const handler = createAutoManageResetHandler({
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, UI,
    User: { findOne: async () => userDoc },
    saveWithRetry: (op) => op(),
    acquireAutoManageSyncSlot: async () => ({ acquired: true, release: () => {} }),
  });
  await handler({
    discordId: "u1",
    lang: "en",
    interaction: {
      fetchReply: async () => ({
        awaitMessageComponent: async () => ({
          customId: "auto-manage:reset-confirm",
          deferUpdate: async () => {},
        }),
      }),
    },
    replyAutoEmbed: async () => {},
    editAutoEmbed: async () => {},
    editAutoNotice: () => assert.fail("reset should succeed"),
  });
  assert.deepEqual(userDoc.accounts[0].characters[0].assignedRaids.armoche, {});
});

test("a manual gold tick on Act 4 takes no gold slot", () => {
  // 1750: Serca Nightmare 54,000 + Belgardin Normal 50,000 + Kazeros Hard 48,000 = 152,000.
  const char1750 = makeCharacter({ itemLevel: 1750 });
  const raids1750 = getStatusRaidsForCharacter(char1750);
  assert.deepEqual(
    raids1750.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["kazeros", "serca", "belgardin"],
  );
  assert.equal(summarizeCharacterGold(raids1750).total, 152000);

  // 1730 with Act 4 + Horizon ticked: Kazeros Hard 48,000 + Serca Hard 44,000 + Horizon L2 40,000 = 132,000.
  const char1730 = makeCharacter({
    itemLevel: 1730,
    assignedRaids: {
      armoche: cloneStoredArmoche(),
      horizon: { modeKey: "hard", goldOverride: "include" },
    },
  });
  const raids1730 = getStatusRaidsForCharacter(char1730);
  assert.deepEqual(
    raids1730.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["kazeros", "serca", "horizon"],
  );
  assert.equal(summarizeCharacterGold(raids1730).total, 132000);
});

test("Bible Auto Sync and Local Sync ignore Act 4 clears without error and keep stored data", async () => {
  const char = makeCharacter({
    assignedRaids: {
      armoche: {
        modeKey: "hard",
        goldOverride: "include",
        G1: { difficulty: "Hard", completedDate: null },
        G2: { difficulty: "Hard", completedDate: null },
      },
    },
  });
  const before = JSON.stringify(char.assignedRaids.armoche);

  // Bible Auto Sync
  const { reconcileCharacterFromLogs } = createAutoManageReconciler({
    ensureAssignedRaids,
    getRaidGateForBoss,
    RAID_REQUIREMENT_MAP: getRaidRequirementMap(),
    toModeLabel,
    normalizeName,
    normalizeAssignedRaid,
    getGatesForRaid,
  });
  const autoApplied = reconcileCharacterFromLogs(char, [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Hard", timestamp: 2000 },
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Hard", timestamp: 3000 },
  ], 1000);
  assert.deepEqual(autoApplied, []);
  assert.equal(JSON.stringify(char.assignedRaids.armoche), before);

  // Local Sync target resolution, preview projection, and apply
  const deltas = [
    { boss: "Brelshaza, Ember in the Ashes", difficulty: "Hard", cleared: 1, charName: "Qiaoli", lastClearMs: 2000 },
    { boss: "Armoche, Sentinel of the Abyss", difficulty: "Normal", cleared: 1, charName: "Qiaoli", lastClearMs: 3000 },
  ];
  assert.equal(resolveTarget(deltas[0]), null);
  assert.equal(resolveTarget(deltas[1]), null);

  let writeCalls = 0;
  const applySummary = await applyLocalSyncDeltas("u1", deltas, {
    applyRaidSetForDiscordId: async () => { writeCalls += 1; return { updated: true }; },
    getRaidRequirementMap,
    userDoc: { accounts: [{ accountName: "Main", characters: [char] }] },
    currentWeekStartMs: 1000,
  });
  assert.equal(writeCalls, 0);
  assert.deepEqual(applySummary.applied, []);
  assert.deepEqual(applySummary.rejected, []);
  assert.equal(JSON.stringify(char.assignedRaids.armoche), before);

  const projected = projectSummary(
    [{ accountName: "Main", characters: [char] }],
    bucketizeCurrentWeekDeltas(deltas, 1000),
    { currentWeekStartMs: 1000 },
  );
  assert.equal(projected.changes.gates, 0);
  assert.equal(projected.charsAfterSync[0].raids.some((raid) => raid.raidKey === "armoche"), false);

  // Local Reader catalog, preview-utils, and locales omit Act 4 and ignore stored armoche.
  const webCatalog = buildLocalSyncCatalog();
  assert.equal(webCatalog.raidOrder.includes("armoche"), false);
  assert.equal(webCatalog.raids.armoche, undefined);
  assert.equal(webCatalog.bossToRaidGate.some(([, target]) => target.raidKey === "armoche"), false);

  const webPreview = await import(pathToFileURL(path.resolve(__dirname, "../web/js/sync/preview-utils.js")).href);
  webPreview.setCatalog(webCatalog);
  const webBuckets = webPreview.bucketize([
    ["Brelshaza, Ember in the Ashes", "Hard", 1, "Qiaoli", 1, 2000],
    ["Armoche, Sentinel of the Abyss", "Normal", 1, "Qiaoli", 1, 3000],
  ]);
  assert.deepEqual(webBuckets, []);
  const webDiff = webPreview.buildDiff(
    [{ accountName: "Main", characters: [char] }],
    webBuckets,
    { currentWeekStartMs: 1000 },
  );
  assert.equal(webPreview.buildActionableBucketKeySet(webDiff).size, 0);
  assert.equal(
    webDiff.some((acc) => acc.characters.some((c) => c.cells.some((cell) => cell.raidKey === "armoche"))),
    false,
  );

  const webLocales = await import(pathToFileURL(path.resolve(__dirname, "../web/js/core/locales.js")).href);
  for (const lang of ["vi", "jp", "en"]) {
    assert.equal(webLocales.TRANSLATIONS[lang].raidLabels.armoche, undefined, `web locale ${lang}`);
  }
});

test("/raid-log still names Act 4 and its gates in the list and raid menu", () => {
  const logs = normalizeCatalogLogs([
    {
      id: "log-g2", name: "Qiaoli", boss: "Armoche, Sentinel of the Abyss",
      difficulty: "Hard", timestamp: Date.now() - 3600_000, duration: 240_000,
      dps: 1.2e9, ndps: 500e6, percentile: 0.9, normalizedPercentile: 0.88,
    },
    {
      id: "log-g1", name: "Qiaoli", boss: "Brelshaza, Ember in the Ashes",
      difficulty: "Hard", timestamp: Date.now() - 4200_000, duration: 180_000,
      dps: 1.1e9, ndps: 450e6, percentile: 0.85, normalizedPercentile: 0.84,
    },
  ], "Qiaoli");
  assert.deepEqual(
    logs.map(({ raidKey, raidLabel, gate }) => [raidKey, raidLabel, gate]),
    [["armoche", "Act 4", "G2"], ["armoche", "Act 4", "G1"]],
  );

  const payload = buildListView({
    ownerId: "u1", token: "tok", lang: "vi", bracketed: true, raidKey: null, raidPage: 0, runPage: 0,
    catalog: { profile: { name: "Qiaoli", className: "Aeromancer" }, logs, page: 1, hasMore: false },
  }, { EmbedBuilder, UI });
  const embed = payload.embeds[0].toJSON();
  assert.match(embed.fields[0].name, /^Act 4 Hard/);
  assert.match(embed.fields[0].value, /\[G1\]/);
  assert.match(embed.fields[0].value, /\[G2\]/);
  const raidMenu = payload.components[1].toJSON().components[0];
  assert.ok(raidMenu.options.some((opt) => opt.value === "armoche" && opt.label === "Act 4"));
});

test("raid channel monitor hints clearly when Act 4 is posted in any syntax or mixed with active raids", () => {
  const cases = [
    "Act4 HM Qiaoli",
    "Act4 Solo Qiaoli",
    "Act4 rs Qiaoli",
    "Act4 done Qiaoli",
    "Act 4 HM Qiaoli",
    "Act4 Final HM Qiaoli Nailaduk",
    "Act4 Final done Qiaoli",
    "アクト4 ハード Qiaoli",
  ];
  const reqMap = getRaidRequirementMap();
  for (const lang of ["vi", "en", "jp"]) {
    const expectedName = lang === "jp" ? "アクト4" : "Act 4";
    for (const text of cases) {
      const parsed = parseRaidMessage(text);
      assert.ok(parsed && !parsed.error, `${lang}: "${text}" should parse to armoche`);
      const resolved = resolveParsedRaidUpdate({
        parsed,
        RAID_REQUIREMENT_MAP: reqMap,
        getGatesForRaid,
        getRaidLabel,
        UI,
        lang,
      });
      assert.equal(resolved.action, "hint", `${lang}: "${text}" must return a hint`);
      assert.equal(resolved.updates, undefined, `${lang}: "${text}" must not schedule writes`);
      assert.equal(resolved.content.split(expectedName).length, 3, `${lang}: "${text}" names Act 4 as untracked and as what to take out: ${resolved.content}`);
      assert.doesNotMatch(resolved.content, /text-parser\.|\{\w+\}/);
    }
  }
});
