"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  FILTER_ALL_ROSTERS,
  buildRaidDropdownState,
  buildStatusRosterFilterEntries,
  buildStatusRosterFilterRow,
} = require("../bot/handlers/raid-status/raid-filter");
const { getStatusRaidsForCharacter } = require("../bot/utils/raid/common/character");
const {
  createRaidStatusComponentLayout,
} = require("../bot/handlers/raid-status/components/component-layout");
const {
  createRaidStatusRenderPayload,
} = require("../bot/handlers/raid-status/view/render-payload");
const { t } = require("../bot/services/i18n");

const {
  FakeActionRowBuilder,
  FakeSelectMenuBuilder,
} = require("./helpers/discord-fakes");

function account(accountName, raids) {
  return {
    accountName,
    characters: [{ raids }],
  };
}

test("raid-status roster entries separate display eligibility from progress counts", () => {
  const accounts = [
    account("Alpha", [
      { raidKey: "serca", modeKey: "hard", isCompleted: false },
      {
        raidKey: "serca",
        modeKey: "solo",
        isCompleted: true,
        goldReceives: true,
      },
      {
        raidKey: "belgardin",
        modeKey: "solo",
        isCompleted: false,
        goldReceives: true,
      },
    ]),
    account("Beta", [
      { raidKey: "belgardin", modeKey: "normal", isCompleted: true },
    ]),
  ];
  const getRaidsFor = (character) => character.raids;

  assert.deepEqual(
    buildStatusRosterFilterEntries({ accounts, getRaidsFor }).map(
      ({ pageIndex, pending, success, soloPending }) => ({
        pageIndex,
        pending,
        success,
        soloPending,
      })
    ),
    [
      { pageIndex: 0, pending: 1, success: 0, soloPending: 1 },
      { pageIndex: 1, pending: 0, success: 1, soloPending: 0 },
    ]
  );
  assert.deepEqual(
    buildStatusRosterFilterEntries({
      accounts,
      raidFilter: "serca:hard",
      getRaidsFor,
    }).map(({ pageIndex, pending, success, soloPending }) => ({
      pageIndex,
      pending,
      success,
      soloPending,
    })),
    [{ pageIndex: 0, pending: 1, success: 0, soloPending: 0 }]
  );
  assert.deepEqual(
    buildStatusRosterFilterEntries({
      accounts,
      raidFilter: "serca:solo",
      getRaidsFor,
    }).map(({ pageIndex, pending, success, soloPending, displayMatches }) => ({
      pageIndex,
      pending,
      success,
      soloPending,
      displayMatches,
    })),
    [{ pageIndex: 0, pending: 0, success: 0, soloPending: 0, displayMatches: 1 }]
  );
  assert.deepEqual(
    buildStatusRosterFilterEntries({
      accounts,
      raidFilter: "belgardin:solo",
      getRaidsFor,
    }).map(({ pageIndex, pending, soloPending, displayMatches }) => ({
      pageIndex,
      pending,
      soloPending,
      displayMatches,
    })),
    [{ pageIndex: 0, pending: 0, soloPending: 1, displayMatches: 1 }]
  );
});

test("raid-status roster entries leave a gold-locked Solo raid out of the solo count", () => {
  const accounts = [
    account("Alpha", [
      { raidKey: "serca", modeKey: "solo", isCompleted: false, goldReceives: true },
      { raidKey: "belgardin", modeKey: "solo", isCompleted: false, goldReceives: false },
    ]),
  ];

  assert.deepEqual(
    buildStatusRosterFilterEntries({ accounts, getRaidsFor: (character) => character.raids })
      .map(({ soloPending }) => soloPending),
    [1]
  );
});

test("raid-status Solo dropdown count equals the rosters it lists when a 1750 Serca Solo loses its gold slot", () => {
  const soloSerca = () => ({
    modeKey: "solo",
    G1: { difficulty: "Solo", completedDate: null },
    G2: { difficulty: "Solo", completedDate: null },
  });
  const low = { name: "Lowalt", class: "Berserker", itemLevel: 1710, assignedRaids: { serca: soloSerca() } };
  const high = {
    name: "Highalt",
    class: "Bard",
    itemLevel: 1750,
    assignedRaids: {
      serca: soloSerca(),
      horizon: { modeKey: "nightmare", goldOverride: "include" },
    },
  };
  const accounts = [
    { accountName: "Vencone", characters: [low] },
    { accountName: "Main", characters: [high] },
  ];
  const getRaidsFor = (character) => getStatusRaidsForCharacter(character);
  assert.equal(
    getRaidsFor(high).find((raid) => raid.raidKey === "serca").goldReceives,
    false,
    "precondition: the 1750 character's Serca Solo holds no gold slot"
  );

  const dropdown = buildRaidDropdownState(accounts, getRaidsFor).raidDropdownEntries
    .find((entry) => entry.key === "serca:solo");
  const rosterEntries = buildStatusRosterFilterEntries({ accounts, raidFilter: "serca:solo", getRaidsFor });

  assert.deepEqual(
    { dropdown: dropdown.pending, rosters: rosterEntries.map(({ accountName, soloPending }) => [accountName, soloPending]) },
    { dropdown: 1, rosters: [["Vencone", 1]] }
  );
});

test("raid-status selected raid filter excludes gold-locked raids from roster and character display", () => {
  const openRaid = {
    raidKey: "kazeros",
    modeKey: "hard",
    isCompleted: false,
    goldReceives: true,
  };
  const lockedRaid = {
    raidKey: "kazeros",
    modeKey: "hard",
    isCompleted: false,
    goldReceives: false,
  };
  const accounts = [
    account("Open", [openRaid]),
    account("Locked", [lockedRaid]),
  ];
  const getRaidsFor = (character) => character.raids;

  assert.deepEqual(
    buildStatusRosterFilterEntries({
      accounts,
      raidFilter: "kazeros:hard",
      getRaidsFor,
    }).map(({ pageIndex, accountName }) => ({ pageIndex, accountName })),
    [{ pageIndex: 0, accountName: "Open" }]
  );

  let displayedRaids = null;
  const lockedAccounts = [accounts[1]];
  const { buildCurrentEmbed } = createRaidStatusRenderPayload({
    discordId: "viewer",
    getAccounts: () => lockedAccounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    getFilterRaidId: () => "kazeros:hard",
    getStatusUserMeta: () => ({}),
    baseGetRaidsFor: getRaidsFor,
    totalCharacters: 1,
    summarizeRaidProgress: () => ({ completed: 0, partial: 0, total: 0 }),
    summarizeGlobalGold: () => ({ earned: 0, total: 0 }),
    buildAccountPageEmbed: (
      currentAccount,
      _pageIndex,
      _totalPages,
      _globalTotals,
      getDisplayRaidsFor
    ) => {
      displayedRaids = getDisplayRaidsFor(currentAccount.characters[0]);
      return {};
    },
    buildGoldViewEmbed: () => ({}),
    buildTaskViewEmbed: () => ({}),
    lang: "en",
  });

  buildCurrentEmbed();
  assert.deepEqual(displayedRaids, []);
});

test("raid-status Solo filter includes deferred Normal -> Solo characters without counting them", () => {
  const accounts = [account("Alpha", [{
    raidKey: "kazeros",
    modeKey: "normal",
    pendingModeKey: "solo",
    isCompleted: true,
    goldReceives: true,
  }])];
  const getRaidsFor = (character) => character.raids;

  assert.deepEqual(
    buildStatusRosterFilterEntries({
      accounts,
      raidFilter: "kazeros:solo",
      getRaidsFor,
    }).map(({ pageIndex, pending, success, soloPending, displayMatches }) => ({
      pageIndex,
      pending,
      success,
      soloPending,
      displayMatches,
    })),
    [{ pageIndex: 0, pending: 0, success: 0, soloPending: 0, displayMatches: 1 }],
  );
});

test("raid-status Solo render resolves the same deferred Normal -> Solo filter key", () => {
  const character = {
    raids: [{
      raidKey: "kazeros",
      modeKey: "normal",
      pendingModeKey: "solo",
      isCompleted: true,
      goldReceives: true,
    }],
  };
  const accounts = [{ accountName: "Alpha", characters: [character] }];
  let displayedRaids = null;
  let countedRaids = null;
  const { buildCurrentEmbed } = createRaidStatusRenderPayload({
    discordId: "viewer",
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    getFilterRaidId: () => "kazeros:solo",
    getStatusUserMeta: () => ({}),
    baseGetRaidsFor: (target) => target.raids,
    totalCharacters: 1,
    summarizeRaidProgress: () => ({ completed: 0, partial: 0, total: 0 }),
    summarizeGlobalGold: () => ({ earned: 0, total: 0 }),
    buildAccountPageEmbed: (accountValue, pageIndex, totalPages, totals, getRaidsFor, meta, options) => {
      displayedRaids = getRaidsFor(character);
      countedRaids = options.getProgressRaidsFor(character);
      return {};
    },
    buildGoldViewEmbed: () => ({}),
    buildTaskViewEmbed: () => ({}),
    lang: "en",
  });

  buildCurrentEmbed();
  assert.equal(displayedRaids.length, 1);
  assert.equal(displayedRaids[0].pendingModeKey, "solo");
  assert.deepEqual(countedRaids, []);
});

test("raid-status roster dropdown uses folder icons and selects the paginated roster", () => {
  const row = buildStatusRosterFilterRow({
    ActionRowBuilder: FakeActionRowBuilder,
    StringSelectMenuBuilder: FakeSelectMenuBuilder,
    truncateText: (value, limit) => String(value).slice(0, limit),
    rosterFilterEntries: [
      { pageIndex: 0, accountName: "Alpha", pending: 2, success: 1, soloPending: 3 },
      { pageIndex: 3, accountName: "Gamma", pending: 0, success: 4, soloPending: 1 },
    ],
    selectedRosterIndex: 3,
    currentPageIndex: 3,
    includeAllOption: false,
    disabled: false,
    lang: "vi",
  });

  const menu = row.components[0].data;
  assert.equal(menu.customId, "status-filter:roster");
  assert.equal(menu.placeholder, "Lọc theo roster...");
  assert.equal(menu.disabled, false);
  assert.deepEqual(menu.options.map((option) => option.value), [
    "0",
    "3",
  ]);
  assert.equal(menu.options[0].emoji, "📁");
  assert.equal(menu.options[0].label, "Alpha (Còn 2 raid · 3 solo)");
  assert.equal(menu.options[1].label, "Gamma (Còn 0 raid · 1 solo)");
  assert.equal(menu.options[1].default, true);
  assert.equal(t("raid-status.filter.rosterPlaceholder", "jp"), "ロスターで絞り込む...");
});

test("raid-status layout paginates the visible roster list and mirrors its selection", () => {
  let paginationArgs = null;
  const entries = [
    { pageIndex: 0, accountName: "Alpha", pending: 1, success: 0, soloPending: 2 },
    { pageIndex: 2, accountName: "Gamma", pending: 0, success: 1, soloPending: 0 },
  ];
  const makeRow = () => new FakeActionRowBuilder().addComponents({ data: {} });
  const { buildComponents } = createRaidStatusComponentLayout({
    ActionRowBuilder: FakeActionRowBuilder,
    StringSelectMenuBuilder: FakeSelectMenuBuilder,
    truncateText: (value, limit) => String(value).slice(0, limit),
    lang: "en",
    buildPaginationRow: (currentPage, totalPages) => {
      paginationArgs = { currentPage, totalPages };
      return makeRow();
    },
    buildViewToggleRow: makeRow,
    buildRosterRefreshButton: () => null,
    buildRaidFilterRow: makeRow,
    buildStatusRosterFilterRow,
    getAccounts: () => [
      { accountName: "Alpha" },
      { accountName: "Beta" },
      { accountName: "Gamma" },
    ],
    getCurrentPage: () => 2,
    getCurrentLocalPage: () => 1,
    getVisibleRosterCount: () => 2,
    getCurrentView: () => "raid",
    getStatusUserMeta: () => ({}),
    getRaidDropdownEntries: () => [{ key: "serca:hard" }],
    getTotalRaidPending: () => 1,
    getTotalSoloPending: () => 0,
    getFilterRaidId: () => "serca:hard",
    getRosterFilterEntries: () => entries,
    getSelectedRosterIndex: () => 2,
    getBackgroundRefreshing: () => false,
  });

  const rows = buildComponents(false);
  const rosterMenu = rows
    .map((row) => row.components[0]?.data)
    .find((data) => data?.customId === "status-filter:roster");

  assert.deepEqual(paginationArgs, { currentPage: 1, totalPages: 2 });
  assert.ok(rosterMenu, "expected the roster dropdown in raid view");
  assert.equal(rosterMenu.options.some((option) => option.value === FILTER_ALL_ROSTERS), false);
  assert.equal(rosterMenu.options.find((option) => option.value === "2").default, true);
  assert.ok(rows.length <= 5);
});

test("raid-status raid embed footer uses filtered roster pagination", () => {
  const accounts = [
    account("Alpha", []),
    account("Beta", []),
    account("Gamma", []),
  ];
  let renderedPage = null;
  const { buildCurrentEmbed } = createRaidStatusRenderPayload({
    discordId: "viewer",
    getAccounts: () => accounts,
    getCurrentPage: () => 2,
    getCurrentLocalPage: () => 1,
    getVisibleRosterCount: () => 2,
    getCurrentView: () => "raid",
    getFilterRaidId: () => null,
    getStatusUserMeta: () => ({}),
    baseGetRaidsFor: () => [],
    totalCharacters: 0,
    summarizeRaidProgress: () => ({ completed: 0, partial: 0, total: 0 }),
    summarizeGlobalGold: () => ({ earned: 0, total: 0 }),
    buildAccountPageEmbed: (currentAccount, pageIndex, totalPages) => {
      renderedPage = {
        accountName: currentAccount.accountName,
        pageIndex,
        totalPages,
      };
      return {};
    },
    buildGoldViewEmbed: () => ({}),
    buildTaskViewEmbed: () => ({}),
    lang: "en",
  });

  buildCurrentEmbed();
  assert.deepEqual(renderedPage, {
    accountName: "Gamma",
    pageIndex: 1,
    totalPages: 2,
  });
});

test("raid-status Solo filter renders its detail while progress totals stay zero", () => {
  const soloRaid = {
    raidKey: "serca",
    modeKey: "solo",
    raidName: "Serca Solo",
    completedGateKeys: [],
    allGateKeys: ["G1", "G2"],
    isCompleted: false,
    goldReceives: true,
  };
  const accounts = [account("Solo", [soloRaid])];
  let captured = null;
  const { buildCurrentEmbed } = createRaidStatusRenderPayload({
    discordId: "viewer",
    getAccounts: () => accounts,
    getCurrentPage: () => 0,
    getCurrentLocalPage: () => 0,
    getVisibleRosterCount: () => 1,
    getCurrentView: () => "raid",
    getFilterRaidId: () => "serca:solo",
    getStatusUserMeta: () => ({}),
    baseGetRaidsFor: (character) => character.raids || [],
    totalCharacters: 1,
    summarizeRaidProgress: (raids) => ({
      completed: raids.filter((raid) => raid.isCompleted).length,
      partial: 0,
      total: raids.length,
    }),
    summarizeGlobalGold: () => ({ earned: 0, total: 0 }),
    buildAccountPageEmbed: (
      currentAccount,
      _pageIndex,
      _totalPages,
      globalTotals,
      getDisplayRaidsFor,
      _userMeta,
      options,
    ) => {
      const character = currentAccount.characters[0];
      captured = {
        globalProgress: globalTotals.progress,
        displayed: getDisplayRaidsFor(character),
        counted: options.getProgressRaidsFor(character),
      };
      return {};
    },
    buildGoldViewEmbed: () => ({}),
    buildTaskViewEmbed: () => ({}),
    lang: "en",
  });

  buildCurrentEmbed();

  assert.equal(captured.globalProgress.total, 0);
  assert.deepEqual(captured.counted, []);
  assert.deepEqual(captured.displayed, [soloRaid]);
});
