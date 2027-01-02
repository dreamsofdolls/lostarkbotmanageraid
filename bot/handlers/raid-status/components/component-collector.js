"use strict";

const { t, getUserLanguage } = require("../../../services/i18n");
const {
  NoticeKind,
  deferEphemeralReply,
  deferOrWarn,
  editNotice,
  followUpNotice,
  replyNotice,
} = require("../../../utils/raid/common/shared");
const {
  STATUS_COMPONENT_ACTION,
  getStatusComponentRoute,
} = require("./component-routes");
const { createStatusRedraw } = require("../view/redraw");

const LIVE_SNAPSHOT_ACTIONS = new Set([
  STATUS_COMPONENT_ACTION.prev,
  STATUS_COMPONENT_ACTION.next,
  STATUS_COMPONENT_ACTION.raidFilter,
  STATUS_COMPONENT_ACTION.rosterFilter,
  STATUS_COMPONENT_ACTION.viewToggle,
  STATUS_COMPONENT_ACTION.taskCharFilter,
  STATUS_COMPONENT_ACTION.goldChars,
  STATUS_COMPONENT_ACTION.goldSubView,
  STATUS_COMPONENT_ACTION.goldEarnersView,
  STATUS_COMPONENT_ACTION.goldVisibilityChars,
]);

/**
 * Attach interaction handlers and release live subscriptions when the view expires.
 * @param {object} options - Session state, render callbacks and Discord message.
 * @param {() => void} [options.onEnd] - Release active session resources.
 * @returns {{collector: object, isEnded: Function}} View lifecycle.
 */
function attachRaidStatusComponentCollector({
  EmbedBuilder,
  User,
  interaction,
  message,
  lang,
  sessionMs,
  buildCurrentEmbeds,
  buildEmbedAndCanvas,
  buildComponents,
  componentRouteHandlers,
  refreshStateIfStale,
  onEnd = null,
  // The session's shared redraw (view/redraw.js); built here when not given.
  redrawMessage = null,
}) {
  const collector = message.createMessageComponentCollector({ time: sessionMs });
  let collectorEnded = false;
  const redrawCard = redrawMessage || createStatusRedraw({
    interaction,
    buildEmbedAndCanvas,
    buildComponents,
    isSessionEnded: () => collectorEnded,
  });

  // Presses are acknowledged as they come and acted on in that order. Their
  // acknowledgements can overtake each other, and "next" right after a menu
  // pick would then move the page before the pick is read.
  let lastAcknowledged = Promise.resolve();

  async function routeOwnerComponent(component) {
    const route = getStatusComponentRoute(component.customId || "");
    if (!route) return;

    if (route.editDriven) {
      const acknowledged = deferOrWarn("[raid-status component]", component.deferUpdate());
      lastAcknowledged = lastAcknowledged.then(() => acknowledged);
      const deferred = await lastAcknowledged;
      if (!deferred) return;
    }

    // Navigation and read-only filters should render from a recent Mongo
    // snapshot. Refresh only on interaction, with session-level TTL and
    // in-flight coalescing, so idle collectors never poll the database.
    if (LIVE_SNAPSHOT_ACTIONS.has(route.action)) {
      await refreshStateIfStale().catch((err) => {
        console.warn(
          "[raid-status component] live snapshot refresh failed:",
          err?.message || err
        );
      });
    }

    const handler = componentRouteHandlers[route.action];
    if (!handler) return;

    const result = await handler(component);
    if (!route.redraw || result?.redraw === false) return;

    await redrawCard().catch((err) => {
      console.warn("[raid-status component] edit failed:", err?.message || err);
    });
  }

  collector.on("collect", async (component) => {
    if (component.user.id !== interaction.user.id) {
      const deferred = await deferOrWarn("[raid-status component] non-owner", deferEphemeralReply(component));
      if (!deferred) return;

      let clickerLang = lang;
      try {
        clickerLang = await getUserLanguage(component.user.id, { UserModel: User });
      } catch (err) {
        console.warn("[raid-status component] non-owner language lookup failed:", err?.message || err);
      }
      await editNotice(component, EmbedBuilder, {
        kind: NoticeKind.GUARD,
        title: t("raid-status.sync.noControlTitle", clickerLang),
        description: t("raid-status.sync.noControlDescription", clickerLang),
        tip: t("raid-status.sync.noControlTip", clickerLang),
      }).catch(() => {});
      return;
    }

    // Collector events bypass the interaction router's error handling, and
    // process-lifecycle exits the bot on any unhandled rejection.
    try {
      await routeOwnerComponent(component);
    } catch (err) {
      console.error(`[raid-status component] ${component.customId} failed:`, err);
      const sendNotice = component.deferred || component.replied ? followUpNotice : replyNotice;
      await sendNotice(component, EmbedBuilder, {
        kind: NoticeKind.FAILURE,
        title: t("raid-status.sync.buttonFailedTitle", lang),
        description: t("raid-status.sync.buttonFailedDescription", lang),
        tip: t("raid-status.sync.buttonFailedTip", lang),
      }).catch(() => {});
    }
  });

  collector.on("end", async () => {
    collectorEnded = true;
    if (typeof onEnd === "function") {
      try {
        onEnd();
      } catch (err) {
        console.warn("[raid-status] collector cleanup failed:", err?.message || err);
      }
    }
    try {
      const expiredFooter = t("raid-status.expiredFooter", lang, {
        seconds: sessionMs / 1000,
      });
      const embeds = buildCurrentEmbeds().map((embed) => EmbedBuilder.from(embed));
      // The footer goes on the last embed, the bottom of the message.
      embeds[embeds.length - 1].setFooter({ text: expiredFooter });
      await redrawCard.finish({
        embeds,
        components: buildComponents(true),
        attachments: [],
      });
    } catch {
      // Interaction token may have expired.
    }
  });

  return {
    collector,
    isEnded: () => collectorEnded,
  };
}

module.exports = {
  attachRaidStatusComponentCollector,
};
