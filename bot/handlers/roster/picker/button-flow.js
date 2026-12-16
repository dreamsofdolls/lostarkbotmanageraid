"use strict";

const {
  authorizePickerSession,
  clearPickerSession,
  handlePickerSessionTimeout,
} = require("../../../utils/raid/roster-picker");
const { NoticeKind } = require("../../../utils/raid/common/shared");
const {
  getRosterPickerRoute,
} = require("./picker-routes");

async function replyStaleRosterPicker({
  interaction,
  User,
  getUserLanguage,
  buildNoticeEmbed,
  EmbedBuilder,
  MessageFlags,
  t,
  titleKey,
  descriptionKey,
  tipKey,
}) {
  const clickerLang = await getUserLanguage(interaction.user.id, { UserModel: User });
  await interaction.reply({
    embeds: [
      buildNoticeEmbed(EmbedBuilder, {
        kind: NoticeKind.EXPIRED,
        title: t(titleKey, clickerLang),
        description: t(descriptionKey, clickerLang),
        tip: tipKey ? t(tipKey, clickerLang) : undefined,
      }),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

/**
 * Resolve a picker button press to its session, answering a stale card
 * (expired notice) or a press by someone else (guard notice) itself.
 * @param {object} args - Discord and i18n dependencies, the custom id prefix,
 *   the session map, and the copy keys of the two refusals
 * @returns {Promise<{handled: boolean, route: object|null, action: string, sessionId: string, session: object|null}>}
 *   handled=true means a notice already answered the press
 */
async function loadRosterPickerButtonContext({
  interaction,
  prefix,
  sessions,
  User,
  getUserLanguage,
  buildNoticeEmbed,
  EmbedBuilder,
  MessageFlags,
  t,
  staleTitleKey,
  staleDescriptionKey,
  staleTipKey,
  authTitleKey,
  authDescriptionKey,
  authTipKey,
}) {
  const route = getRosterPickerRoute(interaction.customId, { prefix });
  const action = route?.action || "";
  const sessionId = route?.sessionId || "";
  const session = sessions.get(sessionId);
  if (!session) {
    await replyStaleRosterPicker({
      interaction,
      User,
      getUserLanguage,
      buildNoticeEmbed,
      EmbedBuilder,
      MessageFlags,
      t,
      titleKey: staleTitleKey,
      descriptionKey: staleDescriptionKey,
      tipKey: staleTipKey,
    });
    return { handled: true, route, action, sessionId, session: null };
  }

  const denied = await authorizePickerSession({
    interaction,
    session,
    User,
    getUserLanguage,
    buildNoticeEmbed,
    EmbedBuilder,
    MessageFlags,
    t,
    titleKey: authTitleKey,
    descriptionKey: authDescriptionKey,
    tipKey: authTipKey,
  });
  if (denied) return { handled: true, route, action, sessionId, session };

  return { handled: false, route, action, sessionId, session };
}

/**
 * Flip every character a dropdown submit picked. Values are option indexes
 * as strings; repeats and indexes outside the session (a card drawn for an
 * older session state) are ignored.
 * @param {{chars: object[], selectedIndices: Set<number>}} session
 * @param {string[]} values
 * @returns {boolean} whether any character flipped
 */
function flipRosterPickerIndices(session, values) {
  const indexes = new Set(
    (values || [])
      .map((value) => Number(value))
      .filter((index) => Number.isInteger(index) && index >= 0 && index < session.chars.length)
  );
  for (const index of indexes) {
    if (session.selectedIndices.has(index)) session.selectedIndices.delete(index);
    else session.selectedIndices.add(index);
  }
  return indexes.size > 0;
}

async function handleRosterPickerPick({
  interaction,
  session,
  buildSelectionEmbed,
  buildSelectionComponents,
}) {
  if (!flipRosterPickerIndices(session, interaction.values)) {
    await interaction.deferUpdate().catch(() => {});
    return;
  }
  await interaction.update({
    embeds: [buildSelectionEmbed(session)],
    components: buildSelectionComponents(session),
  });
}

async function handleRosterPickerCancel({
  interaction,
  sessions,
  sessionId,
  session,
  buildCancelledEmbed,
}) {
  clearPickerSession(sessions, sessionId);
  await interaction.update({
    embeds: [buildCancelledEmbed(session)],
    components: [],
  });
}

// Actions that redraw or close the picker; confirm is left to the caller.
const NAVIGATION_HANDLERS = Object.freeze({
  pick: handleRosterPickerPick,
  cancel: handleRosterPickerCancel,
});

async function handleRosterPickerNavigationAction({
  interaction,
  context,
  sessions,
  buildSelectionEmbed,
  buildSelectionComponents,
  buildCancelledEmbed,
}) {
  const handler = Object.hasOwn(NAVIGATION_HANDLERS, context.action)
    ? NAVIGATION_HANDLERS[context.action]
    : null;
  if (!handler) return false;
  const { sessionId, session } = context;
  await handler({
    interaction,
    sessions,
    sessionId,
    session,
    buildSelectionEmbed,
    buildSelectionComponents,
    buildCancelledEmbed,
  });
  return true;
}

/**
 * Confirm-button guard shared by the /raid-add-roster + /raid-edit-roster
 * pickers. Runs the two pre-persist gates (empty selection, per-account cap)
 * in identical order, replying with the clicker's localized warning on
 * failure, then defers the component update and clears the in-flight session
 * so the caller can go straight to the DB write.
 * @param {object} args - see destructure. `keyPrefix` selects the locale
 *   namespace ("raid-add-roster" | "raid-edit-roster"); `noSelectionVars`
 *   threads extra copy vars (edit passes the accountName).
 * @returns {Promise<{handled: boolean, selectedChars: object[]|null}>}
 *   handled=true means a guard already replied and the caller must return;
 *   otherwise selectedChars holds the confirmed picks (session deferred + cleared).
 */
async function guardPickerConfirm({
  interaction,
  session,
  sessions,
  sessionId,
  EmbedBuilder,
  MessageFlags,
  t,
  buildNoticeEmbed,
  maxChars,
  keyPrefix,
  noSelectionVars = {},
}) {
  if (session.selectedIndices.size === 0) {
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(EmbedBuilder, {
          kind: NoticeKind.INPUT,
          title: t(`${keyPrefix}.confirm.noSelectionTitle`, session.lang),
          description: t(`${keyPrefix}.confirm.noSelectionDescription`, session.lang, noSelectionVars),
          tip: t(`${keyPrefix}.confirm.noSelectionTip`, session.lang),
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return { handled: true, selectedChars: null };
  }

  // Selected chars in display order (index = CP-rank) so the saved-embed list
  // reads naturally. Cap defensively at maxChars: the picker is already capped
  // at PICKER_MAX_OPTIONS, but a future bump there must not silently overflow
  // the per-account storage cap.
  const selectedChars = selectedRosterPickerChars(session);
  if (selectedChars.length > maxChars) {
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(EmbedBuilder, {
          kind: NoticeKind.INPUT,
          title: t(`${keyPrefix}.confirm.capExceededTitle`, session.lang, { cap: maxChars }),
          description: t(`${keyPrefix}.confirm.capExceededDescription`, session.lang, {
            cap: maxChars,
            count: selectedChars.length,
          }),
          tip: t(`${keyPrefix}.confirm.capExceededTip`, session.lang),
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return { handled: true, selectedChars: null };
  }

  // Clear the session synchronously before awaiting deferUpdate so a rapid
  // double-click cannot re-enter the confirm path mid-write. Defer before the
  // DB write because saveWithRetry can exceed the 3s ack window if Mongo is slow.
  clearPickerSession(sessions, sessionId);
  await interaction.deferUpdate();
  return { handled: false, selectedChars };
}

function selectedRosterPickerChars(session) {
  return Array.from(session.selectedIndices)
    .sort((a, b) => a - b)
    .map((i) => session.chars[i])
    .filter(Boolean);
}

/**
 * Render an active roster picker session into its deferred reply, clearing the
 * session on edit failure and arming its expiration timer once shown.
 * @param {object} args
 * @returns {Promise<void>}
 */
async function mountRosterPickerSession({
  interaction,
  sessions,
  sessionId,
  session,
  buildSelectionEmbed,
  buildSelectionComponents,
  buildExpiredEmbed,
  logTag,
  ttlMs,
}) {
  try {
    await interaction.editReply({
      embeds: [buildSelectionEmbed(session)],
      components: buildSelectionComponents(session),
    });
  } catch (err) {
    clearPickerSession(sessions, sessionId);
    throw err;
  }

  session.expireTimer = setTimeout(
    () => handlePickerSessionTimeout({
      sessions,
      sessionId,
      interaction,
      buildExpiredEmbed,
      logTag,
    }),
    ttlMs
  );
}

/**
 * Resolve a roster picker button press through session lookup, authorization,
 * and navigation actions (pick/cancel). Returns null when already handled;
 * otherwise returns the button context for confirm handling.
 * @param {object} args
 * @returns {Promise<object | null>}
 */
async function resolveRosterPickerConfirmContext({
  interaction,
  prefix,
  sessions,
  User,
  getUserLanguage,
  buildNoticeEmbed,
  EmbedBuilder,
  MessageFlags,
  t,
  staleTitleKey,
  staleDescriptionKey,
  staleTipKey,
  authTitleKey,
  authDescriptionKey,
  authTipKey,
  buildSelectionEmbed,
  buildSelectionComponents,
  buildCancelledEmbed,
}) {
  const context = await loadRosterPickerButtonContext({
    interaction,
    prefix,
    sessions,
    User,
    getUserLanguage,
    buildNoticeEmbed,
    EmbedBuilder,
    MessageFlags,
    t,
    staleTitleKey,
    staleDescriptionKey,
    staleTipKey,
    authTitleKey,
    authDescriptionKey,
    authTipKey,
  });
  if (context.handled) return null;

  const navigationHandled = await handleRosterPickerNavigationAction({
    interaction,
    context,
    sessions,
    buildSelectionEmbed,
    buildSelectionComponents,
    buildCancelledEmbed,
  });
  return navigationHandled ? null : context;
}

module.exports = {
  flipRosterPickerIndices,
  loadRosterPickerButtonContext,
  handleRosterPickerNavigationAction,
  mountRosterPickerSession,
  resolveRosterPickerConfirmContext,
  guardPickerConfirm,
  selectedRosterPickerChars,
};
