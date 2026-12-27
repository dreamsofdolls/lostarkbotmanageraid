"use strict";

const {
  getRaidFilterKey,
  isCountedRaidFilterProgress,
  summarizeSoloRaidProgress,
} = require("../raid-filter");
const {
  isGoldReceivingRaid,
  isRaidVisibleInStatus,
} = require("../../../utils/raid/common/character");

function createRaidStatusRenderPayload({
  getAccounts,
  getCurrentPage,
  getCurrentLocalPage = getCurrentPage,
  getVisibleRosterCount = () => getAccounts().length,
  getCurrentView,
  getFilterRaidId,
  getStatusUserMeta,
  baseGetRaidsFor,
  totalCharacters,
  getTotalCharacters = () => totalCharacters,
  summarizeRaidProgress,
  summarizeGlobalGold,
  buildAccountPageEmbed,
  buildGoldViewEmbed,
  buildTaskViewEmbed,
  buildLocalSyncViewEmbeds = () => [],
  // The no-roster notice, for a session whose last roster went away (removed
  // or unshared) after it opened.
  buildEmptyRosterEmbed = null,
  lang,
}) {
  const globalTotalsCache = new WeakMap();
  const accountViewEmbedByName = new Map([
    ["task", buildTaskViewEmbed],
    ["gold", buildGoldViewEmbed],
  ]);

  const buildCurrentEmbed = () => {
    const accounts = getAccounts();
    const currentPage = getCurrentPage();
    const currentView = getCurrentView();
    const filterRaidId = getFilterRaidId();
    if (!accounts[currentPage] && buildEmptyRosterEmbed) return buildEmptyRosterEmbed();

    const accountViewEmbed = accountViewEmbedByName.get(currentView);
    if (accountViewEmbed) return accountViewEmbed(accounts[currentPage]);
    if (currentView === "sync") {
      // Falls through to the raid embed when the snapshot has not loaded
      // yet · the collector's "end" hook re-renders from here and must
      // never throw on a session that expired mid-fetch.
      const [syncEmbed] = buildLocalSyncViewEmbeds();
      if (syncEmbed) return syncEmbed;
    }

    // Totals, gold summaries and character fields reuse the same filtered rows.
    // Keep this cache within one render so later edits always see fresh state.
    const raidViews = new Map();
    const getRaidView = (character) => {
      if (raidViews.has(character)) return raidViews.get(character);
      const all = baseGetRaidsFor(character);
      const visible = all.filter(isRaidVisibleInStatus);
      const matching = filterRaidId
        ? visible.filter((raid) => getRaidFilterKey(raid) === filterRaidId)
        : visible;
      const view = {
        all,
        display: filterRaidId ? matching.filter(isGoldReceivingRaid) : visible,
        progress: matching.filter(isCountedRaidFilterProgress),
      };
      raidViews.set(character, view);
      return view;
    };
    const getDisplayRaidsFor = (character) => getRaidView(character).display;
    const getCountRaidsFor = (character) => getRaidView(character).progress;
    const getGoldRaidsFor = (character) => (
      filterRaidId ? getRaidView(character).display : getRaidView(character).all
    );

    let totalsByFilter = globalTotalsCache.get(accounts);
    if (!totalsByFilter) {
      totalsByFilter = new Map();
      globalTotalsCache.set(accounts, totalsByFilter);
    }
    const totalsKey = filterRaidId || null;
    let filteredTotals = totalsByFilter.get(totalsKey);
    if (!filteredTotals) {
      const filteredEntries = [];
      for (const account of accounts) {
        for (const character of account.characters || []) {
          filteredEntries.push(...getCountRaidsFor(character));
        }
      }
      const soloProgress = summarizeSoloRaidProgress(accounts, getDisplayRaidsFor);
      filteredTotals = {
        characters: getTotalCharacters(),
        progress: summarizeRaidProgress(filteredEntries),
        // Preserve the numeric total for existing consumers while exposing
        // completed/total to the headline renderer.
        solo: soloProgress.total,
        soloProgress,
        gold: summarizeGlobalGold(accounts, getGoldRaidsFor),
      };
      totalsByFilter.set(totalsKey, filteredTotals);
    }

    return buildAccountPageEmbed(
      accounts[currentPage],
      getCurrentLocalPage(),
      getVisibleRosterCount(),
      filteredTotals,
      getDisplayRaidsFor,
      getStatusUserMeta(),
      {
        hideIneligibleChars: !!filterRaidId,
        getProgressRaidsFor: getCountRaidsFor,
        getGoldRaidsFor,
        showCharacterGold: !filterRaidId,
        lang,
      }
    );
  };

  // Every embed the message shows · an applied sync card carries a party
  // embed under it, every other view is a single embed.
  const buildCurrentEmbeds = () => {
    if (getCurrentView() === "sync") {
      const syncEmbeds = buildLocalSyncViewEmbeds();
      if (syncEmbeds.length > 0) return syncEmbeds;
    }
    return [buildCurrentEmbed()];
  };

  const buildEmbedAndCanvas = async () => ({
    embeds: buildCurrentEmbeds(),
    files: [],
    attachments: [],
  });

  return {
    buildCurrentEmbed,
    buildCurrentEmbeds,
    buildEmbedAndCanvas,
  };
}

module.exports = {
  createRaidStatusRenderPayload,
};
