"use strict";

const {
  NoticeKind,
  buildKeyedNotice,
  buildNoticeEmbed,
  buildRosterNotFoundNotice,
  deferEphemeralReply,
  editEmbed,
  editNotice,
  normalizeName,
  replyNotice,
} = require("../../utils/raid/common/shared");
const {
  authorizePickerSession,
  buildTogglePickerComponents,
  clearPickerSession,
  handlePickerSessionTimeout,
  newPickerSessionId,
} = require("../../utils/raid/roster-picker");
const {
  createAutocompleteDispatcher,
  getRosterMatches,
  truncateChoice,
} = require("../../utils/raid/common/autocomplete");
const { t, getUserLanguage } = require("../../services/i18n");
const {
  ROSTER_PICKER_ACTION,
  getRosterPickerRoute,
} = require("./picker/picker-routes");
const {
  SESSION_TTL_MS,
  GOLD_EARNER_CAP_PER_ACCOUNT,
  PICKER_MAX_OPTIONS,
} = require("./gold-earner/constants");
const {
  pickInitialSelection,
  buildPickerCharacters,
} = require("./gold-earner/selection");
const { findAccountByName } = require("../../utils/user-doc");
const { createGoldEarnerRenderers } = require("./gold-earner/render");
const { countedGoldEarners } = require("../../utils/raid/common/character");

function createRaidGoldEarnerCommand({
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  UI,
  User,
  saveWithRetry,
  loadUserForAutocomplete,
}) {
  const sessions = new Map();
  const {
    buildSelectionEmbed,
    buildSelectionComponents,
    buildExpiredEmbed,
    buildCancelledEmbed,
    buildSavedEmbed,
  } = createGoldEarnerRenderers({
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UI,
    t,
    buildTogglePickerComponents,
  });

  function editPickerNotice(interaction, notice, extras = {}) {
    return editNotice(interaction, EmbedBuilder, notice, extras);
  }

  // A notice whose copy lives at `raid-gold-earner.<stem>{Title,Description,Tip}`.
  function goldEarnerNotice(kind, stem, lang, vars) {
    return buildKeyedNotice({ kind, keyBase: `raid-gold-earner.${stem}`, lang, vars });
  }

  const handleRaidGoldEarnerAutocomplete = createAutocompleteDispatcher("raid-gold-earner", {
    async roster(interaction, focused) {
      const userDoc = await loadUserForAutocomplete(interaction.user.id);
      // The doc already read for the rosters carries the language, so the
      // label costs no second read.
      const lang = await getUserLanguage(interaction.user.id, { UserModel: User, userDoc });
      const choices = getRosterMatches(userDoc, focused.value || "").map((account) => {
        const total = Array.isArray(account.characters) ? account.characters.length : 0;
        const label = t("raid-gold-earner.autocomplete.rosterChoice", lang, {
          name: account.accountName,
          earners: countedGoldEarners(account.characters).size,
          total,
        });
        return truncateChoice(label, account.accountName);
      });
      await interaction.respond(choices).catch(() => {});
    },
  });

  async function handleRaidGoldEarnerCommand(interaction) {
    const discordId = interaction.user.id;
    const rosterInput = interaction.options.getString("roster", true).trim();
    await deferEphemeralReply(interaction);

    if (!rosterInput) {
      const lang = await getUserLanguage(discordId, { UserModel: User });
      await editPickerNotice(interaction, goldEarnerNotice(NoticeKind.INPUT, "notice.missingRoster", lang));
      return;
    }

    const userQuery = User.findOne({ discordId }, null, { lean: true });
    const userDoc = await (typeof userQuery?.select === "function"
      ? userQuery
          .select("language accounts.accountName accounts.characters.id accounts.characters.name accounts.characters.class accounts.characters.itemLevel accounts.characters.isGoldEarner")
          .lean()
      : userQuery);
    const lang = await getUserLanguage(discordId, { UserModel: User, userDoc });
    const target = findAccountByName(userDoc, rosterInput, normalizeName);

    if (!target) {
      await editPickerNotice(interaction, buildRosterNotFoundNotice(rosterInput, lang));
      return;
    }

    const allChars = Array.isArray(target.characters) ? target.characters : [];
    if (allChars.length === 0) {
      await editPickerNotice(interaction, goldEarnerNotice(NoticeKind.EMPTY, "notice.empty", lang, {
        accountName: target.accountName,
      }));
      return;
    }

    const { chars: pickerChars, overflowCount } = buildPickerCharacters(allChars);
    const sessionId = newPickerSessionId();
    const session = {
      sessionId,
      callerId: discordId,
      lang,
      accountName: target.accountName,
      chars: pickerChars,
      selectedIndices: pickInitialSelection(pickerChars),
      overflowCount,
      timer: null,
    };
    sessions.set(sessionId, session);

    try {
      await editEmbed(interaction, buildSelectionEmbed(session), {
        components: buildSelectionComponents(session),
      });
    } catch (err) {
      clearPickerSession(sessions, sessionId, { timerField: "timer" });
      throw err;
    }

    session.timer = setTimeout(
      () => handlePickerSessionTimeout({
        sessions,
        sessionId,
        interaction,
        buildExpiredEmbed,
        logTag: "raid-gold-earner",
        timerField: "timer",
      }),
      SESSION_TTL_MS
    );
  }

  async function renderStaleSession(interaction) {
    await interaction.deferUpdate();
    const clickerLang = await getUserLanguage(interaction.user.id, { UserModel: User });
    await editPickerNotice(interaction, goldEarnerNotice(NoticeKind.EXPIRED, "expired.staleSession", clickerLang), {
      components: [],
    }).catch(() => {});
  }

  async function enforceSessionOwner(interaction, session) {
    return authorizePickerSession({
      interaction,
      session,
      User,
      getUserLanguage,
      buildNoticeEmbed,
      EmbedBuilder,
      MessageFlags,
      t,
      titleKey: "raid-gold-earner.auth.notYourSessionTitle",
      descriptionKey: "raid-gold-earner.auth.notYourSessionDescription",
      tipKey: "raid-gold-earner.auth.notYourSessionTip",
    }).catch(() => true);
  }

  async function handleToggleAction(interaction, route, session) {
    const idx = route.index;
    if (!Number.isInteger(idx) || idx < 0 || idx >= session.chars.length) {
      await interaction.deferUpdate().catch(() => {});
      return;
    }

    if (session.selectedIndices.has(idx)) {
      session.selectedIndices.delete(idx);
    } else {
      if (session.selectedIndices.size >= GOLD_EARNER_CAP_PER_ACCOUNT) {
        await replyNotice(interaction, EmbedBuilder, {
          kind: NoticeKind.INPUT,
          title: t("raid-gold-earner.capWarn.title", session.lang, {
            cap: GOLD_EARNER_CAP_PER_ACCOUNT,
          }),
          description: t("raid-gold-earner.capWarn.description", session.lang, {
            cap: GOLD_EARNER_CAP_PER_ACCOUNT,
          }),
          tip: t("raid-gold-earner.capWarn.tip", session.lang),
        }).catch(() => {});
        return;
      }
      session.selectedIndices.add(idx);
    }

    await interaction.update({
      embeds: [buildSelectionEmbed(session)],
      components: buildSelectionComponents(session),
    }).catch(() => {});
  }

  async function persistGoldEarnerSelection(session) {
    const selectedIds = new Set(
      Array.from(session.selectedIndices)
        .map((index) => session.chars[index]?.id)
        .filter(Boolean)
    );
    const pickerCharIds = new Set(session.chars.map((character) => character.id));
    let savedNames = [];
    let rosterMissing = false;

    await saveWithRetry(async () => {
      const doc = await User.findOne({ discordId: session.callerId });
      // The roster can be removed, or renamed by a background refresh, while
      // the picker is open; saving nothing must not read as a success.
      const account = findAccountByName(doc, session.accountName, normalizeName);
      rosterMissing = !account;
      if (!account) return;

      const itemLevelByName = new Map();
      const out = [];
      for (const character of account.characters || []) {
        itemLevelByName.set(character.name, Number(character.itemLevel) || 0);
        if (!pickerCharIds.has(character.id)) continue;
        character.isGoldEarner = selectedIds.has(character.id);
        if (character.isGoldEarner) out.push(character.name);
      }

      out.sort((a, b) => (itemLevelByName.get(b) || 0) - (itemLevelByName.get(a) || 0));
      savedNames = out;
      await doc.save();
    });

    return rosterMissing ? null : savedNames;
  }

  async function handleConfirmAction(interaction, session, sessionId) {
    clearPickerSession(sessions, sessionId, { timerField: "timer" });
    await interaction.deferUpdate();
    let savedNames;
    try {
      savedNames = await persistGoldEarnerSelection(session);
    } catch (err) {
      console.error("[raid-gold-earner confirm] save failed:", err?.message || err);
      // This card has never shown the error text, so it gains no detail field.
      await editPickerNotice(interaction, {
        kind: NoticeKind.FAILURE,
        title: t("raid-gold-earner.saveFail.title", session.lang),
        description: t("raid-gold-earner.saveFail.description", session.lang),
        tip: t("raid-gold-earner.saveFail.tip", session.lang),
      }, {
        components: [],
      }).catch(() => {});
      return;
    }
    if (savedNames === null) {
      await editPickerNotice(interaction, goldEarnerNotice(NoticeKind.EXPIRED, "notice.gone", session.lang, {
        rosterName: session.accountName,
      }), {
        components: [],
      }).catch(() => {});
      return;
    }

    await editEmbed(interaction, buildSavedEmbed(session, savedNames), {
      components: [],
    }).catch(() => {});
  }

  async function handleRaidGoldEarnerButton(interaction) {
    const route = getRosterPickerRoute(interaction.customId, { prefix: "gold-earner" });
    const sessionId = route?.sessionId || "";
    const session = sessions.get(sessionId);

    if (!session) {
      await renderStaleSession(interaction);
      return;
    }

    if (await enforceSessionOwner(interaction, session)) {
      return;
    }

    const pickerActionHandlers = {
      [ROSTER_PICKER_ACTION.toggle]: () => handleToggleAction(interaction, route, session),
      [ROSTER_PICKER_ACTION.cancel]: async () => {
        clearPickerSession(sessions, sessionId, { timerField: "timer" });
        await interaction.update({
          embeds: [buildCancelledEmbed(session)],
          components: [],
        }).catch(() => {});
      },
      [ROSTER_PICKER_ACTION.confirm]: () => handleConfirmAction(interaction, session, sessionId),
    };

    const handler = route ? pickerActionHandlers[route.action] : null;
    if (!handler) {
      await interaction.deferUpdate().catch(() => {});
      return;
    }
    await handler();
  }

  return {
    handleRaidGoldEarnerCommand,
    handleRaidGoldEarnerAutocomplete,
    handleRaidGoldEarnerButton,
    __test: {
      sessions,
      pickInitialSelection,
    },
  };
}

module.exports = {
  createRaidGoldEarnerCommand,
  GOLD_EARNER_CAP_PER_ACCOUNT,
  PICKER_MAX_OPTIONS,
};
