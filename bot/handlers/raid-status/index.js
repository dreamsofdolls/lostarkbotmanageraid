/**
 * handlers/raid-status/index.js
 * Compose root for /raid-status. Wires the view layer + task UI +
 * sync (auto-manage piggyback + fresh-roster refresh) + filter into
 * one handler bag dispatched from commands.js.
 */

const { createRaidStatusView } = require("./view/view");
const { createRaidStatusTaskUi } = require("./task/task-ui");
const { createRaidStatusGoldUi } = require("./gold/gold-ui");
const { createRaidStatusSync } = require("./sync/sync");
const { createRaidStatusComponentLayout } = require("./components/component-layout");
const { createRaidStatusRenderPayload } = require("./view/render-payload");
const { createStatusRedraw } = require("./view/redraw");
const {
  buildRaidDropdownState,
  buildRaidFilterRow,
  buildStatusRosterFilterEntries,
  buildStatusRosterFilterRow,
} = require("./raid-filter");
const {
  NoticeKind,
  buildNoRosterNotice,
  buildNoticeEmbed,
} = require("../../utils/raid/common/shared");
const { t } = require("../../services/i18n");
const {
  buildMergedAccounts,
} = require("./view/accounts");
const {
  createRaidStatusSyncControls,
} = require("./sync/sync-controls");
const {
  buildLocalSyncViewEmbeds,
  buildLocalSyncViewRows,
  loadLocalSyncSnapshot,
  runLocalSyncViewAction,
} = require("./sync/local-sync-view");
const {
  createStatusComponentRouteHandlers,
} = require("./components/component-handlers");
const {
  createStatusViewerStateLoader,
  probeLocalSyncModeWithBudget,
} = require("./state/viewer-state");
const {
  attachRaidStatusComponentCollector,
} = require("./components/component-collector");
const {
  createRaidStatusComponentSession,
  createRaidStatusSessionState,
} = require("./state/session-state");
const {
  markRaidStatusOpenedDay,
} = require("../../services/auto-manage/runtime/support/daily-backfill");
const {
  STATUS_OPEN_RENDER_LABEL,
  SYNC_COMPLETED_RENDER_LABEL,
  createRaidStatusLiveApplyRefresh,
} = require("./sync/live-apply-refresh");

const STATUS_PAGINATION_SESSION_MS = 10 * 60 * 1000;
const STATUS_AUTO_MANAGE_PIGGYBACK_BUDGET_MS = 2500;
const STATUS_TASK_AUTO_REFRESH_GRACE_MS = 1000;

/**
 * Compose the status session with shared view/sync services. Child factories
 * declare their own dependencies; session budgets are fixed here.
 * @param {object} deps - Discord builders, User model, raid helpers and sync services.
 * @returns {object} Status command and shared roster/footer render helpers.
 */
function createRaidStatusCommand(deps) {
  const {
    EmbedBuilder,
    StringSelectMenuBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    UI,
    User,
    saveWithRetry,
    getCharacterName,
    truncateText,
    formatNextCooldownRemaining,
    waitWithBudget,
    summarizeRaidProgress,
    summarizeGlobalGold,
    formatGold,
    getStatusRaidsForCharacter,
    buildPaginationRow,
    runManualRosterRefresh,
    acquireAutoManageSyncSlot,
    getAutoManageCooldownMs,
    applyRaidSetForDiscordId = null,
    applyRaidSetBatchForDiscordId = null,
    PreviewModel = null,
  } = deps;

  const {
    buildAccountFreshnessLine,
    buildAccountPageEmbed,
    buildStatusFooterText,
  } = createRaidStatusView(deps);

  const {
    buildStatusUserMeta,
    prepareStatusUserDoc,
    runManualStatusSync,
  } = createRaidStatusSync({
    ...deps,
    STATUS_AUTO_MANAGE_PIGGYBACK_BUDGET_MS,
  });

  // `alreadyDeferred` lets a durable Local Sync button flow hand its existing
  // message to the canonical status session. Keeping the
  // collector, state, renderer, and component layout here avoids a second UI
  // implementation drifting away from /raid-status.
  async function handleStatusCommand(interaction, options = {}) {
    const started = Date.now();
    const discordId = interaction.user.id;
    const alreadyDeferred = options?.alreadyDeferred === true;
    const initialContent = options?.content ?? null;
    // Durable Local Sync buttons hand off here with initialView "sync" so the
    // settled result renders inside the canonical status frame.
    const initialView = options?.initialView === "sync" ? "sync" : "raid";
    // Probe localSyncEnabled before defer to mark the reply as
    // ephemeral when local-sync is on. The Mở Web Companion Link button
    // carries a signed token URL in its href - public messages would
    // leak that URL to anyone in the channel who clicks it (Link
    // buttons bypass bot auth). Ephemeral keeps the URL opener-only.
    // Start the viewer snapshot and share lookup at the same time. The
    // lean seed is reused for the privacy probe, locale, and first render,
    // avoiding repeated Mongo round-trips for the same viewer.
    const viewerStateLoader = createStatusViewerStateLoader({
      User,
      discordId,
      prepareStatusUserDoc,
    });
    // A handoff edits the Local Sync DM it came from, which only the viewer sees.
    let replyIsPrivate = alreadyDeferred;
    if (!alreadyDeferred) {
      replyIsPrivate = await probeLocalSyncModeWithBudget({
        probePromise: viewerStateLoader.probeLocalSyncMode(),
        waitWithBudget,
      });
      await interaction.deferReply(
        replyIsPrivate ? { flags: MessageFlags.Ephemeral } : {}
      );
    }
    const ackMs = Date.now() - started;
    const viewerState = await viewerStateLoader.load();
    const viewerReadyAt = Date.now();
    const {
      lang,
      incomingSharedAccounts,
      piggybackOutcome,
      startBackgroundRefresh,
    } = viewerState;
    let userDoc = viewerState.userDoc;

    const openingNotice = [
      {
        when: viewerState.shareLookupFailed,
        build: () => ({
          kind: NoticeKind.FAILURE,
          title: t("raid-status.notice.shareLookupFailedTitle", lang),
          description: t("raid-status.notice.shareLookupFailedDescription", lang),
          tip: t("raid-status.notice.shareLookupFailedTip", lang),
        }),
      },
      { when: viewerState.noRoster, build: () => buildNoRosterNotice(lang) },
    ].find((notice) => notice.when);
    if (openingNotice) {
      await interaction.editReply({
        content: initialContent,
        embeds: [buildNoticeEmbed(EmbedBuilder, openingNotice.build())],
        files: [],
        attachments: [],
        components: [],
      });
      return;
    }

    const statusState = await createRaidStatusSessionState({
      User,
      discordId,
      userDoc,
      incomingSharedAccounts,
      buildMergedAccounts,
      getStatusRaidsForCharacter,
      buildRaidDropdownState,
      buildStatusRosterFilterEntries,
      initialView,
    });
    const stateReadyAt = Date.now();

    // Merge in accounts shared from manager-A users (RAID_MANAGER_ID
    // allowlist) so /raid-status renders both B's own rosters AND any
    // rosters A has granted to B via /raid-share grant. Shared accounts
    // carry an `_sharedFrom` tag the view layer reads to badge the page
    // title with "Shared by Alice" and skip auto-manage badges B has no
    // control over.
    let statusUserMeta = buildStatusUserMeta(userDoc, piggybackOutcome);
    let backgroundRefreshing = typeof startBackgroundRefresh === "function";

    // Reloading rebuilds both raid aggregates and roster navigation while
    // keeping the page index tied to the underlying merged account list.
    const reloadViewerAccounts = async (nextOwnDoc = null) => {
      userDoc = await statusState.reloadViewerAccounts(nextOwnDoc);
      return userDoc;
    };

    // View toggle: "raid" = default progress page, "task" = per-character
    // side-task list (registered via /raid-task). Dropdown swaps the embed
    // body + the third action row but keeps pagination semantics so the
    // user stays on the same account when toggling views.
    // Char filter for Task view's toggle dropdown. Stored per-page (Map
    // keyed by currentPage) so navigating across accounts doesn't lose
    // the user's per-account char focus. null = "auto-pick first char
    // with tasks" so the toggle dropdown is always populated when there's
    // at least one task on the account. Without account scoping, rosters
    // with > 25 total tasks (4+ chars × cap 8)
    // would silently drop tail entries from the toggle dropdown.
    const {
      buildTaskViewEmbed,
      buildViewToggleRow,
      buildSharedTaskToggleRow,
      buildTaskCharFilterRow,
      buildTaskToggleRow,
    } = createRaidStatusTaskUi({
      EmbedBuilder,
      ActionRowBuilder,
      StringSelectMenuBuilder,
      UI,
      getCharacterName,
      truncateText,
      getAccounts: () => statusState.accounts,
      getCurrentPage: () => statusState.currentPage,
      getCurrentView: () => statusState.currentView,
      getTaskCharFilter: (page) => statusState.getTaskCharFilter(page),
      lang,
    });

    const {
      buildGoldViewEmbed,
      buildGoldCharsRow,
      buildGoldModeRow,
      buildGoldReceiveRow,
      buildGoldResetButton,
      buildGoldSubViewButton,
      buildVisibilityCharsRow,
      buildVisibilityHideAllButton,
      buildVisibilityRaidsRow,
      buildVisibilityResetButton,
      selectedGoldEntries,
      selectedVisibilityEntries,
    } = createRaidStatusGoldUi({
      EmbedBuilder,
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
      StringSelectMenuBuilder,
      UI,
      getCharacterName,
      truncateText,
      formatGold,
      getAccounts: () => statusState.accounts,
      getCurrentPage: () => statusState.currentPage,
      getGoldCharSelection: (page) => statusState.getGoldCharSelection(page),
      getVisibilityCharSelection: (page) => statusState.getVisibilityCharSelection(page),
      getGoldSubView: () => statusState.goldSubView,
      getRaidsFor: statusState.baseGetRaidsFor,
      lang,
    });

    // Local Sync view. Its data needs three awaits (user doc, newest
    // preview job, signed reader URL) while both raid-status render
    // paths are synchronous, so the snapshot is fetched here and by the
    // async component handler, then parked on session state.
    const refreshLocalSyncSnapshot = async ({ jobId = "" } = {}) =>
      loadLocalSyncSnapshot({
        discordUser: interaction.user,
        userDoc: statusState.userDoc,
        User,
        PreviewModel,
        lang,
        jobId,
        includeReaderUrl: replyIsPrivate,
      });

    const runLocalSyncAction = ({ action, jobId }) =>
      runLocalSyncViewAction({
        action,
        jobId,
        discordId,
        User,
        PreviewModel,
        applyRaidSetForDiscordId,
        applyRaidSetBatchForDiscordId,
        acquireAutoManageSyncSlot,
      });

    const localSyncViewDeps = {
      lang,
      EmbedBuilder,
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
      StringSelectMenuBuilder,
      truncateText,
      UI,
      formatGold,
    };
    const buildSyncViewEmbeds = () => buildLocalSyncViewEmbeds({
      snapshot: statusState.localSyncSnapshot,
      rosterFilter: statusState.localSyncRosterFilter,
      ...localSyncViewDeps,
    });
    const buildSyncViewRows = (disabled) => buildLocalSyncViewRows({
      snapshot: statusState.localSyncSnapshot,
      rosterFilter: statusState.localSyncRosterFilter,
      disabled,
      ...localSyncViewDeps,
    });

    if (initialView === "sync") {
      statusState.localSyncSnapshot = await refreshLocalSyncSnapshot();
    }

    const {
      buildCurrentEmbeds,
      buildEmbedAndCanvas,
    } = createRaidStatusRenderPayload({
      discordId,
      getAccounts: () => statusState.accounts,
      getCurrentPage: () => statusState.currentPage,
      getCurrentLocalPage: () => statusState.currentLocalPage,
      getVisibleRosterCount: () => statusState.visibleRosterCount,
      getCurrentView: () => statusState.currentView,
      getFilterRaidId: () => statusState.filterRaidId,
      getStatusUserMeta: () => statusUserMeta,
      baseGetRaidsFor: statusState.baseGetRaidsFor,
      getTotalCharacters: () => statusState.totalCharacters,
      summarizeRaidProgress,
      summarizeGlobalGold,
      buildAccountPageEmbed,
      buildGoldViewEmbed,
      buildTaskViewEmbed,
      buildLocalSyncViewEmbeds: buildSyncViewEmbeds,
      // The same notice /raid-status opens with when there is no roster.
      buildEmptyRosterEmbed: () => buildNoticeEmbed(EmbedBuilder, buildNoRosterNotice(lang)),
      lang,
    });

    // Sync controls own auto-manage cooldown labels plus local-sync resume,
    // rotate, and refresh buttons. Keep the mutable URL cache inside the
    // control service so component handlers can update it after rotation.
    const syncControls = createRaidStatusSyncControls({
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
      User,
      discordId,
      lang,
      formatNextCooldownRemaining,
      getAutoManageCooldownMs,
      getStatusUserMeta: () => statusUserMeta,
      isReplyPrivate: () => replyIsPrivate,
    });

    const { buildComponents } = createRaidStatusComponentLayout({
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
      buildGoldModeRow,
      buildGoldReceiveRow,
      buildGoldResetButton,
      buildGoldSubViewButton,
      buildVisibilityCharsRow,
      buildVisibilityHideAllButton,
      buildVisibilityRaidsRow,
      buildVisibilityResetButton,
      buildSyncButton: syncControls.buildSyncButton,
      buildSyncRow: syncControls.buildSyncRow,
      buildLocalSyncNewButton: syncControls.buildLocalSyncNewButton,
      buildLocalSyncRefreshButton: syncControls.buildLocalSyncRefreshButton,
      buildRosterRefreshButton: syncControls.buildRosterRefreshButton,
      buildSoloCompanionButton: syncControls.buildSoloCompanionButton,
      buildRaidFilterRow,
      buildStatusRosterFilterRow,
      buildLocalSyncViewRows: buildSyncViewRows,
      getAccounts: () => statusState.accounts,
      getCurrentPage: () => statusState.currentPage,
      getCurrentLocalPage: () => statusState.currentLocalPage,
      getVisibleRosterCount: () => statusState.visibleRosterCount,
      getCurrentView: () => statusState.currentView,
      getGoldSubView: () => statusState.goldSubView,
      getStatusUserMeta: () => statusUserMeta,
      getRaidDropdownEntries: () => statusState.raidDropdownEntries,
      getTotalRaidPending: () => statusState.totalRaidPending,
      getTotalSoloPending: () => statusState.totalSoloPending,
      getFilterRaidId: () => statusState.filterRaidId,
      getRosterFilterEntries: () => statusState.rosterFilterEntries,
      getSelectedRosterIndex: () => statusState.selectedRosterIndex,
      getBackgroundRefreshing: () => backgroundRefreshing,
    });

    const firstRenderStarted = Date.now();
    const initialComponents = buildComponents(false);

    const messageFromEdit = await interaction.editReply({
      content: initialContent,
      embeds: buildCurrentEmbeds(),
      files: [],
      attachments: [],
      components: initialComponents,
    });
    console.log(
      `[raid-status] rendered accounts=${statusState.accounts.length} ackMs=${ackMs} postAckViewerMs=${Math.max(0, viewerReadyAt - started - ackMs)} stateMs=${stateReadyAt - viewerReadyAt} firstRenderMs=${Date.now() - firstRenderStarted} openMs=${Date.now() - started}`
    );

    const componentSession = createRaidStatusComponentSession({
      state: statusState,
      getStatusUserMeta: () => statusUserMeta,
      setStatusUserMeta: (value) => {
        statusUserMeta = value;
      },
      syncControls,
    });

    // One redraw for every later edit of this message, so a click-driven,
    // refresh-driven or background redraw can never overtake a newer one.
    let attachedCollector = null;
    const redrawMessage = createStatusRedraw({
      interaction,
      buildEmbedAndCanvas,
      buildComponents,
      isSessionEnded: () => Boolean(attachedCollector?.isEnded()),
    });

    const componentRouteHandlers = createStatusComponentRouteHandlers({
      session: componentSession,
      EmbedBuilder,
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
      UI,
      User,
      saveWithRetry,
      interaction,
      discordId,
      lang,
      buildStatusUserMeta,
      reloadViewerAccounts,
      buildEmbedAndCanvas,
      buildComponents,
      redrawMessage,
      runManualStatusSync,
      runManualRosterRefresh,
      formatNextCooldownRemaining,
      getAutoManageCooldownMs,
      refreshLocalSyncSnapshot,
      runLocalSyncAction,
      isReplyPrivate: () => replyIsPrivate,
      getGoldSelection: selectedGoldEntries,
      getVisibilitySelection: selectedVisibilityEntries,
    });

    const rebuildStatusUserMeta = () => {
      statusUserMeta = buildStatusUserMeta(
        statusState.userDoc,
        statusUserMeta?.piggybackOutcome || null
      );
    };

    const message = messageFromEdit?.createMessageComponentCollector
      ? messageFromEdit
      : await interaction.fetchReply();
    let liveApplyRefresh = null;
    attachedCollector = attachRaidStatusComponentCollector({
      EmbedBuilder,
      User,
      interaction,
      message,
      lang,
      sessionMs: STATUS_PAGINATION_SESSION_MS,
      taskAutoRefreshGraceMs: STATUS_TASK_AUTO_REFRESH_GRACE_MS,
      getAccounts: () => statusState.accounts,
      getCurrentPage: () => statusState.currentPage,
      getCurrentView: () => statusState.currentView,
      buildCurrentEmbeds,
      buildEmbedAndCanvas,
      buildComponents,
      componentRouteHandlers,
      refreshStateIfStale: async () => {
        const reloaded = await statusState.refreshViewerAccountsIfStale();
        if (reloaded) rebuildStatusUserMeta();
        return reloaded;
      },
      redrawMessage,
      onEnd: () => liveApplyRefresh?.stop(),
    });

    const getStatusStateSignature = () => {
      const snapshot = statusState.currentView === "sync" ? statusState.localSyncSnapshot : null;
      const syncSignature = snapshot
        ? {
            activeScope: snapshot.activeScope || null,
            hasReaderUrl: Boolean(snapshot.readerUrl),
            jobId: snapshot.job?.jobId || null,
            status: snapshot.job?.status || null,
            updatedAt: snapshot.job?.updatedAt || null,
            summary: snapshot.summary || null,
          }
        : null;
      return JSON.stringify({
        accounts: statusState.accounts,
        meta: statusUserMeta,
        sync: syncSignature,
      });
    };

    liveApplyRefresh = createRaidStatusLiveApplyRefresh({
      viewerDiscordId: discordId,
      getAccounts: () => statusState.accounts,
      getCurrentView: () => statusState.currentView,
      isSessionEnded: () => Boolean(attachedCollector?.isEnded()),
      reloadViewerAccounts,
      rebuildStatusUserMeta,
      refreshLocalSyncSnapshot,
      setLocalSyncSnapshot: (snapshot) => {
        statusState.localSyncSnapshot = snapshot;
      },
      redrawMessage,
      getStateSignature: getStatusStateSignature,
    });
    liveApplyRefresh.start();
    const queueBackgroundRender = (label) => liveApplyRefresh.request(label);
    // Catch writes made while the first reply was rendering, before the
    // apply subscription existed, without waiting for roster/Bible I/O.
    void queueBackgroundRender(STATUS_OPEN_RENDER_LABEL);

    void markRaidStatusOpenedDay({
      User,
      discordId,
      lastOpenedDayKey: userDoc?.lastRaidStatusOpenedDayKey,
    }).catch((err) => {
      console.warn("[raid-status] daily activity stamp failed:", err?.message || err);
    });

    if (backgroundRefreshing) {
      const refreshStarted = Date.now();
      const refreshSeed = statusState.userDoc;
      void startBackgroundRefresh()
        .then(async (refreshed) => {
          if (refreshed?.userDoc) {
            // A click may have loaded newer state while this refresh was gathering.
            await reloadViewerAccounts(statusState.userDoc === refreshSeed ? refreshed.userDoc : null);
            statusUserMeta = buildStatusUserMeta(
              statusState.userDoc,
              refreshed.piggybackOutcome
            );
          }
          backgroundRefreshing = false;
          // Bible may persist after the initial 2.5s budget. Refresh this
          // same card when that work settles, without requiring a click.
          if (refreshed?.backgroundSyncPromise) {
            void refreshed.backgroundSyncPromise
              .then(() => queueBackgroundRender(SYNC_COMPLETED_RENDER_LABEL))
              .catch((err) => {
                console.warn("[raid-status] background sync completion failed:", err?.message || err);
              });
          }
          console.log(
            `[raid-status] background refresh ms=${Date.now() - refreshStarted} outcome=${refreshed?.piggybackOutcome?.outcome || "unknown"}`
          );
          return queueBackgroundRender("refresh");
        })
        .catch((err) => {
          backgroundRefreshing = false;
          console.warn("[raid-status] background refresh failed:", err?.message || err);
          return queueBackgroundRender("refresh-failed");
        });
    }

    // The Local Sync resume link hydrates after the first render; its controls
    // appear in this same message when the read finishes.
    if (statusUserMeta.localSyncEnabled) {
      const extrasStarted = Date.now();
      void syncControls.hydrateLocalSyncResumeUrl(interaction.user, statusState.userDoc)
        .then(() => {
          console.log(`[raid-status] background extras ms=${Date.now() - extrasStarted}`);
          return queueBackgroundRender("extras");
        })
        .catch((err) => {
          console.warn("[raid-status] background extras failed:", err?.message || err);
        });
    }
  }

  return {
    handleStatusCommand,
    buildAccountFreshnessLine,
    buildAccountPageEmbed,
    buildStatusFooterText,
  };
}

module.exports = {
  createRaidStatusCommand,
  STATUS_PAGINATION_SESSION_MS,
  STATUS_AUTO_MANAGE_PIGGYBACK_BUDGET_MS,
};
