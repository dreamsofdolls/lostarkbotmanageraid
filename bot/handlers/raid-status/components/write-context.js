/**
 * handlers/raid-status/components/write-context.js
 * Shared write-permission rechecks, share-refusal notices, stale-card notice,
 * and redraw result helpers for /raid-status component handlers.
 */

"use strict";

const {
  NoticeKind,
  followUpNotice,
} = require("../../../utils/raid/common/shared");
const { t } = require("../../../services/i18n");
const {
  canEditAccount,
  getAccessibleAccounts,
  isShareStillListed,
} = require("../../../services/access/access-control");
const { escapeEmbedText } = require("../../../utils/discord/embed-text");

function noRedraw() {
  return { redraw: false };
}

function redraw() {
  return { redraw: true };
}

const STALE_CARD_KEYS = Object.freeze({
  title: "raid-status.notice.staleCardTitle",
  description: "raid-status.notice.staleCardDescription",
  tip: "raid-status.notice.staleCardTip",
});

// Title and tip per share state: the view-only pair shows while the owner
// still shares a roster with the viewer, the revoked pair once nothing is
// shared. The sentence names the refused action.
const SHARE_REFUSAL_STATE_KEYS = Object.freeze({
  viewOnly: { title: "raid-task.shareViewOnly.title", tip: "raid-task.shareViewOnly.tip" },
  revoked: { title: "raid-task.shareRevoked.title", tip: "raid-task.shareRevoked.tip" },
});

const SHARE_REFUSAL_DESCRIPTIONS = Object.freeze({
  task: {
    viewOnly: "raid-task.shareViewOnly.description",
    revoked: "raid-task.shareRevoked.description",
  },
  gold: {
    viewOnly: "raid-status.goldView.shareViewOnlyDescription",
    revoked: "raid-status.goldView.shareRevokedDescription",
  },
  visibility: {
    viewOnly: "raid-status.goldView.visibilityShareViewOnlyDescription",
    revoked: "raid-status.goldView.visibilityShareRevokedDescription",
  },
  rosterRefresh: {
    viewOnly: "raid-status.sync.rosterRefreshSharedLockedDescription",
    revoked: "raid-status.sync.rosterRefreshShareRevokedDescription",
  },
});

/**
 * Build shared write-context resolution and refusal-notice helpers for one
 * /raid-status session.
 * @param {object} deps
 * @param {object} deps.session - status session state
 * @param {Function} deps.EmbedBuilder
 * @param {string} deps.discordId - viewer Discord user id
 * @param {string} deps.lang - active locale
 * @param {Function} [deps.canEditAccountFn]
 * @param {Function} [deps.getAccessibleAccountsFn]
 * @returns {{ resolveCurrentAccountWriteContext: Function, shareRefusalNotice: Function, staleCardNotice: Function, followUpShareRefusal: Function }}
 */
function createStatusWriteHelpers({
  session,
  EmbedBuilder,
  discordId,
  lang,
  canEditAccountFn = canEditAccount,
  getAccessibleAccountsFn = getAccessibleAccounts,
}) {
  // _sharedFrom was read when /raid-status opened, and the owner can revoke
  // or downgrade the share while the card stays open, so writes to a shared
  // roster ask RosterShare again instead of trusting it.
  async function resolveCurrentAccountWriteContext({ logLabel, detail = "" }) {
    const targetAccount = session.accounts[session.currentPage];
    const targetAccountName = targetAccount?.accountName || "";
    if (!targetAccountName) return null;

    const sharedFrom = targetAccount?._sharedFrom;
    const detailSuffix = detail ? ` ${detail}` : "";
    if (sharedFrom && !(await canEditAccountFn(discordId, sharedFrom.ownerDiscordId))) {
      console.log(
        `[${logLabel}] share without edit rejected ` +
        `executor=${discordId} owner=${sharedFrom.ownerDiscordId}${detailSuffix}`,
      );
      return null;
    }

    const writeDiscordId = sharedFrom ? sharedFrom.ownerDiscordId : discordId;
    if (sharedFrom) {
      console.log(
        `[${logLabel}] share-write executor=${discordId} ` +
        `owner=${writeDiscordId}${detailSuffix}`,
      );
    }
    return {
      targetAccount,
      targetAccountName,
      writeDiscordId,
      // The writers ask again on every save attempt.
      canWrite: sharedFrom ? () => canEditAccountFn(discordId, sharedFrom.ownerDiscordId) : null,
    };
  }

  // A refused write only says the viewer cannot edit. The owner's shares to the
  // viewer tell a downgraded share, which is still listed, from a revoked one;
  // a failed lookup counts as downgraded.
  async function shareRefusalNotice(kind, sharedFrom) {
    const stillShared = await isShareStillListed(discordId, sharedFrom?.ownerDiscordId, {
      getAccessibleAccounts: getAccessibleAccountsFn,
    });
    const state = stillShared ? "viewOnly" : "revoked";
    const keys = SHARE_REFUSAL_STATE_KEYS[state];
    return {
      kind: NoticeKind.GUARD,
      title: t(keys.title, lang),
      description: t(SHARE_REFUSAL_DESCRIPTIONS[kind][state], lang, {
        owner: escapeEmbedText(sharedFrom?.ownerLabel || "(unknown)"),
      }),
      tip: t(keys.tip, lang),
    };
  }

  function staleCardNotice() {
    return {
      kind: NoticeKind.EXPIRED,
      title: t(STALE_CARD_KEYS.title, lang),
      description: t(STALE_CARD_KEYS.description, lang),
      tip: t(STALE_CARD_KEYS.tip, lang),
    };
  }

  async function followUpShareRefusal(component, kind, sharedFrom) {
    await followUpNotice(component, EmbedBuilder, await shareRefusalNotice(kind, sharedFrom)).catch(() => {});
  }

  return {
    resolveCurrentAccountWriteContext,
    shareRefusalNotice,
    staleCardNotice,
    followUpShareRefusal,
  };
}

module.exports = {
  noRedraw,
  redraw,
  STALE_CARD_KEYS,
  createStatusWriteHelpers,
};
