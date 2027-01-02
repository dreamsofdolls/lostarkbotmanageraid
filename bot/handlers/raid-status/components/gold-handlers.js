/**
 * handlers/raid-status/components/gold-handlers.js
 * Gold-earner, raid-mode, and raid-visibility component route handlers for
 * /raid-status (including bulk-write share rechecks and reload coordination).
 */

"use strict";

const {
  STATUS_COMPONENT_ACTION,
} = require("./component-routes");
const {
  GOLD_RECEIVE_AUTO,
  RAID_VISIBILITY_HIDE_ALL,
  RAID_VISIBILITY_SHOW_ALL,
  parseGoldModeValues,
  parseGoldReceiveValues,
  parseRaidVisibilityValues,
  saveBulkGoldReceive,
  saveBulkRaidModes,
  saveBulkRaidVisibility,
  saveGoldEarners,
} = require("../gold/gold-actions");
const { goldReceiveDefaults } = require("../gold/gold-ui/options");
const {
  buildGoldReceiveSummaryNotice,
  buildModeSummaryNotice,
  buildVisibilitySummaryNotice,
} = require("../gold/gold-summary");
const { getClassEmoji: defaultGetClassEmoji } = require("../../../models/Class");
const {
  NoticeKind,
  buildKeyedNotice,
  followUpNotice,
} = require("../../../utils/raid/common/shared");
const {
  selectValues,
} = require("../../../utils/discord/component-values");
const {
  t,
} = require("../../../services/i18n");
const {
  noRedraw,
  redraw,
} = require("./write-context");

function sameRaidKeySet(left, right) {
  return left.length === right.length && left.every((raidKey) => right.includes(raidKey));
}

/**
 * Build the /raid-status gold and raid-visibility component route handlers.
 * @param {object} ctx - status session context
 * @param {{ resolveCurrentAccountWriteContext: Function, followUpShareRefusal: Function }} writeHelpers
 * @returns {Object<string, Function>} handlers keyed by STATUS_COMPONENT_ACTION
 */
function createGoldComponentHandlers(ctx, writeHelpers) {
  const {
    session,
    EmbedBuilder,
    User,
    saveWithRetry,
    discordId,
    lang,
    reloadViewerAccounts,
    getGoldEarnerMenu,
    getGoldSelection = () => [],
    getVisibilitySelection = () => [],
    getClassEmoji = defaultGetClassEmoji,
  } = ctx;
  const {
    resolveCurrentAccountWriteContext,
    followUpShareRefusal,
  } = writeHelpers;

  // A null write context is either a share the owner revoked or downgraded
  // since the card was drawn, or a card page with no roster; only the share
  // case has a reason to show.
  async function followUpGoldShareRefusal(component, shareKind = "gold") {
    const sharedFrom = session.accounts[session.currentPage]?._sharedFrom;
    if (!sharedFrom) return;
    await followUpShareRefusal(component, shareKind, sharedFrom);
  }

  function saveFailedNotice(descriptionKey) {
    return {
      kind: NoticeKind.FAILURE,
      title: t("raid-status.goldView.saveFailedTitle", lang),
      description: t(descriptionKey, lang),
      tip: t("raid-status.goldView.saveFailedTip", lang),
    };
  }

  function earnersChangedNotice() {
    return buildKeyedNotice({
      kind: NoticeKind.EXPIRED,
      keyBase: "raid-status.goldView.earnersChanged",
      lang,
    });
  }

  async function followUpGoldNotice(component, notice) {
    if (notice) await followUpNotice(component, EmbedBuilder, notice).catch(() => {});
  }

  // A save, or an entry that shows the fresh document differs from the card,
  // leaves the session snapshot stale. The viewer's own saved document feeds
  // the reload directly; a shared roster is read again.
  async function reloadAfterGoldWrite(result, writeDiscordId, isStale) {
    if (!result.ok && !result.results.some(isStale)) return;
    await reloadViewerAccounts(result.ok && writeDiscordId === discordId ? result.userDoc : null);
  }

  // The bulk writers load the owner's document fresh, apply to every selected
  // character and save once. A view-only or revoked share gets the refusal
  // notice and no redraw; every other outcome redraws, which also clears the
  // dropdown's client-side ticks.
  async function runGoldBulkWrite(component, {
    logLabel,
    selection,
    write,
    onSaveError,
    shareKind = "gold",
    summarize,
  }) {
    const writeContext = await resolveCurrentAccountWriteContext({
      logLabel,
      detail: `chars=${selection.length}`,
    });
    if (!writeContext) {
      await followUpGoldShareRefusal(component, shareKind);
      return noRedraw();
    }
    const { targetAccount, targetAccountName, writeDiscordId, canWrite } = writeContext;

    let result;
    try {
      result = await write({
        User,
        saveWithRetry,
        discordId: writeDiscordId,
        targetAccountName,
        canWrite,
        targetCharNames: selection.map((entry) => entry.name),
      });
    } catch (err) {
      console.warn(`[${logLabel}] save failed:`, err?.message || err);
      await followUpGoldNotice(component, onSaveError);
      return redraw();
    }
    if (result.denied) {
      await followUpShareRefusal(component, shareKind, targetAccount._sharedFrom);
      return noRedraw();
    }
    const { isStale, notice } = summarize(result);
    await reloadAfterGoldWrite(result, writeDiscordId, isStale);
    await followUpGoldNotice(component, notice);
    return redraw();
  }

  // One gold-set write for the selected characters, shared by the gold
  // dropdown and the reset button.
  function writeGoldReceive(component, { logLabel, selection, receive, ignoredTicks }) {
    return runGoldBulkWrite(component, {
      logLabel,
      selection,
      write: (target) => saveBulkGoldReceive({ ...target, receive }),
      onSaveError: saveFailedNotice("raid-status.goldView.saveFailedDescription"),
      summarize: (result) => ({
        isStale: (entry) => entry.status === "missing",
        notice: buildGoldReceiveSummaryNotice({ result, receive, ignoredTicks, lang, getClassEmoji }),
      }),
    });
  }

  function writeRaidVisibility(component, { logLabel, selection, visibility }) {
    return runGoldBulkWrite(component, {
      logLabel,
      selection,
      shareKind: "visibility",
      write: (target) => saveBulkRaidVisibility({ ...target, visibility }),
      onSaveError: saveFailedNotice("raid-status.goldView.visibilitySaveFailedDescription"),
      summarize: (result) => ({
        isStale: (entry) => entry.status === "missing",
        notice: buildVisibilitySummaryNotice({ result, visibility, lang, getClassEmoji }),
      }),
    });
  }

  return {
    [STATUS_COMPONENT_ACTION.goldChars]: async (component) => {
      const picked = selectValues(component).filter(Boolean);
      if (picked.length > 0) {
        session.setGoldCharSelectionForPage(session.currentPage, picked);
      }
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.goldReceive]: async (component) => {
      const values = selectValues(component);
      const receive = parseGoldReceiveValues(values);
      const selection = getGoldSelection();
      if (receive.kind === "invalid" || selection.length === 0) return noRedraw();
      // Closing the dropdown on its pre-ticked set must not pin characters
      // that already receive those raids automatically.
      const preTicked = goldReceiveDefaults(selection);
      if (receive.kind !== GOLD_RECEIVE_AUTO && sameRaidKeySet(receive.raidKeys, preTicked)) {
        return redraw();
      }

      return writeGoldReceive(component, {
        logLabel: "raid-status gold receive",
        selection,
        receive,
        // Raids left ticked from the pre-ticked set are the card's own
        // state; only a raid the user added on top of it was ignored.
        ignoredTicks: receive.kind === GOLD_RECEIVE_AUTO && values.some((value) => (
          value !== GOLD_RECEIVE_AUTO && !preTicked.includes(value)
        )),
      });
    },

    // The reset button does what the dropdown's auto option does, in one click.
    [STATUS_COMPONENT_ACTION.goldReset]: async (component) => {
      const selection = getGoldSelection();
      if (selection.length === 0) return noRedraw();
      return writeGoldReceive(component, {
        logLabel: "raid-status gold reset",
        selection,
        receive: { kind: GOLD_RECEIVE_AUTO },
        ignoredTicks: false,
      });
    },

    // The same button opens the raid visibility page and leads back from
    // either page to the gold page.
    [STATUS_COMPONENT_ACTION.goldSubView]: async () => {
      session.goldSubView = session.goldSubView === "gold" ? "visibility" : "gold";
      return redraw();
    },

    [STATUS_COMPONENT_ACTION.goldEarnersView]: async () => {
      session.goldSubView = "earners";
      return redraw();
    },

    // The menu opens with the earners ticked, so the difference to them is
    // what the member changed. Only that is written: a change this card has
    // not read yet stays. The redrawn card is the confirmation.
    [STATUS_COMPONENT_ACTION.goldEarners]: async (component) => {
      const { customId, choices } = getGoldEarnerMenu();
      if (component.customId !== customId) {
        await followUpGoldNotice(component, earnersChangedNotice());
        return redraw();
      }
      const ticked = new Set(selectValues(component));
      const earning = new Map(choices
        .filter((choice) => choice.earning !== ticked.has(choice.name))
        .map(({ name }) => [name, ticked.has(name)]));
      if (earning.size === 0) return redraw();
      return runGoldBulkWrite(component, {
        logLabel: "raid-status gold earners",
        selection: [...earning.keys()].map((name) => ({ name })),
        write: (target) => saveGoldEarners({ ...target, earning }),
        onSaveError: saveFailedNotice("raid-status.goldView.saveFailedDescription"),
        summarize: (result) => ({
          // Nothing written means the card was behind, or the fresh roster
          // has no room: both are redrawn from that roster.
          isStale: () => true,
          notice: result.overCap ? earnersChangedNotice() : null,
        }),
      });
    },

    [STATUS_COMPONENT_ACTION.goldVisibilityChars]: async (component) => {
      const picked = selectValues(component).filter(Boolean);
      if (picked.length > 0) {
        session.setVisibilityCharSelectionForPage(session.currentPage, picked);
      }
      return redraw();
    },

    // One raid-visibility write for the selected characters.
    [STATUS_COMPONENT_ACTION.goldVisibility]: async (component) => {
      const visibility = parseRaidVisibilityValues(selectValues(component));
      const selection = getVisibilitySelection();
      if (visibility.kind === "invalid" || selection.length === 0) return noRedraw();

      return writeRaidVisibility(component, {
        logLabel: "raid-status raid visibility",
        selection,
        visibility,
      });
    },

    [STATUS_COMPONENT_ACTION.goldVisibilityReset]: async (component) => {
      const selection = getVisibilitySelection();
      if (selection.length === 0) return noRedraw();
      return writeRaidVisibility(component, {
        logLabel: "raid-status raid visibility reset",
        selection,
        visibility: { kind: RAID_VISIBILITY_SHOW_ALL },
      });
    },

    [STATUS_COMPONENT_ACTION.goldVisibilityHideAll]: async (component) => {
      const selection = getVisibilitySelection();
      if (selection.length === 0) return noRedraw();
      return writeRaidVisibility(component, {
        logLabel: "raid-status raid visibility hide-all",
        selection,
        visibility: { kind: RAID_VISIBILITY_HIDE_ALL },
      });
    },

    [STATUS_COMPONENT_ACTION.goldMode]: async (component) => {
      const { decisions, collapsed, invalid } = parseGoldModeValues(selectValues(component));
      const selection = getGoldSelection();
      if (invalid || selection.length === 0) return noRedraw();

      return runGoldBulkWrite(component, {
        logLabel: "raid-status gold mode",
        selection,
        write: (target) => saveBulkRaidModes({ ...target, decisions }),
        onSaveError: saveFailedNotice("raid-status.goldView.saveFailedDescription"),
        summarize: (result) => ({
          isStale: (entry) => entry.missing,
          notice: buildModeSummaryNotice({ result, collapsed, lang, getClassEmoji }),
        }),
      });
    },
  };
}

module.exports = {
  createGoldComponentHandlers,
};
