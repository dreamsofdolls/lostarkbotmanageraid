"use strict";

function createRaidStatusComponentLayout({
  ActionRowBuilder,
  StringSelectMenuBuilder,
  truncateText,
  lang,
  buildPaginationRow,
  buildViewToggleRow,
  buildSharedTaskToggleRow,
  buildTaskCharFilterRow,
  buildTaskToggleRow,
  buildGoldCharsRow,
  buildGoldEarnersButton,
  buildGoldEarnersRow,
  buildGoldModeRow,
  buildGoldReceiveRow,
  buildGoldResetButton,
  buildGoldSubViewButton = () => null,
  buildVisibilityCharsRow = () => null,
  buildVisibilityHideAllButton = () => null,
  buildVisibilityRaidsRow = () => null,
  buildVisibilityResetButton = () => null,
  buildSyncButton,
  buildSyncRow,
  buildLocalSyncNewButton,
  buildLocalSyncRefreshButton,
  buildRosterRefreshButton,
  buildSoloCompanionButton,
  buildRaidFilterRow,
  buildStatusRosterFilterRow,
  buildLocalSyncViewRows,
  getAccounts,
  getCurrentPage,
  getCurrentLocalPage = getCurrentPage,
  getVisibleRosterCount = () => getAccounts().length,
  getCurrentView,
  getGoldSubView = () => "gold",
  getStatusUserMeta,
  getRaidDropdownEntries,
  getTotalRaidPending,
  getTotalSoloPending,
  getFilterRaidId,
  getRosterFilterEntries,
  getSelectedRosterIndex,
  getBackgroundRefreshing,
}) {
  const getRowComponentCount = (row) => {
    if (Array.isArray(row?.components)) return row.components.length;
    if (Array.isArray(row?.data?.components)) return row.data.components.length;
    return 0;
  };

  // Discord rejects a row that mixes a select with buttons, and the Local
  // Sync view ends on its roster dropdown · a row that is not all buttons
  // counts as full no matter how few components it holds.
  const isButtonRow = (row) => {
    const components = row?.components || row?.data?.components || [];
    return components.every((component) => (component?.data?.type ?? component?.type) === 2);
  };

  const addButtonToBestRow = (rows, button) => {
    if (!button) return;
    const lastRow = rows[rows.length - 1];
    if (lastRow && isButtonRow(lastRow) && getRowComponentCount(lastRow) < 5) {
      lastRow.addComponents(button);
      return;
    }
    if (rows.length >= 5) return;
    rows.push(new ActionRowBuilder().addComponents(button));
  };

  const addPaginatedViewHeader = (rows, disabled) => {
    const visibleRosterCount = getVisibleRosterCount();
    if (visibleRosterCount > 1) {
      rows.push(
        buildPaginationRow(getCurrentLocalPage(), visibleRosterCount, disabled, {
          prevId: "status:prev",
          nextId: "status:next",
          lang,
        })
      );
    }
    rows.push(buildViewToggleRow(disabled));
  };

  const addTaskViewRows = (rows, disabled) => {
    addPaginatedViewHeader(rows, disabled);
    const sharedFrom = getAccounts()[getCurrentPage()]?._sharedFrom;
    const taskToggleDisabled = disabled || (!!sharedFrom && sharedFrom.accessLevel !== "edit");
    const sharedTaskRow = buildSharedTaskToggleRow(taskToggleDisabled);
    const charFilterRow = buildTaskCharFilterRow(disabled);
    rows.push(...[sharedTaskRow, charFilterRow].filter(Boolean));
    rows.push(buildTaskToggleRow(taskToggleDisabled));
  };

  const addTopGoldButtons = (rows, buttons) => {
    const valid = buttons.filter(Boolean);
    if (valid.length === 0) return;
    const pageRow = rows.find(isButtonRow);
    const overflow = [];
    for (const button of valid) {
      if (pageRow && getRowComponentCount(pageRow) < 5) pageRow.addComponents(button);
      else overflow.push(button);
    }
    if (overflow.length > 0) {
      rows.unshift(new ActionRowBuilder().addComponents(...overflow.slice(0, 5)));
    }
  };

  const addGoldViewRows = (rows, disabled) => {
    const accounts = getAccounts();
    const currentPage = getCurrentPage();
    addPaginatedViewHeader(rows, disabled);
    const currentAccount = accounts[currentPage];
    const sharedFrom = currentAccount?._sharedFrom;
    const goldWriteDisabled = disabled || (!!sharedFrom && sharedFrom.accessLevel !== "edit");
    const subViewButton = buildGoldSubViewButton(disabled);

    if (getGoldSubView() === "earners") {
      addTopGoldButtons(rows, [subViewButton]);
      const earnersRow = buildGoldEarnersRow(goldWriteDisabled);
      if (earnersRow) rows.push(earnersRow);
      return;
    }

    if (getGoldSubView() === "visibility") {
      addTopGoldButtons(rows, [
        buildVisibilityResetButton(goldWriteDisabled),
        buildVisibilityHideAllButton(goldWriteDisabled),
        subViewButton,
      ]);
      const charsRow = buildVisibilityCharsRow(disabled);
      if (charsRow) rows.push(charsRow);
      const visibilityRow = buildVisibilityRaidsRow(goldWriteDisabled);
      if (visibilityRow && rows.length < 5) rows.push(visibilityRow);
      return;
    }

    // Four selects leave one row: the top buttons join the page buttons,
    // or take a row of their own on top when a single roster has none.
    addTopGoldButtons(rows, [
      buildGoldEarnersButton(disabled),
      buildGoldResetButton(goldWriteDisabled),
      subViewButton,
    ]);

    const charsRow = buildGoldCharsRow(disabled);
    if (charsRow) rows.push(charsRow);
    rows.push(buildGoldReceiveRow(goldWriteDisabled));
    const modeRow = buildGoldModeRow(goldWriteDisabled);
    if (modeRow && rows.length < 5) rows.push(modeRow);
  };

  // Local Sync view: actions first, view switcher last. The card's whole
  // job is "do the next thing with this preview", so apply/cancel/refresh
  // and the reader links sit directly under the text that describes them;
  // the dropdown is navigation and belongs at the bottom, out of the way.
  // Pagination and filters are omitted on purpose · a preview is
  // account-wide, so per-roster navigation would suggest a scope the
  // buttons do not have.
  const addSyncViewRows = (rows, disabled) => {
    for (const row of buildLocalSyncViewRows(disabled)) {
      if (rows.length >= 4) break; // leave the last slot for the view dropdown
      rows.push(row);
    }
    // Solo Local Reader rides along as the second way in. It only builds
    // for bible auto-sync users (see buildSoloCompanionButton), so for
    // full local-sync users nothing is added here.
    addButtonToBestRow(rows, buildSoloCompanionButton(disabled));
    rows.push(buildViewToggleRow(disabled));
  };

  // Returns the "leaves Discord" row for local-sync users, or null.
  // Callers push it AFTER the roster-refresh button has had its chance at
  // the navigation row · see buildComponents.
  //
  // Local-sync mode groups the controls by where they take you: paging,
  // progress refresh and roster refresh act inside Discord and share the
  // navigation row, while Open Local Reader and New link send you out to
  // the browser and get a row of their own. Bible mode is untouched; it
  // has only one sync button plus the Solo reader, which fit on one row.
  const addRaidViewNavigationRows = (rows, disabled, showSync, syncDisabled) => {
    const visibleRosterCount = getVisibleRosterCount();
    const statusUserMeta = getStatusUserMeta();
    const localSync = showSync && statusUserMeta.localSyncEnabled;
    const appendSoloCompanionButton = (row) => {
      const button = buildSoloCompanionButton(syncDisabled);
      if (button && getRowComponentCount(row) < 5) row.addComponents(button);
    };

    // The resume link only builds for a private reply (no cached URL on a
    // public one), while the new-link launcher is interaction-driven and
    // URL-less, so a public card keeps the row without exposing the token.
    const companionButtons = localSync
      ? [buildSyncButton(syncDisabled), buildLocalSyncNewButton(syncDisabled)].filter(Boolean)
      : [];
    const companionRow = companionButtons.length > 0
      ? new ActionRowBuilder().addComponents(...companionButtons)
      : null;

    const addInDiscordSyncButtons = (row) => {
      if (!showSync) return;
      if (localSync) {
        row.addComponents(buildLocalSyncRefreshButton(syncDisabled));
        return;
      }
      const btn = buildSyncButton(syncDisabled);
      if (btn) row.addComponents(btn);
      appendSoloCompanionButton(row);
    };

    if (visibleRosterCount > 1) {
      const paginationRow = buildPaginationRow(
        getCurrentLocalPage(),
        visibleRosterCount,
        disabled,
        {
          prevId: "status:prev",
          nextId: "status:next",
          lang,
        }
      );
      addInDiscordSyncButtons(paginationRow);
      rows.push(paginationRow);
      return companionRow;
    }

    if (localSync) {
      rows.push(new ActionRowBuilder().addComponents(buildLocalSyncRefreshButton(syncDisabled)));
      return companionRow;
    }
    if (showSync) {
      const row = buildSyncRow(syncDisabled);
      if (row) {
        appendSoloCompanionButton(row);
        rows.push(row);
      }
    }
    return null;
  };

  const addRosterRefreshRow = (rows, disabled, showRosterRefresh) => {
    if (!showRosterRefresh) return;
    addButtonToBestRow(rows, buildRosterRefreshButton(disabled));
  };

  const addRaidFilterRow = (rows, disabled) => {
    const raidDropdownEntries = getRaidDropdownEntries();
    if (raidDropdownEntries.length === 0) return;
    rows.push(buildRaidFilterRow({
      ActionRowBuilder,
      StringSelectMenuBuilder,
      truncateText,
      raidDropdownEntries,
      totalRaidPending: getTotalRaidPending(),
      totalSoloPending: getTotalSoloPending(),
      filterRaidId: getFilterRaidId(),
      disabled,
      lang,
    }));
  };

  const addRosterFilterRow = (rows, disabled) => {
    if (getAccounts().length <= 1 || rows.length >= 5) return;
    rows.push(buildStatusRosterFilterRow({
      ActionRowBuilder,
      StringSelectMenuBuilder,
      truncateText,
      rosterFilterEntries: getRosterFilterEntries(),
      selectedRosterIndex: getSelectedRosterIndex(),
      currentPageIndex: getCurrentPage(),
      // /raid-status always renders one paginated roster, so an "All"
      // option would claim a combined view that the card does not provide.
      includeAllOption: false,
      disabled,
      lang,
    }));
  };

  const specializedViewRowsByName = new Map([
    ["task", addTaskViewRows],
    ["gold", addGoldViewRows],
    ["sync", addSyncViewRows],
  ]);

  const buildComponents = (disabled) => {
    const rows = [];
    const accounts = getAccounts();
    const currentPage = getCurrentPage();
    // The last roster went away mid-session: the card is the no-roster
    // notice, which has no controls, as when /raid-status opens without one.
    if (accounts.length === 0) return rows;

    const specializedViewRows = specializedViewRowsByName.get(getCurrentView());
    if (specializedViewRows) {
      specializedViewRows(rows, disabled);
      return rows;
    }

    const currentAccount = accounts[currentPage];
    const sharedFrom = currentAccount?._sharedFrom;
    const currentPageIsShared = !!sharedFrom;
    const showRosterRefresh =
      !!currentAccount?.accountName &&
      (!sharedFrom || sharedFrom.accessLevel === "edit");
    const statusUserMeta = getStatusUserMeta();
    const anySyncMode = statusUserMeta.autoManageEnabled || statusUserMeta.localSyncEnabled;
    const showSync = anySyncMode && !currentPageIsShared;
    const refreshDisabled = disabled || getBackgroundRefreshing();

    const companionRow = addRaidViewNavigationRows(rows, disabled, showSync, refreshDisabled);
    // Roster refresh goes first so it lands on the navigation row it
    // belongs to · pushing the web row before this would capture it.
    addRosterRefreshRow(rows, refreshDisabled, showRosterRefresh);
    if (companionRow && rows.length < 5) rows.push(companionRow);
    rows.push(buildViewToggleRow(disabled));
    addRosterFilterRow(rows, disabled);
    addRaidFilterRow(rows, disabled);
    return rows;
  };

  return {
    buildComponents,
  };
}

module.exports = {
  createRaidStatusComponentLayout,
};
