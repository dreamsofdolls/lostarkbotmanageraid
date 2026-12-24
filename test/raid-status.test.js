// Tests for /raid-status pure render helpers.
//
// Focus on the embed-shape contracts that have caused regressions in
// the past: footer roll-up math (done/partial/pending counts), page
// counter only when totalPages > 1, hideIneligibleChars filter
// behavior, and the not-eligible empty-roster notice path.
//
// handleStatusCommand itself is not exercised here because it is coupled to
// the Discord interaction lifecycle (defer/edit/collector). The
// surface that matters for rendering bugs is the helper layer.

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  EmbedBuilder,
  ComponentType,
  StringSelectMenuBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require("discord.js");

const {
  createRaidStatusCommand,
} = require("../bot/handlers/raid-status");
const { resolveBackgroundLookup } = require("../bot/handlers/raid-status/view/accounts");
const {
  createRaidStatusRenderPayload,
} = require("../bot/handlers/raid-status/view/render-payload");
const { createRaidStatusTaskUi } = require("../bot/handlers/raid-status/task/task-ui");
const {
  createRaidStatusComponentLayout,
} = require("../bot/handlers/raid-status/components/component-layout");
const { createRaidStatusGoldUi } = require("../bot/handlers/raid-status/gold/gold-ui");
const {
  dailyResetStartMs,
  weeklyResetStartMs,
} = require("../bot/utils/raid/schedule/reset-windows");
const {
  UI,
  truncateText,
  formatNextCooldownRemaining,
  waitWithBudget,
  getCharacterName,
  formatGold,
} = require("../bot/utils/raid/common/shared");
const {
  getBaseGoldForGate,
  getGoldForGate,
  getBoundGoldForGate,
  isGoldBound,
  compareRaidModeOrder,
  raidModeSortRank,
} = require("../bot/domain/raid-catalog");
const {
  buildRaidDropdownState,
  buildRaidFilterRow,
  summarizeSoloRaidProgress,
} = require("../bot/handlers/raid-status/raid-filter");
const { getRaidModeLabel } = require("../bot/utils/raid/common/labels");
const {
  summarizeRaidProgress,
  summarizeAccountGold,
  summarizeGlobalGold,
  summarizeCharacterGold,
  computeRaidGold,
  formatRaidStatusLine,
  getStatusRaidsForCharacter,
  getStatusRaidModeKey,
  isCountedRaidProgress,
  ensureAssignedRaids,
} = require("../bot/utils/raid/common/character");
const { getAutoManageCooldownMs, getRosterRefreshCooldownMs } = require("../bot/services/access/manager");
const { ROSTER_REFRESH_COOLDOWN_MS } = require("../bot/services/roster/refresh");
const { CLASS_EMOJI_MAP } = require("../bot/models/Class");
const { t: translate } = require("../bot/services/i18n");

function makeFactory() {
  return createRaidStatusCommand({
    EmbedBuilder,
    ComponentType,
    StringSelectMenuBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    UI,
    User: {},
    saveWithRetry: async (op) => op(),
    ensureFreshWeek: () => false,
    getCharacterName,
    truncateText,
    formatNextCooldownRemaining,
    waitWithBudget,
    summarizeRaidProgress,
    summarizeAccountGold,
    summarizeGlobalGold,
    formatGold,
    formatRaidStatusLine,
    getStatusRaidsForCharacter,
    buildPaginationRow: () => new ActionRowBuilder(),
    collectStaleAccountRefreshes: async () => [],
    applyStaleAccountRefreshes: () => false,
    formatRosterRefreshCooldownRemaining: () => null,
    ROSTER_REFRESH_COOLDOWN_MS,
    getRosterRefreshCooldownMs,
    acquireAutoManageSyncSlot: async () => ({ acquired: false, release: () => {} }),
    gatherAutoManageLogsForUserDoc: async () => null,
    applyAutoManageCollected: () => ({ perChar: [] }),
    applyAutoManageCollectedForStatus: () => ({ perChar: [] }),
    stampAutoManageAttempt: async () => {},
    weekResetStartMs: () => 0,
    AUTO_MANAGE_SYNC_COOLDOWN_MS: 10 * 60 * 1000,
    getAutoManageCooldownMs,
  });
}

const { buildStatusFooterText, buildAccountPageEmbed } = makeFactory();

// --------- buildStatusFooterText ---------

test("buildStatusFooterText: zero totals reads as 0/0/0 with no page counter", () => {
  const text = buildStatusFooterText({ progress: { completed: 0, partial: 0, total: 0 } });
  assert.match(text, /0 done/);
  assert.match(text, /0 đang dở/);
  assert.match(text, /0 chưa clear/);
  assert.doesNotMatch(text, /Page/);
});

test("buildStatusFooterText: derives pending = total - completed - partial", () => {
  const text = buildStatusFooterText({ progress: { completed: 3, partial: 2, total: 10 } });
  // 10 - 3 - 2 = 5 pending
  assert.match(text, /3 done/);
  assert.match(text, /2 đang dở/);
  assert.match(text, /5 chưa clear/);
});

test("buildStatusFooterText: clamps negative pending to 0 (defense against bad inputs)", () => {
  // Defensive: if completed + partial > total (data corruption / future
  // schema change), pending must not surface as a negative number.
  const text = buildStatusFooterText({ progress: { completed: 5, partial: 5, total: 8 } });
  assert.match(text, /0 chưa clear/);
});

test("buildStatusFooterText: page counter appears only when totalPages > 1", () => {
  const single = buildStatusFooterText(
    { progress: { completed: 1, partial: 0, total: 1 } },
    { pageIndex: 0, totalPages: 1 }
  );
  assert.doesNotMatch(single, /Page/);

  const multi = buildStatusFooterText(
    { progress: { completed: 1, partial: 0, total: 1 } },
    { pageIndex: 1, totalPages: 3 }
  );
  assert.match(multi, /Trang 2\/3/);
});

test("buildStatusFooterText: handles missing progress field defensively", () => {
  // Some upstream paths build globalTotals without a progress key
  // (early-return cases). Helper must default everything to 0.
  const text = buildStatusFooterText({});
  assert.match(text, /0 done/);
  assert.match(text, /0 chưa clear/);
});

test("REGRESSION: raid-status reload preserves shared rosters and applies revoked access", async (t) => {
  const User = require("../bot/models/user");
  const RosterShare = require("../bot/models/RosterShare");
  const { createRaidStatusSessionState } = require("../bot/handlers/raid-status/state/session-state");
  const { buildMergedAccounts } = require("../bot/handlers/raid-status/view/accounts");
  const { buildStatusRosterFilterEntries } = require("../bot/handlers/raid-status/raid-filter");
  let granted = true;
  let shareReads = 0;
  t.mock.method(RosterShare, "find", () => ({ lean: async () => {
    shareReads += 1;
    return granted ? [{ ownerDiscordId: "test-manager", accessLevel: "view" }] : [];
  } }));
  t.mock.method(User, "find", () => ({ lean: async () => [{
    discordId: "test-manager",
    accounts: [{ accountName: "Shared", characters: [] }],
  }] }));
  const ownDoc = { accounts: [{ accountName: "Own", characters: [] }] };
  const state = await createRaidStatusSessionState({
    User: { findOne: async () => ownDoc },
    discordId: "viewer",
    userDoc: ownDoc,
    buildMergedAccounts,
    getStatusRaidsForCharacter: () => [],
    buildRaidDropdownState: () => ({ raidDropdownEntries: [], totalRaidPending: 0 }),
    buildStatusRosterFilterEntries,
  });
  assert.deepEqual(state.accounts.map(account => account.accountName), ["Own", "Shared"]);
  await state.reloadViewerAccounts({ accounts: [{ accountName: "Updated", characters: [] }] });
  assert.deepEqual(state.accounts.map(account => account.accountName), ["Updated", "Shared"]);
  assert.equal(state.accounts[1]._sharedFrom.accessLevel, "view");
  granted = false;
  await state.reloadViewerAccounts();
  assert.deepEqual(state.accounts.map(account => account.accountName), ["Own"]);
  assert.equal(shareReads, 3, "every reload must recheck current grants");
});

test("REGRESSION: raid-status edit payload clears stale canvas attachments", () => {
  const renderSource = fs.readFileSync(
    path.join(__dirname, "..", "bot", "handlers", "raid-status", "view", "render-payload.js"),
    "utf8"
  );
  const collectorSource = fs.readFileSync(
    path.join(__dirname, "..", "bot", "handlers", "raid-status", "components", "component-collector.js"),
    "utf8"
  );
  assert.match(
    renderSource,
    /const payload = \{ embeds, files: \[\], attachments: \[\] \};/
  );
  assert.match(collectorSource, /components: buildComponents\(true\),\s+attachments: \[\],/);
});

test("REGRESSION: raid-status background renders inside the status embed below data", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bot", "handlers", "raid-status", "view", "render-payload.js"),
    "utf8"
  );
  assert.match(source, /const attachBackgroundToStatusEmbed = \(buffer\) =>/);
  assert.match(source, /embeds\[0\]\.setImage\(`attachment:\/\/\$\{name\}`\);/);
  assert.doesNotMatch(source, /payload\.embeds = \[imageEmbed, embed\];/);
  assert.match(source, /payload\.files = \[\{ attachment: buffer, name \}\];/);
});

test("REGRESSION: raid-status shared roster background uses the viewer image pool", () => {
  const lookup = resolveBackgroundLookup("viewer-b", {
    accountName: "Shared Roster",
    _sharedFrom: { ownerDiscordId: "owner-a" },
  });

  assert.equal(lookup.discordId, "viewer-b");
  assert.equal(lookup.accountName, "Shared Roster");
  assert.equal(lookup.cacheKey, "viewer-b:shared roster");
});

test("REGRESSION: raid-status displays detail-only raids but excludes them from headline progress", () => {
  const character = { name: "Aki" };
  const accounts = [{ accountName: "Alpha", characters: [character] }];
  const raids = [
    { raidKey: "armoche", modeKey: "normal", raidName: "Act 4 Normal", isCompleted: false, goldReceives: true },
    { raidKey: "kazeros", modeKey: "solo", raidName: "Kazeros Solo", isCompleted: false, goldReceives: true },
    { raidKey: "horizon", modeKey: "normal", raidName: "Horizon Level 1", isCompleted: false, goldReceives: false },
  ];
  let capturedTotals = null;
  let capturedRaids = null;
  let capturedProgressRaids = null;

  const { buildCurrentEmbed } = createRaidStatusRenderPayload({
    discordId: "viewer",
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    getFilterRaidId: () => null,
    getStatusUserMeta: () => ({}),
    baseGetRaidsFor: () => raids,
    totalCharacters: 1,
    summarizeRaidProgress: (entries) => ({ completed: 0, partial: 0, total: entries.length }),
    summarizeGlobalGold: () => ({ earned: 0, total: 0 }),
    buildAccountPageEmbed: (account, pageIndex, totalPages, globalTotals, getRaidsFor, userMeta, options) => {
      capturedTotals = globalTotals;
      capturedRaids = getRaidsFor(character);
      capturedProgressRaids = options.getProgressRaidsFor(character);
      return {};
    },
    buildGoldViewEmbed: () => ({}),
    buildTaskViewEmbed: () => ({}),
    lang: "vi",
  });

  buildCurrentEmbed();

  assert.deepEqual(
    capturedRaids.map((raid) => raid.raidKey),
    ["armoche", "kazeros", "horizon"],
  );
  assert.deepEqual(capturedProgressRaids.map((raid) => raid.raidKey), ["armoche"]);
  assert.equal(capturedTotals.progress.total, 1);
  assert.equal(capturedTotals.solo, 1);
  assert.deepEqual(capturedTotals.soloProgress, { completed: 0, total: 1 });
});

// --------- buildAccountPageEmbed ---------

// `horizonModeKey` stores a Horizon mode: below 1750 the default skips
// Level 1 and 2, so a character shows them only when one is stored.
function makeChar(name, itemLevel, options = {}) {
  const assignedRaids = ensureAssignedRaids({});
  if (options.horizonModeKey) assignedRaids.horizon = { modeKey: options.horizonModeKey };
  return {
    id: `${name}-id`,
    name,
    class: "Bard",
    itemLevel,
    isGoldEarner: Boolean(options.isGoldEarner),
    assignedRaids,
    tasks: [],
  };
}

const NOOP_GET_RAIDS_FOR = () => [];

function pageDescriptionFor(character) {
  const account = { accountName: "Chixpaul", characters: [character], lastRefreshedAt: 0 };
  return buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
    NOOP_GET_RAIDS_FOR
  ).toJSON().description || "";
}

test("buildAccountPageEmbed: a character renamed in the last week leaves a note on the card", () => {
  const description = pageDescriptionFor({
    ...makeChar("Sunxpaul", 1781),
    renamedFrom: "Zedaxpaul",
    renamedAt: Date.now() - 24 * 60 * 60 * 1000,
  });

  assert.match(description, /🔁 .*\*\*Zedaxpaul\*\* → \*\*Sunxpaul\*\*/u);
});

test("buildAccountPageEmbed: the rename note ends after a week and never shows without a rename", () => {
  const expired = pageDescriptionFor({
    ...makeChar("Sunxpaul", 1781),
    renamedFrom: "Zedaxpaul",
    renamedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
  });

  assert.doesNotMatch(expired, /🔁/u);
  assert.doesNotMatch(pageDescriptionFor(makeChar("Chixpaul", 1750)), /🔁/u);
});

function pageDescriptionForRoster(accountFields) {
  const account = { accountName: "Alpha", characters: [makeChar("Alpha", 1710)], lastRefreshedAt: 0, ...accountFields };
  return buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
    NOOP_GET_RAIDS_FOR
  ).toJSON().description || "";
}

test("buildAccountPageEmbed: a new character on the roster leaves a note on the card", () => {
  const description = pageDescriptionForRoster({
    newRosterChars: [{ name: "Neo", seenAt: Date.now() - 1000 }, { name: "Mio", seenAt: Date.now() - 2000 }],
  });

  assert.match(description, /🆕 .*\*\*Neo\*\*.*\*\*Mio\*\*.*\/raid-edit-roster/u);
});

test("buildAccountPageEmbed: the new-character note hides saved characters and ends after a week", () => {
  const saved = pageDescriptionForRoster({ newRosterChars: [{ name: "alpha", seenAt: Date.now() - 1000 }] });
  const expired = pageDescriptionForRoster({
    newRosterChars: [{ name: "Neo", seenAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }],
  });

  assert.doesNotMatch(saved, /🆕/u);
  assert.doesNotMatch(expired, /🆕/u);
  assert.doesNotMatch(pageDescriptionForRoster({}), /🆕/u);
});

test("buildAccountPageEmbed: empty roster surfaces an explicit notice (not a blank embed)", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0, // pageIndex
    1, // totalPages
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR
  );
  const json = embed.toJSON();
  // Title carries the account name + roster header icon.
  assert.match(json.title, /Alpha/);
  // Either a description note or a fields entry should signal the empty state.
  const hasEmptyNotice =
    /Chưa có character/i.test(json.description || "") ||
    (json.fields || []).some((f) => /Chưa có character/i.test(f.value));
  assert.ok(hasEmptyNotice, "empty roster should render a 'Chưa có character' notice");
});

test("buildAccountPageEmbed: title icon flips to 'done' when every raid is completed", () => {
  // 1 char, 1 raid, fully done → title prefixed with the green-check icon.
  const char = makeChar("Cyrano", 1730);
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const fakeRaid = {
    raidKey: "kazeros_hard",
    raidLabel: "Kazeros Hard",
    completed: true,
    inProgress: false,
    isCompleted: true,
    color: 0x57f287,
  };
  const getRaidsFor = () => [fakeRaid];

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 1, partial: 0, total: 1 }, characters: 1 },
    getRaidsFor
  );
  const json = embed.toJSON();
  // Done icon = 🟢
  assert.match(json.title, /🟢/);
});

test("buildAccountPageEmbed: title icon = 'lock' when no eligible raids exist on the roster", () => {
  // Single low-iLvl char that's not eligible for anything → roster
  // progress.total = 0 → lock icon at the title.
  const char = makeChar("LowGear", 1500);
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
    NOOP_GET_RAIDS_FOR
  );
  assert.match(embed.toJSON().title, /🔒/);
});

test("buildAccountPageEmbed: character header uses className fallback for class emoji", () => {
  const oldBardEmoji = CLASS_EMOJI_MAP.Bard;
  CLASS_EMOJI_MAP.Bard = "<:bard_test:123456789012345678>";
  try {
    const char = makeChar("ClassAlias", 1710);
    delete char.class;
    char.className = "Bard";
    const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
    const embed = buildAccountPageEmbed(
      account,
      0,
      1,
      { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
      NOOP_GET_RAIDS_FOR
    );

    assert.match(
      embed.toJSON().fields[0].name,
      /^<:bard_test:123456789012345678> ClassAlias/
    );
  } finally {
    CLASS_EMOJI_MAP.Bard = oldBardEmoji;
  }
});

test("buildAccountPageEmbed: page counter shows in footer when totalPages > 1", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    1, // pageIndex (0-based, so display = 2)
    3, // totalPages
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR
  );
  assert.match(embed.toJSON().footer.text, /Trang 2\/3/);
});

test("buildAccountPageEmbed: includes the 'Rosters' progress line when paginating", () => {
  // Multi-account caller flips between pages; the cross-account rollup
  // helps them keep a sense of overall progress.
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    3,
    { progress: { completed: 5, partial: 1, total: 8 }, characters: 12 },
    NOOP_GET_RAIDS_FOR
  );
  const json = embed.toJSON();
  assert.match(json.description, /🌐 Rosters:/);
  assert.match(json.description, /12.*char/);
  assert.match(json.description, /5\/8/);
});

test("buildAccountPageEmbed: omits the 'Rosters' progress line on a single-page roster", () => {
  // No need for the cross-account context when there's only one page.
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR
  );
  const desc = embed.toJSON().description || "";
  assert.doesNotMatch(desc, /🌐 Rosters:/);
});

test("buildAccountPageEmbed: hideIneligibleChars filter swaps roster body for an empty notice when all chars filtered out", () => {
  // A raid filter is active; every char is ineligible for the picked
  // raid; embed body should NOT show 'No characters saved' (which
  // means roster is empty); it should show the ineligible-for-this-raid
  // notice so the user knows there's a filter in play.
  const char = makeChar("Cyrano", 1700);
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  // getRaidsFor returns [] for every char → with hideIneligibleChars true,
  // every char drops out.
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
    NOOP_GET_RAIDS_FOR,
    null,
    { hideIneligibleChars: true }
  );
  const json = embed.toJSON();
  const hasIneligibleNotice = (json.fields || []).some((f) =>
    /đủ điều kiện/i.test(f.value || "")
  );
  assert.ok(hasIneligibleNotice, "should surface an 'ineligible for this raid' notice");
});

test("buildAccountPageEmbed: display predicate omits hidden-only chars but keeps not-eligible chars", () => {
  const hidden = makeChar("HiddenRaids", 1730);
  const belowRequirement = makeChar("BelowRequirement", 1500);
  const account = {
    accountName: "Alpha",
    characters: [hidden, belowRequirement],
    lastRefreshedAt: 0,
  };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 2 },
    NOOP_GET_RAIDS_FOR,
    null,
    {
      shouldDisplayCharacter: (character) => character !== hidden,
    }
  );
  const fields = embed.toJSON().fields || [];
  const hiddenField = fields.find((field) => field.name.includes("HiddenRaids"));
  const belowField = fields.find((field) => field.name.includes("BelowRequirement"));

  assert.equal(hiddenField, undefined);
  assert.match(belowField?.value || "", /🔒.*Chưa đủ điều kiện/);
});

function renderLongRoster(count, userMeta = null) {
  const account = {
    accountName: "Alpha",
    characters: Array.from({ length: count }, (_, i) =>
      makeChar(`Rowan${String(i + 1).padStart(2, "0")}`, 1760)),
    lastRefreshedAt: 0,
  };
  return buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: count },
    getStatusRaidsForCharacter,
    userMeta
  ).toJSON();
}

function countCharacterFields(fields) {
  return fields.filter((field) => /Rowan\d{2}/.test(field.name)).length;
}

test("buildAccountPageEmbed: a 17-character roster renders every character within 25 fields", () => {
  const { fields } = renderLongRoster(17);
  assert.ok(fields.length <= 25);
  assert.equal(countCharacterFields(fields), 17);
});

test("buildAccountPageEmbed: a 26-character roster fills 25 fields and notes the 2 left out", () => {
  const { fields } = renderLongRoster(26);
  assert.equal(fields.length, 25);
  assert.equal(countCharacterFields(fields), 24);
  assert.match(fields.at(-1).value, /\+2\b/);
});

test("buildAccountPageEmbed: a long roster keeps a field for the sync outcome line", () => {
  const { fields } = renderLongRoster(25, { piggybackOutcome: { outcome: "failed" } });
  assert.equal(fields.length, 25);
  assert.equal(countCharacterFields(fields), 23);
  assert.match(fields.at(-2).value, /\+2\b/);
  assert.ok(fields.at(-1).value.startsWith(UI.icons.warn));
});

test("buildAccountPageEmbed renders every piggyback outcome icon and roster progress icon", () => {
  const account = { accountName: "Alpha", characters: [{ name: "Hero", class: "Bard", itemLevel: 1700 }], lastRefreshedAt: 0 };
  const progressCases = [
    [[], UI.icons.lock],
    [[{ isCompleted: true, completedGateKeys: ["G1", "G2"], gateKeys: ["G1", "G2"] }], UI.icons.done],
    [
      [
        { isCompleted: true, completedGateKeys: ["G1", "G2"], gateKeys: ["G1", "G2"] },
        { isCompleted: false, completedGateKeys: [], gateKeys: ["G1", "G2"] },
      ],
      UI.icons.partial,
    ],
    [[{ isCompleted: false, completedGateKeys: ["G1"], gateKeys: ["G1", "G2"] }], UI.icons.partial],
    [[{ isCompleted: false, completedGateKeys: [], gateKeys: ["G1", "G2"] }], UI.icons.pending],
  ];
  for (const [raids, icon] of progressCases) {
    const embed = buildAccountPageEmbed(
      account, 0, 1, { progress: { completed: 0, partial: 0, total: raids.length }, characters: 1 },
      () => raids
    );
    assert.equal(embed.toJSON().title, `${icon} Alpha`);
  }

  const outcomePrefixes = [
    [{ outcome: "applied", newGatesApplied: 2 }, UI.icons.reset],
    [{ outcome: "synced-no-new" }, UI.icons.done],
    [{ outcome: "timeout" }, "⏳"],
    [{ outcome: "failed" }, UI.icons.warn],
  ];
  for (const [piggybackOutcome, prefix] of outcomePrefixes) {
    const embed = buildAccountPageEmbed(
      account, 0, 1, { progress: { completed: 0, partial: 0, total: 1 }, characters: 1 }, NOOP_GET_RAIDS_FOR,
      { piggybackOutcome }
    );
    const values = (embed.toJSON().fields || []).map((field) => field.value);
    assert.ok(values.some((v) => v.startsWith(prefix)), `expected field starting with ${prefix} for ${piggybackOutcome.outcome}`);
  }
  const baseFields = (buildAccountPageEmbed(
    account, 0, 1, { progress: { completed: 0, partial: 0, total: 1 }, characters: 1 }, NOOP_GET_RAIDS_FOR
  ).toJSON().fields || []).length;
  for (const silentOutcome of ["cooldown", "not-applicable", "constructor"]) {
    const embed = buildAccountPageEmbed(
      account, 0, 1, { progress: { completed: 0, partial: 0, total: 1 }, characters: 1 }, NOOP_GET_RAIDS_FOR,
      { piggybackOutcome: { outcome: silentOutcome } }
    );
    assert.equal((embed.toJSON().fields || []).length, baseFields, `expected no outcome field for ${silentOutcome}`);
  }
});

test("buildAccountPageEmbed: title keeps one progress icon for Manager and regular rosters", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  for (const discordId of ["test-manager", "regular-user"]) {
    const embed = buildAccountPageEmbed(
      account,
      0,
      1,
      { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
      NOOP_GET_RAIDS_FOR,
      { discordId }
    );
    assert.equal(embed.toJSON().title, `${UI.icons.lock} Alpha`);
  }
});

test("buildAccountPageEmbed: hides sync badges when both modes are off or unset", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  for (const userMeta of [
    { discordId: "regular-user", autoManageEnabled: false, localSyncEnabled: false },
    { discordId: "legacy-user" },
  ]) {
    const embed = buildAccountPageEmbed(
      account,
      0,
      1,
      { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
      NOOP_GET_RAIDS_FOR,
      userMeta
    );
    assert.doesNotMatch(embed.toJSON().title, /Auto-sync|Local-sync/);
  }
});

test("buildAccountPageEmbed: shows only the active sync mode without ON/OFF wording", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const autoEmbed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR,
    { discordId: "regular-user", autoManageEnabled: true }
  );
  assert.match(autoEmbed.toJSON().title, /· 📝 Auto-sync$/);

  const localEmbed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR,
    {
      discordId: "regular-user",
      autoManageEnabled: true,
      localSyncEnabled: true,
    }
  );
  assert.match(localEmbed.toJSON().title, /· 🌐 Local-sync$/);
  assert.doesNotMatch(localEmbed.toJSON().title, /Auto-sync|BẬT|TẮT|\bON\b|\bOFF\b/);
});

for (const [lang, expected] of [
  ["vi", "· 🌐 Local-sync"],
  ["en", "· 🌐 Local-sync"],
  ["jp", "· 🌐 ローカル同期"],
]) {
  test(`buildAccountPageEmbed: Local Sync badge omits enabled wording in ${lang}`, () => {
    const embed = buildAccountPageEmbed(
      { accountName: "Alpha", characters: [], lastRefreshedAt: 0 },
      0,
      1,
      { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
      NOOP_GET_RAIDS_FOR,
      { discordId: "regular-user", localSyncEnabled: true },
      { lang }
    );
    const title = embed.toJSON().title;
    assert.ok(title.endsWith(expected));
    assert.doesNotMatch(title, /BẬT|TẮT|\bON\b|\bOFF\b/);
  });
}

// --------- Gold tracking (added 2026-05-05) ---------
//
// Per (raid, mode, gate) gold values live in domain/raid-catalog.js. The view
// surfaces them in three places: per-character `💰 earned / total` line,
// per-account rollup in description, and the cross-account 🌐 line when
// paginating. All three respect the Lost Ark 6-gold-earner-per-account
// rule via `character.isGoldEarner` - non-gold-earners are excluded
// from totals and render a muted "_Not gold-earner_" line so the user
// knows the bot didn't drop them by accident.

test("formatGold: produces locale-style 'NN,NNNG' suffix and floors invalid input to 0G", () => {
  assert.equal(formatGold(26000), "26,000G");
  assert.equal(formatGold(1500), "1,500G");
  assert.equal(formatGold(0), "0G");
  assert.equal(formatGold(undefined), "0G");
  assert.equal(formatGold(NaN), "0G");
  assert.equal(formatGold(-100), "0G");
});

test("computeRaidGold: sums earned vs total across the gates of a (raid, mode)", () => {
  // Kazeros Hard G1=16000, G2=32000. Earned = G1 only = 16000.
  // Total = both gates = 48000.
  const gold = computeRaidGold("kazeros", "hard", ["G1"], ["G1", "G2"]);
  assert.equal(gold.earnedGold, 16000);
  assert.equal(gold.totalGold, 48000);
});

test("computeRaidGold: returns 0 earned when no gates cleared, full total still surfaces", () => {
  const gold = computeRaidGold("serca", "nightmare", [], ["G1", "G2"]);
  assert.equal(gold.earnedGold, 0);
  // Serca Nightmare G1=21000 + G2=33000 = 54000.
  assert.equal(gold.totalGold, 54000);
});

test("raid-catalog: gate gold matches the current patch, and Solo pays what Normal pays", () => {
  const patchGold = {
    armoche: { normal: [10000, 17000], hard: [13500, 24500] },
    kazeros: { normal: [11000, 21000], hard: [16000, 32000] },
    serca: { normal: [13000, 19000] },
  };
  for (const [raidKey, modes] of Object.entries(patchGold)) {
    for (const [modeKey, gates] of Object.entries(modes)) {
      for (const paidMode of modeKey === "normal" ? ["normal", "solo"] : [modeKey]) {
        assert.deepEqual(
          [getBaseGoldForGate(raidKey, paidMode, "G1"), getBaseGoldForGate(raidKey, paidMode, "G2")],
          gates,
          `${raidKey} ${paidMode}`,
        );
      }
    }
  }
});

test("raid-catalog: normal gold splits unbound/bound; Horizon is full-bound", () => {
  // Base armoche normal G1=10000 -> 5000 unbound + 5000 bound.
  assert.equal(getGoldForGate("armoche", "normal", "G1"), 5000);
  assert.equal(getBoundGoldForGate("armoche", "normal", "G1"), 5000);
  assert.equal(getGoldForGate("armoche", "normal", "G2"), 8500);
  assert.equal(getBoundGoldForGate("armoche", "normal", "G2"), 8500);
  assert.equal(getGoldForGate("armoche", "hard", "G1"), 13500);
  assert.equal(getBoundGoldForGate("armoche", "hard", "G1"), 0);
  assert.equal(isGoldBound("armoche", "normal"), false);
  assert.equal(isGoldBound("kazeros", "normal"), false);
  assert.equal(isGoldBound("armoche", "hard"), false);
  assert.equal(isGoldBound("serca", "nightmare"), false);
  assert.equal(isGoldBound("horizon", "normal"), true);
  assert.equal(isGoldBound("horizon", "hard"), true);
  assert.equal(isGoldBound("horizon", "nightmare"), true);
  assert.equal(getGoldForGate("horizon", "normal", "G1"), 13500);
  assert.equal(getBoundGoldForGate("horizon", "normal", "G1"), 13500);
  assert.equal(getGoldForGate("horizon", "hard", "G2"), 24000);
  assert.equal(getGoldForGate("horizon", "nightmare", "G1"), 20000);
});

test("computeRaidGold: carries reduced normal bound half and Horizon full-bound", () => {
  const normal = computeRaidGold("armoche", "normal", ["G1"], ["G1", "G2"]);
  assert.equal(normal.earnedGold, 10000); // 5000 unbound + 5000 bound
  assert.equal(normal.totalGold, 27000); // full base total, split in breakdown
  assert.equal(normal.earnedBoundGold, 5000);
  assert.equal(normal.totalBoundGold, 13500);
  assert.equal(normal.goldBound, false);
  const hard = computeRaidGold("kazeros", "hard", ["G1", "G2"], ["G1", "G2"]);
  assert.equal(hard.totalGold, 48000);
  assert.equal(hard.totalBoundGold, 0);
  assert.equal(hard.goldBound, false);
  const horizon = computeRaidGold("horizon", "nightmare", ["G1"], ["G1", "G2"]);
  assert.equal(horizon.earnedGold, 20000);
  assert.equal(horizon.totalGold, 50000);
  assert.equal(horizon.earnedBoundGold, 20000);
  assert.equal(horizon.totalBoundGold, 50000);
  assert.equal(horizon.goldBound, true);
});

test("raid labels: Horizon renders with level labels only", () => {
  assert.equal(getRaidModeLabel("horizon", "normal", "vi"), "Horizon Level 1");
  assert.equal(getRaidModeLabel("horizon", "hard", "vi"), "Horizon Level 2");
  assert.equal(getRaidModeLabel("horizon", "nightmare", "vi"), "Horizon Level 3");
  assert.equal(getRaidModeLabel("kazeros", "hard", "vi"), "Kazeros Hard");
});

test("summarizeCharacterGold: splits earned/total into bound vs unbound (back-compat totals intact)", () => {
  const raids = [
    { earnedGold: 6250, totalGold: 16500, goldBound: true },   // full-bound raid
    { earnedGold: 17000, totalGold: 52000, goldBound: false }, // hard (unbound)
  ];
  const g = summarizeCharacterGold(raids);
  assert.equal(g.earned, 23250); // grand total unchanged shape
  assert.equal(g.total, 68500);
  assert.equal(g.earnedBound, 6250);
  assert.equal(g.earnedUnbound, 17000);
  assert.equal(g.totalBound, 16500);
  assert.equal(g.totalUnbound, 52000);
  assert.equal(g.earnedBound + g.earnedUnbound, g.earned);
});

test("getStatusRaidsForCharacter: decorates each raid entry with earnedGold + totalGold", () => {
  // 1730 char defaults to Hard on Act 4, Kazeros and Serca and stores Horizon
  // Level 2, but only 3 raids can count gold.
  // Default un-cleared setup takes the first 3 display slots:
  // Act 4 Hard 38000 + Kazeros Hard 48000 + Serca Hard 44000 = 130000G.
  const char = makeChar("Maxlevel", 1730, { horizonModeKey: "hard" });
  const raids = getStatusRaidsForCharacter(char);
  assert.equal(raids.length, 4);
  for (const raid of raids) {
    assert.ok(typeof raid.earnedGold === "number", `raid ${raid.raidName} missing earnedGold`);
    assert.ok(typeof raid.totalGold === "number", `raid ${raid.raidName} missing totalGold`);
    assert.ok(typeof raid.rawTotalGold === "number", `raid ${raid.raidName} missing rawTotalGold`);
  }
  const sum = raids.reduce((acc, r) => acc + r.totalGold, 0);
  assert.equal(sum, 130000);
  const horizon = raids.find((raid) => raid.raidKey === "horizon");
  assert.equal(horizon.rawTotalGold, 40000);
  assert.equal(horizon.totalGold, 0);
  assert.equal(horizon.goldExcludedReason, "bound");
});

test("getStatusRaidsForCharacter: reduced normal raids still auto-count because they have unbound gold", () => {
  const char = makeChar("Qiaoli", 1710, { isGoldEarner: true, horizonModeKey: "normal" });
  const raids = getStatusRaidsForCharacter(char);

  assert.deepEqual(
    raids.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["armoche", "kazeros", "serca"],
  );
  const horizon = raids.find((raid) => raid.raidKey === "horizon");
  assert.equal(horizon.goldReceives, false);
  assert.equal(horizon.goldExcludedReason, "bound");

  const totals = summarizeCharacterGold(raids);
  assert.equal(totals.earned, 0);
  assert.equal(totals.total, 91000);
  assert.equal(totals.totalBound, 45500);
  assert.equal(totals.totalUnbound, 45500);
});

test("counted raid progress: 1700 chars auto-count the only unbound gold raid", () => {
  const char = makeChar("Fresh1700", 1700, { isGoldEarner: true, horizonModeKey: "normal" });
  const allRaids = getStatusRaidsForCharacter(char);
  const progressRaids = getStatusRaidsForCharacter(char).filter(isCountedRaidProgress);

  assert.ok(allRaids.find((raid) => raid.raidKey === "horizon"), "gold setup still sees Horizon");
  assert.deepEqual(
    progressRaids.map((raid) => raid.raidKey),
    ["armoche"],
  );
  assert.equal(progressRaids[0].goldReceives, true);
});

test("getStatusRaidsForCharacter: counts the first 3 completed raids by completion time", () => {
  const char = {
    ...makeChar("FourDone", 1730),
    assignedRaids: {
      armoche: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 200 },
        G2: { difficulty: "Hard", completedDate: 200 },
      },
      kazeros: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 300 },
        G2: { difficulty: "Hard", completedDate: 300 },
      },
      serca: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 400 },
        G2: { difficulty: "Hard", completedDate: 400 },
      },
      horizon: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: 100 },
      },
    },
  };

  const raids = getStatusRaidsForCharacter(char);
  assert.deepEqual(
    raids.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["armoche", "kazeros", "serca"],
  );
  assert.equal(raids.find((raid) => raid.raidKey === "horizon").goldExcludedReason, "bound");
  assert.equal(summarizeCharacterGold(raids).earned, 130000);
});

test("getStatusRaidsForCharacter: manual goldOverride exclude keeps that raid out of gold slots", () => {
  const char = {
    ...makeChar("ManualNoGold", 1730),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {},
      horizon: {
        goldOverride: "exclude",
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: 100 },
      },
    },
  };

  const raids = getStatusRaidsForCharacter(char);
  const horizon = raids.find((raid) => raid.raidKey === "horizon");
  assert.equal(horizon.goldDisabled, true);
  assert.equal(horizon.goldReceives, false);
  assert.equal(horizon.goldExcludedReason, "manual");
  assert.deepEqual(
    raids.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["armoche", "kazeros", "serca"],
  );
});

test("getStatusRaidsForCharacter: manual goldOverride include can count a bound raid", () => {
  const char = {
    ...makeChar("ManualBoundGold", 1730),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {},
      horizon: {
        goldOverride: "include",
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: 100 },
      },
    },
  };

  const raids = getStatusRaidsForCharacter(char);
  const horizon = raids.find((raid) => raid.raidKey === "horizon");
  assert.equal(horizon.goldOverride, "include");
  assert.equal(horizon.goldReceives, true);
  assert.equal(horizon.goldSlotRank, 1);
  // The forced slot pushes out the cheapest uncleared raid, Act 4 Hard.
  assert.equal(raids.find((raid) => raid.raidKey === "armoche").goldExcludedReason, "cap");
  assert.deepEqual(
    raids.filter((raid) => raid.goldReceives).map((raid) => raid.raidKey),
    ["kazeros", "serca", "horizon"],
  );
  assert.equal(summarizeCharacterGold(raids).total, 132000);
});

test("getStatusRaidsForCharacter: Serca 1740+ shows one mode, switching to the cleared lower mode", () => {
  const nightmareReady = makeChar("NightmareReady", 1740);
  const nightmareSerca = getStatusRaidsForCharacter(nightmareReady).filter(
    (raid) => raid.raidKey === "serca"
  );
  assert.deepEqual(
    nightmareSerca.map((raid) => raid.raidName),
    ["Serca Nightmare"]
  );

  const hardClear = {
    ...makeChar("HardClear", 1740),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {
        G1: { difficulty: "Hard", completedDate: 1 },
        G2: { difficulty: "Hard", completedDate: 2 },
      },
    },
  };
  const hardSerca = getStatusRaidsForCharacter(hardClear).filter(
    (raid) => raid.raidKey === "serca"
  );
  assert.deepEqual(hardSerca.map((raid) => raid.raidName), ["Serca Hard"]);

  const normalClear = {
    ...makeChar("NormalClear", 1740),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {
        G1: { difficulty: "Normal", completedDate: 1 },
        G2: { difficulty: "Normal", completedDate: 2 },
      },
    },
  };
  const normalSerca = getStatusRaidsForCharacter(normalClear).filter(
    (raid) => raid.raidKey === "serca"
  );
  assert.deepEqual(normalSerca.map((raid) => raid.raidName), ["Serca Normal"]);

  const normalPreferenceAfterReset = {
    ...makeChar("NormalPreference", 1740),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {
        modeKey: "normal",
        G1: { difficulty: "Normal", completedDate: null },
        G2: { difficulty: "Normal", completedDate: null },
      },
    },
  };
  const preferredNormalSerca = getStatusRaidsForCharacter(normalPreferenceAfterReset).filter(
    (raid) => raid.raidKey === "serca"
  );
  assert.deepEqual(preferredNormalSerca.map((raid) => raid.raidName), ["Serca Normal"]);
});

test("formatRaidStatusLine: translated raid labels keep the difficulty mode", () => {
  const raid = {
    raidName: "Kazeros Hard",
    raidKey: "kazeros",
    modeKey: "hard",
    completedGateKeys: ["G1"],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
  };

  assert.match(formatRaidStatusLine(raid), /Kazeros Hard · 1\/2/);
  assert.match(formatRaidStatusLine(raid, "vi"), /Kazeros Hard · 1\/2/);
  assert.match(formatRaidStatusLine(raid, "jp"), /カゼロス ハード · 1\/2/);
  // Unbound raid: no trailing lock.
  assert.doesNotMatch(formatRaidStatusLine(raid, "vi"), new RegExp(`${UI.icons.lock}$`));
});

test("getStatusRaidsForCharacter carries a valid pending mode key", () => {
  const char = makeChar("PendingMode", 1720);
  char.assignedRaids = {
    armoche: {
      modeKey: "normal",
      pendingModeKey: "hard",
      G1: { difficulty: "Normal", completedDate: 123 },
      G2: { difficulty: "Normal", completedDate: null },
    },
  };

  const raid = getStatusRaidsForCharacter(char).find((entry) => entry.raidKey === "armoche");
  assert.equal(raid.pendingModeKey, "hard");
});

test("formatRaidStatusLine appends a pending-mode marker when deferred", () => {
  const line = formatRaidStatusLine({
    raidName: "Act 4 Normal",
    raidKey: "armoche",
    modeKey: "normal",
    pendingModeKey: "hard",
    completedGateKeys: ["G1", "G2"],
    allGateKeys: ["G1", "G2"],
    isCompleted: true,
    goldReceives: true,
  }, "en");

  assert.match(line, /-> Hard \(after reset\)$/);
});

test("formatRaidStatusLine omits the pending-mode marker when it matches current mode", () => {
  const line = formatRaidStatusLine({
    raidName: "Act 4 Hard",
    raidKey: "armoche",
    modeKey: "hard",
    pendingModeKey: "hard",
    completedGateKeys: [],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    goldReceives: true,
  }, "en");

  assert.doesNotMatch(line, /after reset/);
});

test("formatRaidStatusLine omits the pending-mode marker on Raid view for automatic off-mode reverts", () => {
  const char = {
    itemLevel: 1750,
    assignedRaids: {
      serca: {
        modeKey: "hard",
        pendingModeKey: "nightmare",
        pendingModeAuto: true,
        G1: { difficulty: "Hard", completedDate: 1000 },
        G2: { difficulty: "Hard", completedDate: 2000 },
      },
    },
  };
  const raid = getStatusRaidsForCharacter(char).find((entry) => entry.raidKey === "serca");
  assert.equal(raid.modeKey, "hard");
  assert.equal(raid.pendingModeKey, "nightmare");
  assert.equal(raid.pendingModeAuto, true);

  const line = formatRaidStatusLine(raid, "vi");
  assert.doesNotMatch(line, /sau reset/);
  assert.match(line, /Serca Hard · 2\/2$/);

  const accounts = [{ accountName: "Alpha", characters: [{ ...makeChar("Aki", 1750, { isGoldEarner: true }), assignedRaids: char.assignedRaids }], lastRefreshedAt: 0 }];
  const goldUi = createRaidStatusGoldUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatGold,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getGoldCharSelection: () => undefined,
    getRaidsFor: getStatusRaidsForCharacter,
    lang: "vi",
  });
  const goldEmbed = goldUi.buildGoldViewEmbed(accounts[0]).toJSON();
  const akiField = goldEmbed.fields.find((field) => /Aki/.test(field.name));
  assert.match(akiField.value, /Serca Hard - 44,000G -> Nightmare \(sau reset\)/);
  assert.match(goldEmbed.description, /sau reset thứ 4 tớ tự trả về thiết lập cũ/);
});

test("compareRaidModeOrder: canonical raid progression + difficulty order", () => {
  const shuffled = [
    { raidKey: "serca", modeKey: "hard" },
    { raidKey: "horizon", modeKey: "hard" },
    { raidKey: "armoche", modeKey: "hard" },
    { raidKey: "serca", modeKey: "normal" },
    { raidKey: "kazeros", modeKey: "normal" },
    { raidKey: "armoche", modeKey: "normal" },
  ];
  const ordered = [...shuffled].sort(compareRaidModeOrder).map((r) => `${r.raidKey}:${r.modeKey}`);
  assert.deepEqual(ordered, [
    "armoche:normal",
    "armoche:hard",
    "kazeros:normal",
    "serca:normal",
    "serca:hard",
    "horizon:hard",
  ]);
});

test("raidModeSortRank keeps unknown modes and raids at their legacy fallback ranks", () => {
  assert.ok(raidModeSortRank("armoche", "normal") < raidModeSortRank("armoche", "hard"));
  assert.ok(raidModeSortRank("armoche", "hard") < raidModeSortRank("armoche", "unknown"));
  assert.ok(raidModeSortRank("armoche", "unknown") < raidModeSortRank("kazeros", "normal"));
  assert.ok(raidModeSortRank("horizon", "nightmare") < raidModeSortRank("unknown", "normal"));
});

test("buildRaidDropdownState: orders the filter dropdown by raid progression, not pending count", () => {
  // High-backlog Serca Normal must NOT jump above Act 4 / Kazeros; a raid's
  // modes stay grouped (Serca Normal then Serca Hard).
  const raids = [
    { raidKey: "serca", modeKey: "normal", raidName: "Serca Normal", isCompleted: false },
    { raidKey: "serca", modeKey: "hard", raidName: "Serca Hard", isCompleted: false },
    { raidKey: "armoche", modeKey: "hard", raidName: "Act 4 Hard", isCompleted: false },
    { raidKey: "kazeros", modeKey: "normal", raidName: "Kazeros Normal", isCompleted: false },
    { raidKey: "horizon", modeKey: "hard", raidName: "Horizon Level 2", isCompleted: false },
  ];
  const accounts = [{ characters: [{ class: "Sorceress" }] }];
  const { raidDropdownEntries } = buildRaidDropdownState(accounts, () => raids);
  assert.deepEqual(
    raidDropdownEntries.map((r) => r.key),
    ["armoche:hard", "kazeros:normal", "serca:normal", "serca:hard", "horizon:hard"],
  );
});

test("buildRaidDropdownState: lists every Solo raid below the party raids", () => {
  // Act 4 Solo comes before Kazeros in progression, but a party raid still
  // outranks any Solo one.
  const raids = [
    { raidKey: "kazeros", modeKey: "solo", raidName: "Kazeros Solo", isCompleted: false, goldReceives: true },
    { raidKey: "armoche", modeKey: "solo", raidName: "Act 4 Solo", isCompleted: false, goldReceives: true },
    { raidKey: "serca", modeKey: "hard", raidName: "Serca Hard", isCompleted: false, goldReceives: true },
    { raidKey: "kazeros", modeKey: "normal", raidName: "Kazeros Normal", isCompleted: false, goldReceives: true },
  ];
  const accounts = [{ characters: [{ class: "Sorceress" }] }];
  const { raidDropdownEntries } = buildRaidDropdownState(accounts, () => raids);

  assert.deepEqual(
    raidDropdownEntries.map((r) => r.key),
    ["kazeros:normal", "serca:hard", "armoche:solo", "kazeros:solo"],
  );
});

test("buildRaidDropdownState: excludes raids that do not receive gold", () => {
  const raids = [
    { raidKey: "armoche", modeKey: "normal", raidName: "Act 4 Normal", isCompleted: false, goldReceives: true },
    { raidKey: "horizon", modeKey: "normal", raidName: "Horizon Level 1", isCompleted: false, goldReceives: false },
  ];
  const accounts = [{ characters: [{ class: "Sorceress" }] }];
  const { raidDropdownEntries, totalRaidPending } = buildRaidDropdownState(accounts, () => raids);

  assert.deepEqual(
    raidDropdownEntries.map((r) => r.key),
    ["armoche:normal"],
  );
  assert.equal(totalRaidPending, 1);
});

test("buildRaidDropdownState: counts pending Solo raids without adding them to main progress", () => {
  const accounts = [{ characters: [
    {
      class: "Sorceress",
      raids: [
        { raidKey: "armoche", modeKey: "normal", raidName: "Act 4 Normal", isCompleted: false, goldReceives: true },
        { raidKey: "armoche", modeKey: "solo", raidName: "Act 4 Solo", isCompleted: false, goldReceives: true },
        { raidKey: "horizon", modeKey: "normal", raidName: "Horizon Level 1", isCompleted: false, goldReceives: false },
      ],
    },
    {
      class: "Artist",
      raids: [
        { raidKey: "kazeros", modeKey: "solo", raidName: "Kazeros Solo", isCompleted: true, goldReceives: true },
      ],
    },
  ] }];
  const {
    raidDropdownEntries,
    totalRaidPending,
    totalSoloPending,
  } = buildRaidDropdownState(
    accounts,
    (character) => character.raids,
  );

  assert.deepEqual(
    raidDropdownEntries.map((raid) => ({ key: raid.key, pending: raid.pending })),
    [
      { key: "armoche:normal", pending: 1 },
      { key: "armoche:solo", pending: 1 },
      { key: "kazeros:solo", pending: 0 },
    ],
  );
  assert.equal(totalRaidPending, 1);
  assert.equal(totalSoloPending, 1, "completed Solo raids stay out of the pending count");
  assert.deepEqual(
    summarizeSoloRaidProgress(accounts, (character) => character.raids),
    { completed: 1, total: 2 }
  );

  const row = buildRaidFilterRow({
    ActionRowBuilder,
    StringSelectMenuBuilder,
    truncateText,
    raidDropdownEntries,
    totalRaidPending,
    totalSoloPending,
    filterRaidId: null,
    disabled: false,
    lang: "vi",
  });
  assert.equal(
    row.toJSON().components[0].options[0].label,
    "Raids (Còn 1 raid · 1 solo)",
  );
});

test("getStatusRaidModeKey: the mode the /raid-status card shows for a raid", () => {
  assert.equal(getStatusRaidModeKey(ensureAssignedRaids({ itemLevel: 1730 }).kazeros, "kazeros"), "hard");
  assert.equal(
    getStatusRaidModeKey({ modeKey: "solo", G1: { difficulty: "Solo" }, G2: { difficulty: "Solo" } }, "armoche"),
    "solo",
  );
  assert.equal(getStatusRaidModeKey({ G1: { difficulty: "Normal" } }, "kazeros"), "normal");
  const character = { itemLevel: 1730, assignedRaids: { serca: { modeKey: "normal" } } };
  for (const raid of getStatusRaidsForCharacter(character)) {
    assert.equal(raid.modeKey, getStatusRaidModeKey(ensureAssignedRaids(character)[raid.raidKey], raid.raidKey));
  }
});

test("buildRaidDropdownState: a Solo raid without a gold slot is counted nowhere", () => {
  const accounts = [{ characters: [
    {
      class: "Berserker",
      raids: [
        { raidKey: "armoche", modeKey: "solo", raidName: "Act 4 Solo", isCompleted: false, goldReceives: true },
      ],
    },
    {
      class: "Bard",
      raids: [
        { raidKey: "armoche", modeKey: "solo", raidName: "Act 4 Solo", isCompleted: false, goldReceives: false },
        { raidKey: "kazeros", modeKey: "solo", raidName: "Kazeros Solo", isCompleted: true, goldReceives: false },
      ],
    },
  ] }];
  const getRaidsFor = (character) => character.raids;
  const { raidDropdownEntries, totalSoloPending } = buildRaidDropdownState(accounts, getRaidsFor);

  assert.deepEqual(
    {
      entries: raidDropdownEntries.map((raid) => ({ key: raid.key, pending: raid.pending, supports: raid.supports })),
      totalSoloPending,
      soloProgress: summarizeSoloRaidProgress(accounts, getRaidsFor),
    },
    {
      entries: [{ key: "armoche:solo", pending: 1, supports: 0 }],
      totalSoloPending: 1,
      soloProgress: { completed: 0, total: 1 },
    },
  );
});

test("buildRaidDropdownState: groups a deferred Normal -> Solo switch under Solo only", () => {
  const accounts = [{
    characters: [
      {
        class: "Sorceress",
        raids: [{
          raidKey: "kazeros",
          modeKey: "normal",
          pendingModeKey: "solo",
          raidName: "Kazeros Normal",
          isCompleted: true,
          goldReceives: true,
        }],
      },
      {
        class: "Artist",
        raids: [{
          raidKey: "kazeros",
          modeKey: "solo",
          raidName: "Kazeros Solo",
          isCompleted: false,
          goldReceives: true,
        }],
      },
    ],
  }];

  const { raidDropdownEntries, totalRaidPending } = buildRaidDropdownState(
    accounts,
    (character) => character.raids,
  );

  assert.deepEqual(
    raidDropdownEntries.map((raid) => ({ key: raid.key, pending: raid.pending })),
    [{ key: "kazeros:solo", pending: 1 }],
  );
  assert.equal(totalRaidPending, 0, "effective Solo progress stays out of all-raids totals");
});

test("buildRaidDropdownState: keeps a deferred real difficulty change on its current mode", () => {
  const accounts = [{
    characters: [{
      class: "Sorceress",
      raids: [{
        raidKey: "kazeros",
        modeKey: "normal",
        pendingModeKey: "hard",
        raidName: "Kazeros Normal",
        isCompleted: true,
        goldReceives: true,
      }],
    }],
  }];

  const { raidDropdownEntries } = buildRaidDropdownState(
    accounts,
    (character) => character.raids,
  );

  assert.deepEqual(raidDropdownEntries.map((raid) => raid.key), ["kazeros:normal"]);
});

test("formatRaidStatusLine: a raid not receiving gold gets a trailing lock", () => {
  const base = {
    raidName: "Horizon Level 3",
    raidKey: "horizon",
    modeKey: "nightmare",
    completedGateKeys: [],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    goldBound: true,
  };
  // Lock follows the gold-slot state, not bound-ness: a raid NOT receiving gold
  // gets the lock after the gate count...
  assert.match(
    formatRaidStatusLine({ ...base, goldReceives: false }, "vi"),
    new RegExp(`Horizon Level 3 · 0/2 ${UI.icons.lock}$`),
  );
  // ...and a bound raid that IS receiving (force-included) loses the lock.
  assert.doesNotMatch(
    formatRaidStatusLine({ ...base, goldReceives: true }, "vi"),
    new RegExp(`${UI.icons.lock}$`),
  );
});

test("summarizeCharacterGold: sums earnedGold + totalGold across raid entries", () => {
  const raids = [
    { earnedGold: 17000, totalGold: 52000 },
    { earnedGold: 12500, totalGold: 33000 },
  ];
  const result = summarizeCharacterGold(raids);
  assert.equal(result.earned, 29500);
  assert.equal(result.total, 85000);
});

test("summarizeAccountGold: only counts characters with isGoldEarner=true", () => {
  // 1 gold-earner + 1 non-earner at 1730. Only the gold-earner contributes.
  const earner = makeChar("Earner", 1730, { isGoldEarner: true });
  const passive = makeChar("Passive", 1730, { isGoldEarner: false });
  const account = { accountName: "A", characters: [earner, passive], lastRefreshedAt: 0 };
  const result = summarizeAccountGold(account, getStatusRaidsForCharacter);
  assert.equal(result.total, 130000);
  assert.equal(result.earned, 0);
});

test("summarizeAccountGold: returns zero totals when no gold-earner is configured", () => {
  // Roster of all non-gold-earners → bot must surface 0/0 so the view
  // layer can suppress the rollup line entirely.
  const a = makeChar("Alt1", 1730, { isGoldEarner: false });
  const b = makeChar("Alt2", 1730, { isGoldEarner: false });
  const account = { accountName: "AltsOnly", characters: [a, b], lastRefreshedAt: 0 };
  const result = summarizeAccountGold(account, getStatusRaidsForCharacter);
  assert.equal(result.total, 0);
  assert.equal(result.earned, 0);
});

test("summarizeGlobalGold: composes summarizeAccountGold across multiple accounts", () => {
  const earnerA = makeChar("EarnerA", 1730, { isGoldEarner: true });
  const earnerB = makeChar("EarnerB", 1730, { isGoldEarner: true });
  const accounts = [
    { accountName: "A", characters: [earnerA], lastRefreshedAt: 0 },
    { accountName: "B", characters: [earnerB], lastRefreshedAt: 0 },
  ];
  const result = summarizeGlobalGold(accounts, getStatusRaidsForCharacter);
  assert.equal(result.total, 130000 * 2);
});

test("buildAccountPageEmbed: per-character field shows '💰 earned' (earned-only, no /total) for a gold-earner", () => {
  // Single gate done of two: earned is the gold actually banked (17000), and
  // the per-char line shows just that - not earned/total (that lives in the
  // rollup; the card's 2/2 raid lines already convey completion).
  const char = makeChar("Earner", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const fakeRaid = {
    raidName: "Kazeros Hard",
    raidKey: "kazeros",
    modeKey: "hard",
    completedGateKeys: ["G1"],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    earnedGold: 17000,
    totalGold: 52000,
  };
  const getRaidsFor = () => [fakeRaid];

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 1, total: 1 }, characters: 1 },
    getRaidsFor
  );
  const json = embed.toJSON();
  const charField = json.fields.find((f) => /Earner/.test(f.name));
  assert.ok(charField, "char field should be present");
  assert.match(charField.value, /💰 17,000G/);
  assert.doesNotMatch(charField.value, /52,000G/); // earned-only; no "/ total"
});

test("buildAccountPageEmbed: can hide per-character gold lines for filtered raid view", () => {
  const char = makeChar("Filtered", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const fakeRaid = {
    raidName: "Serca Hard",
    raidKey: "serca",
    modeKey: "hard",
    completedGateKeys: ["G1", "G2"],
    allGateKeys: ["G1", "G2"],
    isCompleted: true,
    earnedGold: 44000,
    totalGold: 44000,
  };
  const getRaidsFor = () => [fakeRaid];

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 1, partial: 0, total: 1 }, characters: 1 },
    getRaidsFor,
    null,
    { showCharacterGold: false }
  );
  const charField = embed.toJSON().fields.find((f) => /Filtered/.test(f.name));

  assert.match(charField.value, /Serca Hard/);
  assert.doesNotMatch(charField.value, /💰/);
  assert.doesNotMatch(charField.value, /44,000G/);
});

test("buildAccountPageEmbed: per-character field omits the gold body line for non-earners (header 💰 absence is the signal)", () => {
  // Non-earner card: no 💰 anywhere in the body. Header marker is the
  // sole indicator (absence = not earning). A duplicate body line must
  // not return.
  const char = makeChar("Passive", 1730, { isGoldEarner: false });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const fakeRaid = {
    raidName: "Kazeros Hard",
    completedGateKeys: [],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    earnedGold: 0,
    totalGold: 52000,
  };
  const getRaidsFor = () => [fakeRaid];

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 1 }, characters: 1 },
    getRaidsFor
  );
  const charField = embed.toJSON().fields.find((f) => /Passive/.test(f.name));
  // Header MUST NOT carry the 💰 suffix.
  assert.doesNotMatch(charField.name, /💰/);
  // Body MUST NOT carry any 💰 line.
  assert.doesNotMatch(charField.value, /💰/);
});

test("buildAccountPageEmbed: per-character header omits 💰 because the body is the sole indicator", () => {
  // The body line `💰 earned / total G` conveys the state on every
  // gold-earner card, so a second marker in the header is visual
  // duplication.
  const char = makeChar("Earner", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const fakeRaid = {
    raidName: "Kazeros Hard",
    completedGateKeys: [],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    earnedGold: 0,
    totalGold: 52000,
  };
  const getRaidsFor = () => [fakeRaid];

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 1 }, characters: 1 },
    getRaidsFor
  );
  const charField = embed.toJSON().fields.find((f) => /Earner/.test(f.name));
  // Header is just `<class-icon> Name · iLvl`, no 💰 suffix.
  assert.doesNotMatch(charField.name, /💰/);
  // Body MUST still carry the 💰 line for an earner with eligible raids (even at
  // 0 earned); earned-only format now, no "/ total".
  assert.match(charField.value, /💰 0G/);
  assert.doesNotMatch(charField.value, /52,000G/);
});

test("buildAccountPageEmbed: real 1710 gold-earner with no clears still shows 0G", () => {
  const char = makeChar("Qiaoli", 1710, { isGoldEarner: true, horizonModeKey: "normal" });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };

  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 3 }, characters: 1 },
    getStatusRaidsForCharacter,
    null,
    { getProgressRaidsFor: (character) => getStatusRaidsForCharacter(character).filter(isCountedRaidProgress) }
  );
  const charField = embed.toJSON().fields.find((f) => /Qiaoli/.test(f.name));
  assert.ok(charField, "char field should be present");
  assert.match(charField.value, /Horizon/);
  assert.match(charField.value, /💰 0G/);
});

test("buildAccountPageEmbed: per-character bound gold renders inline after the earned gold", () => {
  const char = makeChar("Bound", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  // Horizon Level 2 cleared: earned 40,000 and all of it is character-bound.
  const fakeRaid = {
    raidName: "Horizon Level 2",
    raidKey: "horizon",
    modeKey: "hard",
    completedGateKeys: ["G1", "G2"],
    allGateKeys: ["G1", "G2"],
    isCompleted: true,
    earnedGold: 40000,
    totalGold: 40000,
    goldBound: true,
  };
  const getRaidsFor = () => [fakeRaid];
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 1, partial: 0, total: 1 }, characters: 1 },
    getRaidsFor
  );
  const charField = embed.toJSON().fields.find((f) => /Bound/.test(f.name));
  // Disjoint buckets: 💰 = tradeable (unbound), 🔒 = bound. This char's only
  // earnings are a fully-bound raid, so the tradeable bucket is 0 and all
  // 40,000 sits in the bound bucket - the two no longer overlap.
  assert.match(charField.value, /💰 0G · 🔒 \*\*40,000G\*\*/);
  assert.doesNotMatch(charField.value, /khóa/);
});

test("buildAccountPageEmbed: shows '/raid-gold-earner' hint when account has at least one eligible non-earner char", () => {
  // Mixed account: 1 earner, 1 non-earner. The non-earner is a candidate
  // the user might want to flip - hint stays visible to advertise the
  // command.
  const earner = makeChar("Earner", 1730, { isGoldEarner: true });
  const passive = makeChar("Passive", 1730, { isGoldEarner: false });
  const account = { accountName: "Alpha", characters: [earner, passive], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 2 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  assert.match(desc, /\/raid-gold-earner/);
});

test("buildAccountPageEmbed: can suppress the gold-earner hint for raid-check", () => {
  const char = makeChar("Candidate", 1730, { isGoldEarner: false });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 3 }, characters: 1 },
    getStatusRaidsForCharacter,
    null,
    { showGoldEarnerHint: false }
  );

  assert.doesNotMatch(embed.toJSON().description || "", /\/raid-gold-earner/);
});

test("buildAccountPageEmbed: omits '/raid-gold-earner' hint when every eligible char is already a gold-earner (no decision left)", () => {
  // Cap-reached-or-below state: every eligible char in the account is
  // marked. Nothing for the user to flip via the picker, so the hint is
  // redundant. Covers both "5 chars all earner" (sub-cap) and "6 chars all
  // earner" (at cap).
  const a = makeChar("A", 1730, { isGoldEarner: true });
  const b = makeChar("B", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [a, b], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 2 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  assert.doesNotMatch(desc, /\/raid-gold-earner/);
});

test("buildAccountPageEmbed: omits '/raid-gold-earner' hint when non-earner chars are all sub-iLvl (cant earn anyway)", () => {
  // 1 earner at 1730 + 1 sub-1700 alt that's a non-earner. The alt has
  // zero eligible raids so it can't earn gold regardless of the flag -
  // doesn't count toward "decision pending". Hint should stay hidden.
  const earner = makeChar("Earner", 1730, { isGoldEarner: true });
  const baby = makeChar("Sub", 1500, { isGoldEarner: false });
  const account = { accountName: "Alpha", characters: [earner, baby], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 2 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  assert.doesNotMatch(desc, /\/raid-gold-earner/);
});

test("buildAccountPageEmbed: omits '/raid-gold-earner' hint on empty roster (no chars to mark)", () => {
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 0 },
    NOOP_GET_RAIDS_FOR
  );
  const desc = embed.toJSON().description || "";
  assert.doesNotMatch(desc, /\/raid-gold-earner/);
});

test("buildAccountPageEmbed: per-character field omits the gold line when char has no eligible raids", () => {
  // Char too low iLvl for any raid → "🔒 Not eligible yet" notice;
  // a "💰 0G / 0G" line would duplicate the ineligible state.
  const char = makeChar("LowGear", 1500, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 0 }, characters: 1 },
    NOOP_GET_RAIDS_FOR
  );
  const charField = embed.toJSON().fields.find((f) => /LowGear/.test(f.name));
  assert.ok(charField, "low-gear char field should still render");
  assert.match(charField.value, /Chưa đủ điều kiện/);
  assert.doesNotMatch(charField.value, /💰/);
});

test("buildAccountPageEmbed: appends the current-roster gold rollup when it has gold-earners", () => {
  const char = makeChar("Earner", 1730, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 3 }, characters: 1 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  // 1730 gold-earner has 4 eligible raids, but only 3 raid-gold slots.
  assert.match(desc, /💰 Roster:/);
  assert.match(desc, /130,000G/);
});

test("buildAccountPageEmbed: per-account rollup shows reduced-normal bound total", () => {
  const char = makeChar("NormalGold", 1710, { isGoldEarner: true });
  const account = { accountName: "Alpha", characters: [char], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 3 }, characters: 1 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  assert.match(desc, /💰 Roster:/);
  // Disjoint: 💰 shows the tradeable (unbound) half, 🔒 the bound half. The
  // three reduced-normal raids split 91,000 total into 45,500 / 45,500, so
  // the 💰 number is now 45,500 (the tradeable bucket), not the 91,000 grand
  // total it used to overlap with the bound figure.
  assert.match(desc, /💰 Roster: \*\*0G\*\* \/ \*\*45,500G\*\*/);
  assert.match(desc, /🔒 \*\*0G \/ 45,500G\*\*/);
  assert.doesNotMatch(desc, /khóa/);
  assert.doesNotMatch(desc, /91,000G/);
});

test("buildAccountPageEmbed: omits per-account rollup when account has no gold-earners", () => {
  // All-passives account: rollup line would read '0G / 0G' which is
  // misleading. It is suppressed entirely.
  const char = makeChar("Alt", 1730, { isGoldEarner: false });
  const account = { accountName: "AltsOnly", characters: [char], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 0, total: 3 }, characters: 1 },
    getStatusRaidsForCharacter
  );
  const desc = embed.toJSON().description || "";
  assert.doesNotMatch(desc, /💰 Roster:/);
});

test("buildAccountPageEmbed: cross-account 🌐 gold line shows the tradeable bucket across every roster when paginating", () => {
  // The Roster line below shows the current page's roster only; the 🌐 line
  // is the cross-roster aggregate.
  // The 💰 figure is the tradeable (unbound) bucket; an all-unbound
  // roster has no bound tail.
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    3,
    {
      progress: { completed: 5, partial: 1, total: 8 },
      characters: 12,
      solo: 6,
      soloProgress: { completed: 4, total: 6 },
      gold: { earned: 50000, total: 200000, earnedUnbound: 50000, totalUnbound: 200000, earnedBound: 0, totalBound: 0 },
    },
    NOOP_GET_RAIDS_FOR
  );
  const desc = embed.toJSON().description || "";
  assert.match(desc, /🌐 Rosters:/);
  assert.match(desc, /5\/8/);
  assert.match(desc, /4\/6\*\* solo raid/);
  assert.doesNotMatch(desc, /raid done|solo raid done/);
  // 🌐 line carries the tradeable (unbound) gold in bold; no bound tail here.
  assert.match(desc, /💰 Total: \*\*50,000G \/ 200,000G\*\*/);
});

test("buildAccountPageEmbed: cross-account 🌐 line omits gold tail when grand total is 0 (all-non-earner roster)", () => {
  // A roster with no gold earners should not
  // surface a '💰 0G / 0G' grand total because it could imply an invalid
  // gold-earner configuration. The tail is suppressed entirely.
  const account = { accountName: "Alpha", characters: [], lastRefreshedAt: 0 };
  const embed = buildAccountPageEmbed(
    account,
    0,
    3,
    {
      progress: { completed: 0, partial: 0, total: 0 },
      characters: 5,
      gold: { earned: 0, total: 0 },
    },
    NOOP_GET_RAIDS_FOR
  );
  const desc = embed.toJSON().description || "";
  assert.match(desc, /🌐 Rosters:/);
  assert.doesNotMatch(desc, /All accounts.*💰/);
});

test("raid-status task view uses unique custom ids for shared and side task dropdowns", () => {
  const accounts = [
    {
      accountName: "Qilynn",
      sharedTasks: [
        {
          taskId: "shared-1",
          name: "Solo shop",
          reset: "weekly",
          completed: false,
        },
      ],
      characters: [
        {
          name: "Qilynn",
          class: "Artist",
          itemLevel: 1745,
          sideTasks: [
            {
              taskId: "side-1",
              name: "Paradise",
              reset: "weekly",
              completed: false,
            },
          ],
        },
      ],
    },
  ];
  const taskUi = createRaidStatusTaskUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "task",
    getTaskCharFilter: () => undefined,
  });

  const rows = [
    taskUi.buildSharedTaskToggleRow(false),
    taskUi.buildTaskCharFilterRow(false),
    taskUi.buildTaskToggleRow(false),
  ].filter(Boolean);
  const customIds = rows.map((row) => row.toJSON().components[0].custom_id);

  assert.deepEqual(customIds, [
    "status-task:shared-toggle",
    "status-task:char-filter",
    "status-task:toggle",
  ]);
  assert.equal(new Set(customIds).size, customIds.length);
});

test("raid-status view-only shares render the task toggles disabled, like the gold toggles", () => {
  const sharedFrom = { ownerDiscordId: "owner-1", ownerLabel: "Mira", accessLevel: "view" };
  const accounts = [
    {
      accountName: "Qilynn",
      _sharedFrom: sharedFrom,
      sharedTasks: [
        { taskId: "shared-1", name: "Solo shop", reset: "weekly", completed: false },
      ],
      characters: [
        {
          name: "Qilynn",
          class: "Artist",
          itemLevel: 1745,
          sideTasks: [
            { taskId: "side-1", name: "Paradise", reset: "weekly", completed: false },
          ],
        },
      ],
    },
  ];
  const taskUi = createRaidStatusTaskUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "task",
    getTaskCharFilter: () => undefined,
  });
  const { buildComponents } = createRaidStatusComponentLayout({
    ActionRowBuilder,
    StringSelectMenuBuilder,
    truncateText,
    lang: "vi",
    buildPaginationRow: () => null,
    buildViewToggleRow: taskUi.buildViewToggleRow,
    buildSharedTaskToggleRow: taskUi.buildSharedTaskToggleRow,
    buildTaskCharFilterRow: taskUi.buildTaskCharFilterRow,
    buildTaskToggleRow: taskUi.buildTaskToggleRow,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getVisibleRosterCount: () => 1,
    getCurrentView: () => "task",
  });
  const disabledByCustomId = () => Object.fromEntries(
    buildComponents(false)
      .map((row) => row.toJSON().components[0])
      .map((select) => [select.custom_id, select.disabled === true])
  );

  // Picking the character to look at stays open; only the rows that write do not.
  assert.deepEqual(disabledByCustomId(), {
    "status-view:toggle": false,
    "status-task:shared-toggle": true,
    "status-task:char-filter": false,
    "status-task:toggle": true,
  });

  sharedFrom.accessLevel = "edit";
  assert.deepEqual(disabledByCustomId(), {
    "status-view:toggle": false,
    "status-task:shared-toggle": false,
    "status-task:char-filter": false,
    "status-task:toggle": false,
  });
});

const TASK_UI_NOW = Date.UTC(2026, 3, 22, 12, 0, 0, 0);
const TASK_UI_DAILY_START = dailyResetStartMs(TASK_UI_NOW);
const TASK_UI_WEEKLY_START = weeklyResetStartMs(TASK_UI_NOW);
const TASK_UI_DAY_MS = 24 * 60 * 60 * 1000;

function createStaleTaskUi({ accounts, taskCharFilter, lang = "en" }) {
  return createRaidStatusTaskUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    lang,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "task",
    getTaskCharFilter: () => taskCharFilter,
  });
}

function sideTaskCharacter(name, tasks) {
  return { ...makeChar(name, 1700), sideTasks: tasks };
}

function optionLabels(row) {
  return row.toJSON().components[0].options.map((option) => option.label);
}

test("raid-status bulk task toggle counts a completion from an earlier cycle as not done", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: TASK_UI_NOW });
  const accounts = [
    {
      accountName: "Alpha",
      characters: [
        sideTaskCharacter("Aki", [
          { taskId: "a1", name: "Una", reset: "daily", completed: true, lastResetAt: TASK_UI_DAILY_START - TASK_UI_DAY_MS },
        ]),
        sideTaskCharacter("Bea", [
          { taskId: "b1", name: "Una", reset: "daily", completed: true, lastResetAt: TASK_UI_DAILY_START },
        ]),
      ],
    },
  ];
  const taskUi = createStaleTaskUi({ accounts, taskCharFilter: "__ALL_CHARS__" });

  assert.deepEqual(optionLabels(taskUi.buildTaskToggleRow(false)), [
    `${UI.icons.pending} Una · daily (1/2)`,
  ]);
});

test("raid-status task character filter counts a completion from an earlier cycle as not done", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: TASK_UI_NOW });
  const accounts = [
    {
      accountName: "Alpha",
      characters: [
        sideTaskCharacter("Aki", [
          { taskId: "a1", name: "Una", reset: "daily", completed: true, lastResetAt: TASK_UI_DAILY_START - TASK_UI_DAY_MS },
          { taskId: "a2", name: "Chaos", reset: "weekly", completed: true, lastResetAt: TASK_UI_WEEKLY_START },
        ]),
        sideTaskCharacter("Bea", [
          { taskId: "b1", name: "Una", reset: "daily", completed: false },
        ]),
      ],
    },
  ];
  const taskUi = createStaleTaskUi({ accounts, taskCharFilter: undefined });

  assert.deepEqual(optionLabels(taskUi.buildTaskCharFilterRow(false)), [
    "🌐 All characters · 1/3",
    `Aki · 1700 · 1/2`,
    `Bea · 1700 · 0/1`,
  ]);
});

test("raid-status character task toggle marks a completion from an earlier cycle as pending", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: TASK_UI_NOW });
  const accounts = [
    {
      accountName: "Alpha",
      characters: [
        sideTaskCharacter("Aki", [
          { taskId: "a1", name: "Stale", reset: "daily", completed: true, lastResetAt: TASK_UI_DAILY_START - TASK_UI_DAY_MS },
          { taskId: "a2", name: "Fresh", reset: "daily", completed: true, lastResetAt: TASK_UI_DAILY_START },
        ]),
      ],
    },
  ];
  const taskUi = createStaleTaskUi({ accounts, taskCharFilter: "Aki" });

  assert.deepEqual(optionLabels(taskUi.buildTaskToggleRow(false)), [
    `${UI.icons.pending} Stale · daily`,
    `${UI.icons.done} Fresh · daily`,
  ]);
});

test("raid-status shared task toggle marks a completion from an earlier cycle as pending", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: TASK_UI_NOW });
  const accounts = [
    {
      accountName: "Alpha",
      sharedTasks: [
        { taskId: "s1", name: "Stale shop", reset: "weekly", completed: true, lastResetAt: TASK_UI_WEEKLY_START - 7 * TASK_UI_DAY_MS },
        { taskId: "s2", name: "Fresh shop", reset: "weekly", completed: true, lastResetAt: TASK_UI_WEEKLY_START },
      ],
      characters: [sideTaskCharacter("Aki", [])],
    },
  ];
  const taskUi = createStaleTaskUi({ accounts, taskCharFilter: undefined });

  const labels = optionLabels(taskUi.buildSharedTaskToggleRow(false));
  assert.match(labels[0], new RegExp("^" + UI.icons.pending + " Stale shop"));
  assert.match(labels[1], new RegExp("^" + UI.icons.done + " Fresh shop"));
});

test("raid-status view toggle includes the received-gold screen", () => {
  const taskUi = createRaidStatusTaskUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    getAccounts: () => [],
    getCurrentPage: () => 0,
    getCurrentView: () => "gold",
    getTaskCharFilter: () => undefined,
  });

  const options = taskUi.buildViewToggleRow(false).toJSON().components[0].options;
  assert.deepEqual(options.map((option) => option.value), ["raid", "task", "gold", "sync"]);
  assert.equal(options.find((option) => option.value === "gold").default, true);
});

test("raid-status gold view renders auto-bound status and setup dropdowns", () => {
  const char = {
    ...makeChar("Goldie", 1730, { isGoldEarner: true }),
    assignedRaids: {
      armoche: {},
      kazeros: {},
      serca: {},
      horizon: {
        modeKey: "hard",
        G1: { difficulty: "Hard", completedDate: 100 },
        G2: { difficulty: "Hard", completedDate: 100 },
      },
    },
  };
  const accounts = [{ accountName: "Alpha", characters: [char], lastRefreshedAt: 0 }];
  const goldUi = createRaidStatusGoldUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatGold,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getGoldCharSelection: () => undefined,
    getRaidsFor: getStatusRaidsForCharacter,
    lang: "vi",
  });

  const embedJson = goldUi.buildGoldViewEmbed(accounts[0]).toJSON();
  assert.match(embedJson.title, /Gold & độ khó/);
  const goldField = embedJson.fields.find((field) => /Goldie/.test(field.name));
  assert.ok(goldField, "gold character field should render");
  assert.match(goldField.name, /Goldie\s*\u00B7\s*1730\s*\u00B7\s*3\/3/);
  assert.doesNotMatch(goldField.value, /\b3\/3\b/);
  assert.match(goldField.value, /Act 4 Hard - 38,000G/);
  assert.doesNotMatch(goldField.value, /0G\s*\/\s*\d/);
  assert.doesNotMatch(goldField.value, /38,000G\s*\/\s*38,000G/);
  assert.ok(
    goldField.value.includes(`Horizon Level 2 - ${translate("raid-status.goldView.autoBound", "vi")}`),
    goldField.value,
  );
  assert.doesNotMatch(goldField.value, /gold bound/);
  assert.doesNotMatch(goldField.value, /auto bỏ qua vì/i);

  const rows = [
    goldUi.buildGoldCharsRow(false),
    goldUi.buildGoldReceiveRow(false),
  ].filter(Boolean);
  assert.deepEqual(
    rows.map((row) => row.toJSON().components[0].custom_id),
    ["status-gold:chars", "status-gold:receive"],
  );
  const receiveOptions = rows[1].toJSON().components[0].options;
  assert.equal(receiveOptions.length, 5, "four raids plus the auto option");
  const autoBoundStatus = translate("raid-status.goldView.toggleAutoBound", "vi");
  assert.ok(receiveOptions.some((option) => option.description.startsWith(`${autoBoundStatus} · `)));
});

test("raid-status gold view renders forced bound gold as a normal gold line with a lock before the amount", () => {
  const char = {
    ...makeChar("LockedGold", 1700, { isGoldEarner: true }),
    assignedRaids: {
      armoche: {},
      horizon: {
        goldOverride: "include",
        modeKey: "normal",
        G1: { difficulty: "Level 1", completedDate: 100 },
        G2: { difficulty: "Level 1", completedDate: 100 },
      },
    },
  };
  const accounts = [{ accountName: "Alpha", characters: [char], lastRefreshedAt: 0 }];
  const goldUi = createRaidStatusGoldUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatGold,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getGoldCharSelection: () => undefined,
    getRaidsFor: getStatusRaidsForCharacter,
    lang: "vi",
  });

  const embedJson = goldUi.buildGoldViewEmbed(accounts[0]).toJSON();
  const goldField = embedJson.fields.find((field) => /LockedGold/.test(field.name));
  // Forced bound gold reads like any receiving line (💰 #slot label - amount),
  // with the lock moved to right before the amount to flag the bound gold.
  assert.match(goldField.value, new RegExp(`💰 #1 Horizon Level 1 - ${UI.icons.lock} 30,000G`));
  // No leading lock and no leftover "forced on"/"locked" tag on the line.
  assert.doesNotMatch(goldField.value, new RegExp(`${UI.icons.lock} #1 Horizon Level 1`));
  assert.doesNotMatch(goldField.value, /ép nhận|locked/);
});

test("raid-status gold view: an excluded UNBOUND raid stays neutral (no lock)", () => {
  // Act 4 (unbound) is force-excluded so Horizon (bound) can take its slot.
  // The lock must NOT appear on the unbound excluded raid - 🔒 is reserved for
  // bound gold so it stays in sync with the raid view (which only locks bound).
  const char = {
    ...makeChar("MixGold", 1730, { isGoldEarner: true }),
    assignedRaids: {
      armoche: { goldOverride: "exclude", modeKey: "hard", G1: { difficulty: "Hard", completedDate: 100 }, G2: { difficulty: "Hard", completedDate: 100 } },
      kazeros: { modeKey: "hard" },
      serca: { modeKey: "hard" },
      horizon: { goldOverride: "include", modeKey: "hard" },
    },
  };
  const accounts = [{ accountName: "Alpha", characters: [char], lastRefreshedAt: 0 }];
  const goldUi = createRaidStatusGoldUi({
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    UI,
    getCharacterName,
    truncateText,
    formatGold,
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getGoldCharSelection: () => undefined,
    getRaidsFor: getStatusRaidsForCharacter,
    lang: "vi",
  });

  const goldField = goldUi.buildGoldViewEmbed(accounts[0]).toJSON().fields.find((f) => /MixGold/.test(f.name));
  const act4Line = goldField.value.split("\n").find((l) => /Act 4 Hard/.test(l));
  assert.match(act4Line, new RegExp(`^${UI.icons.pending} Act 4 Hard`));
  assert.doesNotMatch(act4Line, new RegExp(UI.icons.lock));
  // Horizon (bound, forced) still carries the lock before its amount.
  const horizonLine = goldField.value.split("\n").find((l) => /Horizon/.test(l));
  assert.match(horizonLine, new RegExp(UI.icons.lock));
});

test("buildAccountPageEmbed: a roster with every character flagged shows gold for the 6 the game pays", () => {
  const characters = Array.from({ length: 10 }, (_, index) =>
    makeChar(`Alt${index}`, 1760 - index, { isGoldEarner: true })
  );
  const account = { accountName: "Alpha", characters, lastRefreshedAt: 0 };
  const raid = {
    raidName: "Kazeros Hard",
    raidKey: "kazeros",
    modeKey: "hard",
    completedGateKeys: ["G1"],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    earnedGold: 17000,
    totalGold: 52000,
  };
  const embed = buildAccountPageEmbed(
    account,
    0,
    1,
    { progress: { completed: 0, partial: 10, total: 10 }, characters: 10 },
    () => [raid]
  );
  const json = embed.toJSON();
  const withGold = json.fields
    .filter((field) => /Alt\d/.test(field.value) || /Alt\d/.test(field.name))
    .filter((field) => /💰/.test(field.value))
    .flatMap((field) => field.value.split("\n").filter((line) => line.startsWith("💰")));
  assert.equal(withGold.length, 6);
  assert.match(json.description, /102,000G/);
});

test("raid-status task and gold embeds label a roster without an accountName from the locale", () => {
  const labels = { en: "Unnamed roster", vi: "Roster chưa đặt tên" };
  for (const [lang, label] of Object.entries(labels)) {
    const accounts = [{ accountName: "", characters: [makeChar("Nameless", 1700)], lastRefreshedAt: 0 }];
    const deps = {
      EmbedBuilder,
      ActionRowBuilder,
      StringSelectMenuBuilder,
      UI,
      getCharacterName,
      truncateText,
      getAccounts: () => accounts,
      getCurrentPage: () => 0,
      lang,
    };
    const taskUi = createRaidStatusTaskUi({
      ...deps,
      getCurrentView: () => "task",
      getTaskCharFilter: () => undefined,
    });
    const goldUi = createRaidStatusGoldUi({
      ...deps,
      formatGold,
      getGoldCharSelection: () => undefined,
      getRaidsFor: getStatusRaidsForCharacter,
    });

    const titleSuffix = new RegExp(` · ${label}$`);
    assert.match(taskUi.buildTaskViewEmbed(accounts[0]).toJSON().title, titleSuffix, `task embed (${lang})`);
    assert.match(goldUi.buildGoldViewEmbed(accounts[0]).toJSON().title, titleSuffix, `gold embed (${lang})`);
  }
});
