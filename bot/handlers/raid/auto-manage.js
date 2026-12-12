/**
 * handlers/raid/auto-manage.js
 * /raid-auto-manage: user-facing entry to the bible-log clear-sync
 * service. Subactions: on / off / sync / status / local-on /
 * local-off / reset. Wires the slash UI to the underlying core
 * service in services/auto-manage/runtime/core.js and the encounters.db
 * web-companion path in services/local-sync.
 */

"use strict";

const {
  NoticeKind,
  editEmbed,
  editNotice,
  replyEmbed,
  replyNotice,
} = require("../../utils/raid/common/shared");
const { t, getUserLanguage } = require("../../services/i18n");
const { createAutocompleteDispatcher } = require("../../utils/raid/common/autocomplete");
const { createInFlightLoader } = require("../../utils/async/in-flight-loader");
const {
  buildAutoManageAutocompleteChoices,
  buildAutoManageStateNotice,
  getAutoManageStateGate,
  isValidAutoManageAction,
  shouldReadAutoManageState,
} = require("./auto-manage/action-policy");
const {
  createAutoManageBasicActionHandlers,
} = require("./auto-manage/basic-actions");
const {
  createAutoManageCoreActionHandlers,
} = require("./auto-manage/core-actions");

/**
 * Build the /raid-auto-manage command handler factory.
 * @param {object} deps - injected dependencies (discord.js builders,
 *   Mongoose User model, the core auto-manage service handles, local-
 *   sync helpers, cooldown resolvers; see destructure block).
 * @returns {{
 *   handleRaidAutoManageCommand: Function,
 *   handleRaidAutoManageAutocomplete: Function,
 * }} handlers wired into commands.js dispatch + autocomplete maps
 */
function createRaidAutoManageCommand(deps) {
  const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType,
    UI,
    User,
    saveWithRetry,
    ensureFreshWeek,
    normalizeName,
    acquireAutoManageSyncSlot,
    formatAutoManageCooldownRemaining,
    getAutoManageCooldownMs,
    weekResetStartMs,
    gatherAutoManageLogsForUserDoc,
    applyAutoManageCollected,
    isPublicLogDisabledError,
    commitAutoManageOn,
    buildAutoManageSyncReportEmbed,
    buildAutoManageHiddenCharsWarningEmbed,
    stampAutoManageAttempt,
    onAutoManageCollected = null,
  } = deps;
  const basicActionHandlers = createAutoManageBasicActionHandlers({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
    User,
  });
  const coreActionHandlers = createAutoManageCoreActionHandlers({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType,
    User,
    saveWithRetry,
    ensureFreshWeek,
    acquireAutoManageSyncSlot,
    formatAutoManageCooldownRemaining,
    getAutoManageCooldownMs,
    weekResetStartMs,
    gatherAutoManageLogsForUserDoc,
    applyAutoManageCollected,
    isPublicLogDisabledError,
    commitAutoManageOn,
    buildAutoManageSyncReportEmbed,
    buildAutoManageHiddenCharsWarningEmbed,
    stampAutoManageAttempt,
    onAutoManageCollected,
  });
  const actionHandlers = {
    ...basicActionHandlers,
    ...coreActionHandlers,
  };

  const loadAutoManageStateForAutocomplete = createInFlightLoader(
    (discordId) => User.findOne(
      { discordId },
      { language: 1, autoManageEnabled: 1, localSyncEnabled: 1 }
    ).lean(),
    { ttlMs: 1_000, maxEntries: 250 }
  );

  async function handleRaidAutoManageCommand(interaction) {
    const discordId = interaction.user.id;
    const action = interaction.options.getString("action", true);
    const needsStateGate = isValidAutoManageAction(action) && shouldReadAutoManageState(action);
    const stateUser = needsStateGate
      ? await User.findOne(
          { discordId },
          { language: 1, autoManageEnabled: 1, localSyncEnabled: 1 }
        ).lean()
      : null;
    // Slash invoker is the only viewer of every ephemeral reply on this
    // command, so resolve once and thread through every notice + success
    // embed. Reusing stateUser avoids a second User.findOne on cold lang cache.
    const lang = await getUserLanguage(
      discordId,
      needsStateGate ? { UserModel: User, userDoc: stateUser } : { UserModel: User }
    );
    const replyAutoNotice = (options, extras) => replyNotice(interaction, EmbedBuilder, options, extras);
    const replyAutoEmbed = (embed, extras) => replyEmbed(interaction, embed, extras);
    const editAutoNotice = (options, extras) => editNotice(interaction, EmbedBuilder, options, extras);
    const editAutoEmbed = (embed, extras) => editEmbed(interaction, embed, extras);
    const invalidActionNotice = () => ({
      kind: NoticeKind.INPUT,
      title: t("raid-auto-manage.invalid.actionTitle", lang),
      description: t("raid-auto-manage.invalid.actionDescription", lang, { action }),
      tip: t("raid-auto-manage.invalid.actionTip", lang),
    });
    if (!isValidAutoManageAction(action)) {
      await replyAutoNotice(invalidActionNotice());
      return;
    }
    if (needsStateGate) {
      const bibleOn = !!stateUser?.autoManageEnabled;
      const localOn = !!stateUser?.localSyncEnabled;
      const gate = getAutoManageStateGate(action, { bibleOn, localOn });
      if (gate) {
        await replyAutoNotice(buildAutoManageStateNotice(gate.notice, lang));
        return;
      }
    }
    const actionHandler = actionHandlers[action];
    if (actionHandler) {
      await actionHandler({
        interaction,
        discordId,
        lang,
        replyAutoNotice,
        replyAutoEmbed,
        editAutoNotice,
        editAutoEmbed,
      });
      return;
    }
    console.warn(`[raid-auto-manage] no handler registered for action=${action}`);
    await replyAutoNotice(invalidActionNotice());
  }

  const handleRaidAutoManageAutocomplete = createAutocompleteDispatcher("raid-auto-manage", {
    async action(interaction, focused) {
      let user = null;
      let loadedUser = false;
      try {
        user = await loadAutoManageStateForAutocomplete(interaction.user.id);
        loadedUser = true;
      } catch (err) {
        console.warn("[autocomplete] auto-manage state load failed:", err?.message || err);
      }
      const lang = await getUserLanguage(
        interaction.user.id,
        loadedUser ? { UserModel: User, userDoc: user } : { UserModel: User }
      );
      const bibleOn = !!user?.autoManageEnabled;
      const localOn = !!user?.localSyncEnabled;
      const choices = buildAutoManageAutocompleteChoices({
        bibleOn,
        localOn,
        needle: focused.value,
        lang,
        t,
        normalizeName,
      });
      await interaction.respond(choices).catch(() => {});
    },
  });

  return {
    handleRaidAutoManageCommand,
    handleRaidAutoManageAutocomplete,
  };
}

module.exports = {
  createRaidAutoManageCommand,
};
