"use strict";

const {
  NoticeKind,
  buildDetailField,
  buildErrorDetailField,
  buildNoticeEmbed,
  editNotice: editSharedNotice,
  replyNotice: replySharedNotice,
} = require("../../utils/raid/common/shared");
const {
  handlePickerSessionTimeout,
  newPickerSessionId,
  resolveAdminMention,
} = require("../../utils/raid/roster-picker");
const { t, getUserLanguage } = require("../../services/i18n");
const { describeBibleError } = require("../../services/auto-manage/bible/error-text");
const { BIBLE_ERROR_KIND } = require("../../services/auto-manage/bible/error-kinds");
const {
  guardPickerConfirm,
  handleRosterPickerNavigationAction,
  loadRosterPickerButtonContext,
} = require("./picker/button-flow");
const {
  createAddRosterViewBuilders,
  sessionTitleVars,
} = require("./add/view");
const {
  ROSTER_ICON_UNKNOWN,
  resolveSavedRosterIcon,
} = require("./picker/render");
const {
  createAddRosterPersistence,
} = require("./add/persistence");
const {
  createTargetDmDelivery,
} = require("./add/dm");
const {
  SESSION_TTL_MS,
  PICKER_MAX_OPTIONS,
} = require("./picker/constants");
const { createAddRosterTargetResolver } = require("./add/target");
const {
  buildAddRosterSession,
  buildBibleNameSet,
  findDuplicateByBibleNames,
  findDuplicateBySeed,
} = require("./add/session");
function createAddRosterCommand({
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
  UI,
  User,
  saveWithRetry,
  ensureFreshWeek,
  MAX_CHARACTERS_PER_ACCOUNT,
  fetchRosterCharacters,
  parseCombatScore,
  normalizeName,
  getCharacterName,
  getCharacterClass,
  buildCharacterRecord,
  createCharacterId,
  isManagerId,
  getPrimaryManagerId,
}) {
  const adminMention = resolveAdminMention(getPrimaryManagerId);
  const replyNotice = (interaction, notice) => replySharedNotice(interaction, EmbedBuilder, notice);
  // Replaces a deferred reply or the open picker with one notice.
  const editNotice = (interaction, notice) => editSharedNotice(interaction, EmbedBuilder, notice, {
    content: null,
    components: [],
  });
  // Title and body vars of a notice about a saved account.
  const savedAccountVars = (accountName, characters) => ({
    rosterIcon: resolveSavedRosterIcon(accountName, characters),
    rosterName: accountName,
  });
  // Module-level cache: sessionId -> session state. Lives in process
  // Sessions are memory-only and are discarded on restart. Users can reopen
  // the picker with /raid-add-roster. Random session IDs allow concurrent
  // pickers for one user until each five-minute timer expires.
  const sessions = new Map();

  const {
    buildCancelledEmbed,
    buildExpiredEmbed,
    buildSavedEmbed,
    buildSelectionComponents,
    buildSelectionEmbed,
    buildTargetDMEmbed,
  } = createAddRosterViewBuilders({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    UI,
    t,
  });
  const { tryDeliverTargetDM } = createTargetDmDelivery({
    User,
    getUserLanguage,
    buildTargetDMEmbed,
  });
  const { resolveAddRosterTarget } = createAddRosterTargetResolver({
    isManagerId,
    t,
    replyNotice,
  });
  const { persistSelectedRoster } = createAddRosterPersistence({
    User,
    saveWithRetry,
    ensureFreshWeek,
    normalizeName,
    getCharacterName,
    getCharacterClass,
    buildCharacterRecord,
    createCharacterId,
  });
  async function handleAddRosterCommand(interaction) {
    const callerId = interaction.user.id;
    const seedCharName = interaction.options.getString("name", true).trim();
    const requestedTarget = interaction.options.getUser("target");
    const targetsAnotherUser = Boolean(
      requestedTarget && requestedTarget.id !== callerId
    );
    const targetCanProceed = !targetsAnotherUser || (
      isManagerId(callerId)
      && !requestedTarget.bot
    );

    // Replies on this command use the invoker's locale (Manager or self-add
    // user). Text meant for the target of a Manager add uses the target's
    // locale instead: the ping line on the saved card and the DM (resolved
    // in tryDeliverTargetDM).
    // Self-add can reuse one full user read for language + duplicate checks.
    // Manager-target adds need two different users, so start those independent
    // reads together instead of paying their latency serially.
    const existingUserSelect =
      "language accounts.accountName accounts.characters.name accounts.characters.charName " +
      "accounts.characters.class accounts.characters.className";
    const loadExistingUser = (id) => {
      let query = User.findOne({ discordId: id });
      if (typeof query?.select === "function") query = query.select(existingUserSelect);
      return typeof query?.lean === "function" ? query.lean() : query;
    };
    let lang;
    let existingUser = null;
    if (!targetsAnotherUser) {
      existingUser = await loadExistingUser(callerId);
      lang = await getUserLanguage(callerId, {
        UserModel: User,
        userDoc: existingUser,
      });
    } else if (targetCanProceed) {
      [lang, existingUser] = await Promise.all([
        getUserLanguage(callerId, { UserModel: User }),
        loadExistingUser(requestedTarget.id),
      ]);
    } else {
      lang = await getUserLanguage(callerId, { UserModel: User });
    }

    // The target option lets a Raid Manager register a roster for another
    // user. Data is saved under the target's Discord ID and the option remains
    // manager-gated to prevent unauthorized cross-user writes.
    const target = await resolveAddRosterTarget({ interaction, callerId, lang });
    if (target.handled) return;
    const { targetUser, discordId, actingForOther } = target;

    // Reject if this roster is already saved under this Discord user.
    // Seed name matches either an existing account name or any stored
    // character name → block the add. Users who want to refresh a saved
    // roster should remove it first, per Traine's explicit preference.
    if (existingUser && Array.isArray(existingUser.accounts)) {
      const matched = findDuplicateBySeed({
        accounts: existingUser.accounts,
        seedCharName,
        normalizeName,
        getCharacterName,
      });
      if (matched) {
        const vars = savedAccountVars(matched.accountName, matched.characters);
        await replyNotice(interaction, {
          kind: NoticeKind.INPUT,
          title: t("raid-add-roster.duplicate.preFetchTitle", lang, vars),
          description: t("raid-add-roster.duplicate.preFetchDescription", lang, vars),
          tip: t("raid-add-roster.duplicate.preFetchTip", lang, vars),
        });
        return;
      }
    }

    // Public on purpose, unlike /raid-edit-roster: members in the channel see
    // new rosters being onboarded, and the target of a Manager add can check
    // the roster saved for them.
    await interaction.deferReply();
    // Nothing is known about the seed's class before Bible answers.
    const seedVars = { rosterIcon: ROSTER_ICON_UNKNOWN, rosterName: seedCharName };
    let rosterCharacters;
    try {
      rosterCharacters = await fetchRosterCharacters(seedCharName);
    } catch (error) {
      // A known Bible kind reads as the reason inside the sentence; an
      // unknown error is technical detail and goes to the 🧾 field.
      const { kind, text } = describeBibleError(error, lang);
      const unknown = kind === BIBLE_ERROR_KIND.other;
      await editNotice(interaction, {
        kind: NoticeKind.BUSY,
        title: t("raid-add-roster.fetch.failedTitle", lang, seedVars),
        description: unknown
          ? t("raid-add-roster.fetch.failedUnknown", lang)
          : t("raid-add-roster.fetch.failed", lang, { error: text }),
        fields: unknown ? [buildDetailField(text, lang)] : [],
        tip: t("raid-add-roster.fetch.failedTip", lang),
      });
      return;
    }
    if (rosterCharacters.length === 0) {
      await editNotice(interaction, {
        kind: NoticeKind.EMPTY,
        title: t("raid-add-roster.fetch.emptyTitle", lang, seedVars),
        description: t("raid-add-roster.fetch.empty", lang, seedVars),
        tip: t("raid-add-roster.fetch.emptyTip", lang),
      });
      return;
    }

    // Robust duplicate-roster guard (post-fetch). The pre-fetch guard above
    // only catches seedCharName collisions with accountName / saved char
    // names - it misses the case where the user seeds with a real bible
    // char they haven't saved yet but whose roster already lives under a
    // different accountName. Refusing here, before the picker opens, keeps
    // the "1 bible roster = 1 account/user" invariant that /raid-remove-roster
    // + /raid-set rely on and points users to /raid-edit-roster, the tool for
    // a roster that is already saved.
    // Build the bible name set once: used both for the command-time
    // overlap guard below AND stashed into session.bibleNames so
    // persistSelectedRoster can re-run the same overlap check inside
    // saveWithRetry against the FRESH userDoc (catches the race where
    // a concurrent /raid-add-roster session committed first between command
    // time and Confirm).
    const bibleNameSet = buildBibleNameSet(rosterCharacters, normalizeName);

    if (existingUser && Array.isArray(existingUser.accounts)) {
      const collidingAccount = findDuplicateByBibleNames({
        accounts: existingUser.accounts,
        bibleNameSet,
        normalizeName,
        getCharacterName,
      });
      if (collidingAccount) {
        const vars = savedAccountVars(collidingAccount.accountName, collidingAccount.characters);
        await editNotice(interaction, {
          kind: NoticeKind.INPUT,
          title: t("raid-add-roster.duplicate.postFetchTitle", lang, vars),
          description: t("raid-add-roster.duplicate.postFetchDescription", lang, vars),
          tip: t("raid-add-roster.duplicate.postFetchTip", lang, vars),
        });
        return;
      }
    }

    const sessionId = newPickerSessionId();
    // Default selection: every char shown. Matches Traine's intent
    // ("user này chơi toàn bộ"). Users with alts they don't play
    // untick them in the dropdown before saving.
    const { session, truncated, sortedCount } = buildAddRosterSession({
      sessionId,
      callerId,
      lang,
      targetUser,
      discordId,
      actingForOther,
      seedCharName,
      // Snapshot of the FULL bible roster's normalized char names from
      // this fetch - feeds the race-safe overlap guard inside
      // persistSelectedRoster. NOT just the displayed (capped) chars
      // because two sessions on the same bible roster could each truncate
      // to different windows yet still represent the same roster.
      bibleNameSet,
      rosterCharacters,
      parseCombatScore,
    });
    sessions.set(sessionId, session);

    if (truncated) {
      console.warn(
        `[add-roster] roster ${seedCharName} has ${sortedCount} chars; truncated to ${PICKER_MAX_OPTIONS} for picker.`
      );
    }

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
        logTag: "add-roster",
      }),
      SESSION_TTL_MS
    );
  }

  async function handleAddRosterButton(interaction) {
    // CustomId shape: `add-roster:<action>:<sessionId>` for confirm/cancel
    // buttons and the `pick` character dropdown.
    const context = await loadRosterPickerButtonContext({
      interaction,
      prefix: "add-roster",
      sessions,
      User,
      getUserLanguage,
      buildNoticeEmbed,
      EmbedBuilder,
      MessageFlags,
      t,
      staleTitleKey: "raid-add-roster.expired.staleSessionTitle",
      staleDescriptionKey: "raid-add-roster.expired.staleSessionDescription",
      staleTipKey: "raid-add-roster.expired.staleSessionTip",
      authTitleKey: "raid-add-roster.auth2.notYourPickerTitle",
      authDescriptionKey: "raid-add-roster.auth2.notYourPickerDescription",
      authTipKey: "raid-add-roster.auth2.notYourPickerTip",
    });
    if (context.handled) return;
    const navigationHandled = await handleRosterPickerNavigationAction({
      interaction,
      context,
      sessions,
      buildSelectionEmbed,
      buildSelectionComponents,
      buildCancelledEmbed,
    });
    if (navigationHandled) return;

    const { action, sessionId, session } = context;

    if (action === "confirm") {
      const guard = await guardPickerConfirm({
        interaction,
        session,
        sessions,
        sessionId,
        EmbedBuilder,
        MessageFlags,
        t,
        buildNoticeEmbed,
        maxChars: MAX_CHARACTERS_PER_ACCOUNT,
        keyPrefix: "raid-add-roster",
      });
      if (guard.handled) return;
      const selectedChars = guard.selectedChars;

      let savedAccount;
      try {
        savedAccount = await persistSelectedRoster(session, selectedChars);
      } catch (err) {
        // A concurrent /raid-add-roster session committed the same Bible
        // roster first. Direct the user to /raid-edit-roster.
        if (err?.code === "RACE_DUP_ROSTER") {
          console.warn(
            `[add-roster] race-detected duplicate roster: ${err.collidingAccountName}`
          );
          const vars = savedAccountVars(err.collidingAccountName, err.collidingCharacters);
          await editNotice(interaction, {
            kind: NoticeKind.EXPIRED,
            title: t("raid-add-roster.duplicate.raceTitle", session.lang, vars),
            description: t("raid-add-roster.duplicate.raceDescription", session.lang, vars),
            tip: t("raid-add-roster.duplicate.raceTip", session.lang, vars),
          });
          return;
        }
        console.error(`[add-roster] persist failed:`, err);
        // The reply is public, so the detail field shows in the channel, as
        // the raw error in the sentence did.
        await editNotice(interaction, {
          kind: NoticeKind.FAILURE,
          title: t("raid-add-roster.persistFail.title", session.lang, sessionTitleVars(session)),
          description: t("raid-add-roster.persistFail.description", session.lang, { adminMention }),
          fields: [buildErrorDetailField(err, session.lang)],
          tip: t("raid-add-roster.persistFail.tip", session.lang),
        });
        return;
      }

      // Manager target onboarding: best-effort DM to the target user
      // BEFORE the channel embed lands, so the embed can surface DM
      // delivery status ("📩 Đã DM" / "⚠️ Không DM được"). DM is the
      // primary notification because it persists in the target's inbox.
      // The channel ping remains an audit record and fallback for blocked DMs.
      let dmDelivery = null;
      if (session.actingForOther) {
        const guildName = interaction.guild?.name || null;
        dmDelivery = await tryDeliverTargetDM(
          interaction.client,
          session,
          savedAccount,
          guildName
        );
      }

      // Ping the target user when Manager added on their behalf. Discord
      // ONLY fires notifications for mentions in the message `content`
      // field - mentions inside an embed description don't ping anyone,
      // even with allowedMentions set. Without an explicit content
      // mention here the target wouldn't get any notification despite
      // the embed text saying "đã được Manager add giúp <@target>".
      // Channel ping content uses the TARGET's lang because the ping
      // message is read by the target user (the @mention pulls their
      // attention to the ping; manager already has the embed details).
      let pingContent = null;
      if (session.actingForOther) {
        const targetLang = await getUserLanguage(session.targetId, { UserModel: User });
        pingContent = t("raid-add-roster.saved.managerPing", targetLang, {
          targetId: session.targetId,
          callerId: session.callerId,
          rosterName: savedAccount.accountName,
        });
      }
      await interaction.editReply({
        content: pingContent,
        embeds: [buildSavedEmbed(session, savedAccount, dmDelivery)],
        components: [],
        allowedMentions: session.actingForOther
          ? { users: [session.targetId] }
          : { parse: [] },
      });
    }
  }

  return {
    handleAddRosterCommand,
    handleAddRosterButton,
    // Internals exposed for unit tests in test/raid-add-roster.test.js. Not
    // part of the public contract - runtime callers go through the
    // handlers above. The session map is exposed read-only-by-convention
    // for tests that need to inject a session before exercising Confirm.
    __test: {
      persistSelectedRoster,
      sessions,
    },
  };
}

module.exports = {
  createAddRosterCommand,
};
