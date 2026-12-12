"use strict";

const {
  FILTER_ALL_RAIDS,
  FILTER_ALL_ROSTERS,
  FILTER_NO_ROSTERS,
} = require("../raid-filter");
const {
  STATUS_COMPONENT_ACTION,
} = require("./component-routes");
const {
  parseTaskToggleValue,
  toggleParsedSideTask,
} = require("../task/task-actions");
const {
  NoticeKind,
  followUpNotice,
} = require("../../../utils/raid/common/shared");
const {
  firstSelectValue,
} = require("../../../utils/discord/component-values");
const {
  t,
} = require("../../../services/i18n");
const {
  noRedraw,
  redraw,
  createStatusWriteHelpers,
} = require("./write-context");
const { createGoldComponentHandlers } = require("./gold-handlers");
const { createSyncComponentHandlers } = require("./sync-handlers");

/**
 * Build the /raid-status component handlers, keyed by STATUS_COMPONENT_ACTION.
 * @param {object} ctx - session, builders, models and callbacks of one status
 *   session; canEditAccountFn and getAccessibleAccountsFn default to the
 *   access-control lookups and are injectable for tests; getGoldSelection
 *   returns the gold view's selected characters with their status raids
 * @returns {Object<string, Function>} handlers that resolve to { redraw }
 */
function createStatusComponentRouteHandlers(ctx) {
  const {
    session,
    EmbedBuilder,
    User,
    saveWithRetry,
    discordId,
    lang,
    reloadViewerAccounts,
    canEditAccountFn,
    getAccessibleAccountsFn,
    refreshLocalSyncSnapshot = async () => null,
  } = ctx;
  let latestViewTicket = 0;
  const writeHelpers = createStatusWriteHelpers({
    session,
    EmbedBuilder,
    discordId,
    lang,
    canEditAccountFn,
    getAccessibleAccountsFn,
  });
  const {
    resolveCurrentAccountWriteContext,
    shareRefusalNotice,
    staleCardNotice,
    followUpShareRefusal,
  } = writeHelpers;

  return {
    [STATUS_COMPONENT_ACTION.prev]: async () => {
      session.movePage(-1);
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.next]: async () => {
      session.movePage(1);
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.raidFilter]: async (component) => {
      const value = firstSelectValue(component, FILTER_ALL_RAIDS);
      session.filterRaidId = value === FILTER_ALL_RAIDS ? null : value;
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.rosterFilter]: async (component) => {
      const value = firstSelectValue(component, FILTER_ALL_ROSTERS);
      if (value === FILTER_NO_ROSTERS) return noRedraw();
      if (value === FILTER_ALL_ROSTERS) {
        session.selectRoster(null);
        return redraw();
      }
      const rosterIndex = Number(value);
      if (!Number.isInteger(rosterIndex)) return noRedraw();
      session.selectRoster(rosterIndex);
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.viewToggle]: async (component) => {
      const ticket = ++latestViewTicket;
      const picked = firstSelectValue(component, "raid");
      if (picked === "sync") {
        // Both render paths are synchronous, so the console payload has
        // to be resolved here and parked on the session first.
        const snapshot = await refreshLocalSyncSnapshot();
        if (ticket !== latestViewTicket) return noRedraw();
        session.localSyncSnapshot = snapshot;
        session.currentView = "sync";
        return redraw();
      }
      session.currentView = picked === "task" || picked === "gold" ? picked : "raid";
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.taskCharFilter]: async (component) => {
      const picked = firstSelectValue(component, "");
      if (picked) {
        session.setTaskCharFilterForPage(session.currentPage, picked);
      }
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.taskToggle]: async (component) => {
      const value = firstSelectValue(component, "");
      const parsed = parseTaskToggleValue(value);
      if (parsed.kind === "noop" || parsed.kind === "invalid") {
        return noRedraw();
      }

      const writeContext = await resolveCurrentAccountWriteContext({
        logLabel: "raid-status side-task toggle",
        detail: `kind=${parsed.kind}`,
      });
      if (!writeContext) {
        // Task rows render disabled on a view-only share, so a pick only
        // lands here from a card drawn before the share or roster changed.
        const sharedFrom = session.accounts[session.currentPage]?._sharedFrom;
        await followUpNotice(component, EmbedBuilder, sharedFrom
          ? await shareRefusalNotice("task", sharedFrom)
          : staleCardNotice()).catch(() => {});
        return noRedraw();
      }
      const { targetAccount, targetAccountName, writeDiscordId, canWrite } = writeContext;

      let savedUserDoc = null;
      const toggleResult = await toggleParsedSideTask({
        User,
        saveWithRetry,
        discordId: writeDiscordId,
        targetAccountName,
        canWrite,
        parsed,
        onSavedDoc: (doc) => {
          savedUserDoc = doc;
        },
      });
      if (toggleResult.denied) {
        await followUpShareRefusal(component, "task", targetAccount._sharedFrom);
        return noRedraw();
      }
      if (!toggleResult.ok) {
        await followUpNotice(component, EmbedBuilder, {
          kind: NoticeKind.FAILURE,
          title: t("raid-status.taskView.toggleFailedTitle", lang),
          description: t("raid-status.taskView.toggleFailedDescription", lang),
          tip: t("raid-status.taskView.toggleFailedTip", lang),
        }).catch(() => {});
        return noRedraw();
      }

      await reloadViewerAccounts(writeDiscordId === discordId ? savedUserDoc : null);
      return redraw();
    },

    ...createSyncComponentHandlers(ctx, writeHelpers),
    ...createGoldComponentHandlers(ctx, writeHelpers),
  };
}

module.exports = {
  createStatusComponentRouteHandlers,
};
