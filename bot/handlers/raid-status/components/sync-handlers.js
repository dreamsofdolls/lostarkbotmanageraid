/**
 * handlers/raid-status/components/sync-handlers.js
 * Manual Bible sync, Local Reader link rotation, Solo companion, Local Sync
 * preview actions, and manual roster refresh routes for /raid-status.
 */

"use strict";

const {
  FILTER_ALL_ROSTERS,
} = require("../raid-filter");
const {
  STATUS_COMPONENT_ACTION,
} = require("./component-routes");
const { createStatusRedraw } = require("../view/redraw");
const {
  NoticeKind,
  buildErrorDetailField,
  buildNoticeEmbed,
  deferEphemeralReply,
  deferOrWarn,
  editEmbed,
  editNotice,
  followUpNotice,
  replyNotice,
} = require("../../../utils/raid/common/shared");
const {
  COMPANION_SCOPE,
  rotateLocalSyncToken,
  publicBaseUrl,
  issueLocalSyncAccessUrl,
} = require("../../../services/local-sync");
const {
  buildManualSyncFollowupPayload,
} = require("../sync/sync-followup");
const {
  parseLocalSyncViewCustomId,
} = require("../sync/local-sync-view");
const {
  firstSelectValue,
} = require("../../../utils/discord/component-values");
const {
  t,
} = require("../../../services/i18n");
const { buildRosterRefreshNotice } = require("../../../services/roster/refresh-outcome");
const { canEditAccount } = require("../../../services/access/access-control");
const {
  noRedraw,
  redraw,
  STALE_CARD_KEYS,
} = require("./write-context");

const ROSTER_REFRESH_NOTICES = Object.freeze({
  updated: {
    kind: NoticeKind.DONE,
    title: "raid-status.sync.rosterRefreshSuccessTitle",
    description: "raid-status.sync.rosterRefreshSuccessDescription",
  },
  noUpdate: {
    kind: NoticeKind.BUSY,
    title: "raid-status.sync.rosterRefreshNoUpdateTitle",
    description: "raid-status.sync.rosterRefreshNoUpdateDescription",
    tip: "raid-status.sync.rosterRefreshRetryTip",
  },
  // The refresh found no such user or roster: the card is older than the data.
  missing: { kind: NoticeKind.EXPIRED, ...STALE_CARD_KEYS },
});

function buildRosterRefreshFollowupPayload(result, lang) {
  return buildRosterRefreshNotice(result, lang, ROSTER_REFRESH_NOTICES, {
    accountName: result?.accountName || "?",
  });
}

/**
 * Build the /raid-status sync, local-reader, and roster-refresh route handlers.
 * @param {object} ctx - status session context
 * @param {{ staleCardNotice: Function, followUpShareRefusal: Function }} writeHelpers
 * @returns {Object<string, Function>} handlers keyed by STATUS_COMPONENT_ACTION
 */
function createSyncComponentHandlers(ctx, writeHelpers) {
  const {
    session,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    User,
    interaction,
    discordId,
    lang,
    buildStatusUserMeta,
    reloadViewerAccounts,
    buildEmbedAndCanvas,
    buildComponents,
    runManualStatusSync,
    runManualRosterRefresh,
    formatNextCooldownRemaining,
    getAutoManageCooldownMs,
    isReplyPrivate,
    rotateLocalSyncTokenFn = rotateLocalSyncToken,
    canEditAccountFn = canEditAccount,
    refreshLocalSyncSnapshot = async () => null,
    runLocalSyncAction = async () => ({ ok: false, reason: "missing", job: null, applied: false }),
    // The session's shared redraw (view/redraw.js); built here when not given.
    redrawMessage = createStatusRedraw({
      interaction,
      buildEmbedAndCanvas,
      buildComponents,
      isSessionEnded: () => false,
    }),
  } = ctx;
  const {
    staleCardNotice,
    followUpShareRefusal,
  } = writeHelpers;

  // Both Local Reader link buttons need PUBLIC_BASE_URL.
  function localReaderUnavailableNotice() {
    return {
      kind: NoticeKind.FAILURE,
      title: t("raid-status.sync.localReaderUnavailableTitle", lang),
      description: t("raid-status.sync.localReaderUnavailableDescription", lang),
      tip: t("raid-status.sync.localReaderUnavailableTip", lang),
    };
  }

  function linkFailedNotice(titleKey, descriptionKey, err) {
    return {
      kind: NoticeKind.FAILURE,
      title: t(titleKey, lang),
      description: t(descriptionKey, lang),
      fields: [buildErrorDetailField(err, lang)],
      tip: t("raid-status.sync.linkFailedTip", lang),
    };
  }

  return {
    [STATUS_COMPONENT_ACTION.localNewLink]: async (component) => {
      // Rotation edits the original message in-place because the visible
      // Resume button is the URL the user needs after the click.
      const deferred = await deferOrWarn("[raid-status] local-new-link", component.deferUpdate());
      if (!deferred) return noRedraw();

      const baseUrl = publicBaseUrl();
      if (!baseUrl) {
        await followUpNotice(component, EmbedBuilder, localReaderUnavailableNotice()).catch(() => {});
        return noRedraw();
      }

      let freshUrl;
      try {
        freshUrl = await issueLocalSyncAccessUrl({
          discordId,
          lang,
          UserModel: User,
          discordUser: component.user,
          baseUrl,
          tokenProvider: rotateLocalSyncTokenFn,
        });
      } catch (err) {
        console.error("[raid-status] rotate local-sync token failed:", err?.message || err);
        await followUpNotice(component, EmbedBuilder, linkFailedNotice(
          "raid-status.sync.localNewLinkFailedTitle",
          "raid-status.sync.localNewLinkFailedDescription",
          err,
        )).catch(() => {});
        return noRedraw();
      }

      // A public reply must never carry the signed URL: Discord link
      // buttons are clickable by anyone in the channel, so the rotated
      // link is delivered through the ephemeral follow-up below instead.
      if (isReplyPrivate()) {
        session.setCachedLocalSyncResumeUrl(freshUrl);
        await redrawMessage().catch((err) => {
          console.warn("[raid-status] local-new-link editReply failed:", err?.message || err);
        });
      }

      await followUpNotice(component, EmbedBuilder, {
        kind: NoticeKind.DONE,
        title: t("raid-status.sync.localNewLinkSuccessTitle", lang),
        description: isReplyPrivate()
          ? t("raid-status.sync.localNewLinkSuccessDescription", lang)
          : t("raid-status.sync.localNewLinkSuccessPublicDescription", lang, { url: freshUrl }),
        tip: t("raid-status.sync.localNewLinkSuccessTip", lang),
      }).catch(() => {});
      return noRedraw();
    },

    [STATUS_COMPONENT_ACTION.soloCompanion]: async (component) => {
      const deferred = await deferOrWarn("[raid-status] solo-companion", deferEphemeralReply(component));
      if (!deferred) return noRedraw();

      const baseUrl = publicBaseUrl();
      if (!baseUrl) {
        await editNotice(component, EmbedBuilder, localReaderUnavailableNotice()).catch(() => {});
        return noRedraw();
      }

      try {
        const companionUrl = await issueLocalSyncAccessUrl({
          discordId,
          lang,
          UserModel: User,
          discordUser: component.user,
          baseUrl,
          scope: COMPANION_SCOPE.solo,
          tokenProvider: rotateLocalSyncTokenFn,
        });
        if (!companionUrl) throw new Error("solo companion URL unavailable");

        const embed = buildNoticeEmbed(EmbedBuilder, {
          kind: NoticeKind.DONE,
          title: t("raid-status.sync.soloCompanionTitle", lang),
          description: t("raid-status.sync.soloCompanionDescription", lang),
          fields: [{
            name: t("raid-status.sync.soloCompanionLifetimeLabel", lang),
            value: t("raid-status.sync.soloCompanionLifetimeValue", lang),
            inline: true,
          }],
          tip: t("raid-status.sync.soloCompanionTip", lang),
        });
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel(t("raid-status.sync.soloCompanionOpenButtonLabel", lang))
            .setEmoji("\u{1f310}")
            .setURL(companionUrl)
        );

        await editEmbed(component, embed, { components: [row] });
      } catch (err) {
        console.error("[raid-status] solo-companion link failed:", err?.message || err);
        await editNotice(component, EmbedBuilder, linkFailedNotice(
          "raid-status.sync.soloCompanionFailedTitle",
          "raid-status.sync.soloCompanionFailedDescription",
          err,
        )).catch(() => {});
      }
      return noRedraw();
    },

    [STATUS_COMPONENT_ACTION.localRefresh]: async (component) => {
      const deferred = await deferOrWarn("[raid-status] local-refresh", component.deferUpdate());
      if (!deferred) return noRedraw();

      try {
        await reloadViewerAccounts();
        session.statusUserMeta = buildStatusUserMeta(
          session.userDoc,
          session.statusUserMeta?.piggybackOutcome || null
        );
        await redrawMessage();
      } catch (err) {
        console.error("[raid-status] local-refresh failed:", err?.message || err);
        await followUpNotice(component, EmbedBuilder, {
          kind: NoticeKind.FAILURE,
          title: t("raid-status.sync.localRefreshFailedTitle", lang),
          description: t("raid-status.sync.localRefreshFailedDescription", lang),
          tip: t("raid-status.sync.localRefreshFailedTip", lang),
        }).catch(() => {});
        return noRedraw();
      }

      await followUpNotice(component, EmbedBuilder, {
        kind: NoticeKind.DONE,
        title: t("raid-status.sync.localRefreshSuccessTitle", lang),
        description: t("raid-status.sync.localRefreshSuccessDescription", lang),
      }).catch(() => {});
      return noRedraw();
    },

    [STATUS_COMPONENT_ACTION.rosterRefresh]: async (component) => {
      const targetAccount = session.accounts[session.currentPage];
      const targetAccountName = targetAccount?.accountName || "";
      const sharedFrom = targetAccount?._sharedFrom;
      if (!targetAccountName) {
        await replyNotice(component, EmbedBuilder, staleCardNotice()).catch(() => {});
        return noRedraw();
      }
      const deferred = await deferOrWarn("[raid-status] roster-refresh", component.deferUpdate());
      if (!deferred) return noRedraw();

      // Checked after the defer so the RosterShare read cannot use up
      // Discord's three-second reply window.
      if (sharedFrom && !(await canEditAccountFn(discordId, sharedFrom.ownerDiscordId))) {
        await followUpShareRefusal(component, "rosterRefresh", sharedFrom);
        return noRedraw();
      }

      const writeDiscordId = sharedFrom ? sharedFrom.ownerDiscordId : discordId;
      try {
        const result = await runManualRosterRefresh(writeDiscordId, targetAccountName, {
          canWrite: sharedFrom ? () => canEditAccountFn(discordId, sharedFrom.ownerDiscordId) : null,
        });
        if (result.status === "denied") {
          await followUpShareRefusal(component, "rosterRefresh", sharedFrom);
          return noRedraw();
        }
        await reloadViewerAccounts(writeDiscordId === discordId ? result.userDoc : null);
        session.statusUserMeta = buildStatusUserMeta(
          session.userDoc,
          session.statusUserMeta?.piggybackOutcome || null
        );

        await redrawMessage().catch((err) => {
          console.warn("[raid-status] roster-refresh editReply failed:", err?.message || err);
        });

        await followUpNotice(
          component,
          EmbedBuilder,
          buildRosterRefreshFollowupPayload(result, lang)
        ).catch(() => {});
      } catch (err) {
        console.error("[raid-status] roster-refresh failed:", err?.message || err);
        await followUpNotice(component, EmbedBuilder, {
          kind: NoticeKind.FAILURE,
          title: t("raid-status.sync.rosterRefreshFailedTitle", lang),
          description: t("raid-status.sync.rosterRefreshFailedDescription", lang, {
            accountName: targetAccountName,
          }),
          fields: [buildErrorDetailField(err, lang)],
          tip: t("raid-status.sync.rosterRefreshRetryTip", lang),
        }).catch(() => {});
      }
      return noRedraw();
    },

    [STATUS_COMPONENT_ACTION.sync]: async (component) => {
      if (!session.statusUserMeta.autoManageEnabled) {
        await replyNotice(component, EmbedBuilder, {
          kind: NoticeKind.INPUT,
          title: t("raid-status.sync.noAutoSyncTitle", lang),
          description: t("raid-status.sync.noAutoSyncDescription", lang),
          tip: t("raid-status.sync.noAutoSyncTip", lang),
        }).catch(() => {});
        return noRedraw();
      }

      const manualResult = await runManualStatusSync(discordId, {
        onAcquired: () => component.deferUpdate().catch(() => {}),
      });
      const manualOutcome = manualResult.outcome;
      if (manualResult.status === "cooldown") {
        const cooldownMs = getAutoManageCooldownMs(discordId);
        const remain =
          formatNextCooldownRemaining(
            Number(session.statusUserMeta.lastAutoManageAttemptAt) || 0,
            cooldownMs
          ) || t("raid-status.sync.cooldownFallback", lang);
        await replyNotice(component, EmbedBuilder, {
          kind: NoticeKind.BUSY,
          title: t("raid-status.sync.cooldownTitle", lang),
          description: t("raid-status.sync.cooldownDescription", lang),
          fields: [{ name: t("raid-status.sync.cooldownRemainingLabel", lang), value: remain, inline: true }],
          tip: t("raid-status.sync.cooldownTip", lang),
        }).catch(() => {});
        return noRedraw();
      }

      const reloaded = manualResult.userDoc;
      if (reloaded && Array.isArray(reloaded.accounts)) {
        await reloadViewerAccounts(reloaded);
        session.statusUserMeta = buildStatusUserMeta(session.userDoc, manualOutcome);
      } else {
        session.statusUserMeta = {
          ...session.statusUserMeta,
          piggybackOutcome: manualOutcome,
        };
      }

      await redrawMessage().catch(() => {});

      const followupPayload = buildManualSyncFollowupPayload(manualOutcome, lang);
      if (followupPayload) await followUpNotice(component, EmbedBuilder, followupPayload).catch(() => {});
      return noRedraw();
    },

    [STATUS_COMPONENT_ACTION.localSyncAction]: async (component) => {
      const parsed = parseLocalSyncViewCustomId(component.customId);
      if (!parsed) return noRedraw();

      // Narrowing to one roster only changes what renders · no job work.
      // The session holds the filter so a later refresh of the same preview
      // does not lose it; the stateless surfaces read it back out of the
      // select value.
      if (parsed.action === "roster") {
        const value = firstSelectValue(component, FILTER_ALL_ROSTERS);
        if (value === FILTER_ALL_ROSTERS) {
          session.localSyncRosterFilter = null;
          return redraw();
        }
        const picked = Number(value);
        if (!Number.isFinite(picked)) return noRedraw();
        session.localSyncRosterFilter = picked;
        return redraw();
      }

      const result = await runLocalSyncAction(parsed);
      if (!result.ok) {
        if (result.reason === "notOwner") {
          await followUpNotice(component, EmbedBuilder, {
            kind: NoticeKind.GUARD,
            title: t("local-sync-discord.notOwnerTitle", lang),
            description: t("local-sync-discord.notOwner", lang),
            tip: t("local-sync-discord.notOwnerTip", lang),
          }).catch(() => {});
        }
        // A vanished job still redraws · refreshing pulls whatever
        // preview replaced it instead of stranding the stale card.
        session.localSyncSnapshot = await refreshLocalSyncSnapshot();
        return redraw();
      }

      // Applying writes raid progress, so the merged account list the
      // raid and gold views read from is stale until it is reloaded.
      if (result.applied) {
        await reloadViewerAccounts().catch((err) => {
          console.warn("[raid-status local-sync] reload after apply failed:", err?.message || err);
        });
      }
      session.localSyncSnapshot = await refreshLocalSyncSnapshot({
        jobId: result.job?.jobId || "",
      });
      return redraw();
    },
  };
}

module.exports = {
  createSyncComponentHandlers,
};
