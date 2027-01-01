"use strict";

const { randomBytes } = require("node:crypto");
const { getCachedUserLanguage, getUserLanguage, t } = require("../../services/i18n");
const { RaidLogError, raidLogErrorCode } = require("../../services/raid-log/errors");
const { parseCharacterName } = require("../../services/raid-log/source");
const { buildWaitingComponents, cardMessage, ALL_RAIDS, OLDER_LOGS, PAGE_STEPS } = require("./log/controls");
const { rosterChoices, buildLogPicker, buildOpeningCard, buildLogSearchModal } = require("./log/picker");
const { buildRaidLogNotice, buildRevokedNotice } = require("./log/notices");
const { buildRecentLoading, buildRecentView } = require("./log/recent-view");
const { buildListView } = require("./log/list-view");

// The card of each stage: the picker, the roster's recent logs, one character's logs.
const VIEWS = { picker: buildLogPicker, recent: buildRecentView, list: buildListView };
// The session fields each control of a card with runs changes.
const RUN_CHANGES = {
  prev: ({ runPage }) => ({ runPage: runPage - 1 }),
  next: ({ runPage }) => ({ runPage: runPage + 1 }),
  mode: ({ bracketed }) => ({ bracketed: !bracketed }),
};
// The character whose logs a click on the picker opens. A typed name is checked before a public card shows it.
const OPENED_NAME = {
  character: (state, { values: [value] }) => state.choices[Number(value)]?.name,
  submit: (state, { fields }) => parseCharacterName(fields.getTextInputValue("character")),
};
// Errors meaning the character stopped sharing logs: the panel becomes a lock card.
const REVOKING_CODES = new Set(["logs_private", "no_logs", "character_mismatch"]);
// Why a click on a panel is refused. The first rule that rejects decides the notice; the missing-session
// rule comes first because the others read the session, and it takes the clock as `now` to read it only then.
const PANEL_REJECTIONS = Object.freeze([
  { code: "expired", rejects: ({ state, now }) => !state || state.expires <= now() },
  {
    code: "invalid_selection",
    rejects: ({ state, interaction }) => state.guildId !== interaction.guildId
      || state.channelId !== interaction.channelId || state.messageId !== interaction.message?.id,
  },
  { code: "owner_only", rejects: ({ state, interaction }) => state.ownerId !== interaction.user.id },
  { code: "panel_busy", rejects: ({ state }) => state.busy },
  { code: "stale", rejects: ({ state, revision }) => String(state.revision) !== revision },
]);

// RaidLogError keeps the underlying failure as its cause; a bare code such as
// "timeout" says nothing about which Bible call ran out.
function describeFailure(error) {
  return error.cause?.message ? ` (${error.cause.message.split("\n")[0]})` : "";
}

// Whether the card on screen offers the control, live and with the chosen value in its menu.
function offersControl(rows, action, value) {
  const control = rows.flatMap(row => row.toJSON().components).find(({ custom_id: id }) => id.endsWith(`:${action}`));
  if (!control || control.disabled) return false;
  return !control.options || control.options.some(option => option.value === value);
}

/**
 * @param {object} options Discord builders, data services and session limits
 * @returns {{ handleRaidLogCommand: Function, handleRaidLogComponent: Function }} public log handlers
 */
function createRaidLogCommand({
  EmbedBuilder, MessageFlags, UI, User, logCatalog, recentLogs,
  loadCaller = id => User.findOne({ discordId: id }).select(
    "language raidLogBracketed accounts.accountName accounts.characters.name accounts.characters.class accounts.characters.itemLevel"
    + " accounts.characters.bibleSerial accounts.characters.bibleCid accounts.characters.bibleRid"
    + " accounts.characters.publicLogDisabled accounts.characters.publicLogDisabledAt",
  ).lean(),
  resolveStoredLanguage = (id, userDoc) => getUserLanguage(id, { UserModel: User, userDoc }),
  // Never creates the document: a first roster starts in Local Sync mode only while its owner has none.
  saveScoreMode = (discordId, raidLogBracketed) => User.updateOne({ discordId }, { $set: { raidLogBracketed } }),
  sessionMs = 15 * 60_000, maxSessions = 64, now = Date.now, log = console,
}) {
  const sessions = new Map();
  let expiryTimer;
  const builders = { EmbedBuilder, UI };
  const cardOf = state => VIEWS[state.stage](state, builders);
  function expireSessions() {
    clearTimeout(expiryTimer);
    const time = now();
    let next = Infinity;
    for (const [id, state] of sessions) {
      // Active handlers still need their state; their finally block rechecks expiry.
      if (state.busy) continue;
      if (state.expires <= time) sessions.delete(id);
      else next = Math.min(next, state.expires);
    }
    if (next < Infinity) {
      expiryTimer = setTimeout(expireSessions, Math.max(1, next - time));
      expiryTimer.unref?.();
    }
  }
  function remember(state) {
    expireSessions();
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions.values()].find(entry => !entry.busy);
      if (!oldest) throw new RaidLogError("busy");
      sessions.delete(oldest.id);
    }
    sessions.set(state.id, state);
  }

  // The session takes the change only once its card is on screen; a failed
  // edit leaves the session on the card still showing.
  async function advance(interaction, state, changes) {
    const next = { ...state, ...changes, revision: state.revision + 1 };
    await interaction.editReply(cardOf(next));
    Object.assign(state, next);
  }
  const toPicker = (interaction, state) => advance(interaction, state, { stage: "picker", catalog: null, recent: null });

  async function handleRaidLogCommand(interaction) {
    await interaction.deferReply({});
    let rosterUnavailable = false;
    const userDoc = await loadCaller(interaction.user.id).catch(error => {
      log.warn(`[raid-log] roster lookup failed: ${error.message}`);
      rosterUnavailable = true;
      return null;
    });
    // undefined = no snapshot, so the stored language is read; null would mean "no user document" and give the default language.
    const lang = await resolveStoredLanguage(interaction.user.id, rosterUnavailable ? undefined : userDoc).catch(() => "vi");
    let state;
    try {
      state = {
        id: randomBytes(8).toString("hex"), revision: 0, expires: now() + sessionMs, busy: true,
        guildId: interaction.guildId, channelId: interaction.channelId,
        stage: "picker", ownerId: interaction.user.id, lang, page: 0, bracketed: userDoc?.raidLogBracketed !== false,
        choices: rosterChoices(userDoc?.accounts), rosterUnavailable,
      };
      remember(state);
      const message = await interaction.editReply(cardOf(state));
      state.messageId = message.id;
    } catch (error) {
      if (state) sessions.delete(state.id);
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      await interaction.editReply(cardMessage(buildRaidLogNotice(code, { EmbedBuilder, lang })));
    } finally {
      if (state) state.busy = false;
      expireSessions();
    }
  }

  const privateNotice = (code, context) => ({
    embeds: [buildRaidLogNotice(code, { EmbedBuilder, ...context })], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
  });

  const pickerActions = {
    search: (interaction, state) => interaction.showModal(buildLogSearchModal(state)),
    recent_open: (interaction, state) => showRecent(interaction, state, false),
    submit: (interaction, state) => openList(interaction, state, interaction.fields.getTextInputValue("character")),
    character: async (interaction, state) => {
      const [value] = interaction.values;
      const step = PAGE_STEPS.get(value);
      if (step) return advance(interaction, state, { page: state.page + step });
      // Resolve against the owner's latest saved roster, never another member's
      // shared/manager-accessible accounts or a stale array index.
      const choice = state.choices[Number(value)];
      const fresh = await loadCaller(state.ownerId);
      if (!rosterChoices(fresh?.accounts).some(entry => entry.key === choice.key)) throw new RaidLogError("roster_changed");
      return openList(interaction, state, choice.name);
    },
  };

  async function openList(interaction, state, name) {
    const catalog = await logCatalog.open(name);
    await advance(interaction, state, { stage: "list", catalog, raidKey: null, raidPage: 0, runPage: 0 });
  }

  async function showRecent(interaction, state, refresh) {
    const accounts = (await loadCaller(state.ownerId))?.accounts;
    // The loading card has no controls; busy stays held until the result replaces it.
    await interaction.editReply(buildRecentLoading(state, recentLogs.countCandidates(accounts), builders));
    const recent = await recentLogs.load(state.ownerId, accounts, { refresh });
    await advance(interaction, state, { stage: "recent", recent, runPage: 0 });
  }

  // The mode the caller switches to opens their next card. A failed save costs only that memory.
  const keepingMode = change => async (interaction, state, action) => {
    await change(interaction, state, action);
    try {
      await saveScoreMode(state.ownerId, state.bracketed);
    } catch (error) {
      log.warn(`[raid-log] score mode not saved: ${error.message}`);
    }
  };

  const changeRecent = (interaction, state, action) => advance(interaction, state, RUN_CHANGES[action](state));
  const recentActions = {
    picker: toPicker, prev: changeRecent, next: changeRecent, mode: keepingMode(changeRecent),
    refresh: (interaction, state) => showRecent(interaction, state, true),
  };

  // The session fields an entry of the raid menu changes.
  async function raidChanges(state, value) {
    if (value === OLDER_LOGS) return { catalog: await logCatalog.more(state.catalog) };
    const step = PAGE_STEPS.get(value);
    if (step) return { raidPage: state.raidPage + step };
    return { raidKey: value === ALL_RAIDS ? null : value, runPage: 0 };
  }
  const listChanges = { ...RUN_CHANGES, raid: raidChanges };
  // Every change checks that the character still shares logs. Older logs load beside
  // that check, and a character that went private wins over whatever they returned.
  async function changeList(interaction, state, action) {
    const [verified, changes] = await Promise.allSettled([
      logCatalog.verify(state.catalog), listChanges[action](state, interaction.values?.[0]),
    ]);
    const failed = [verified, changes].find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
    await advance(interaction, state, changes.value);
  }
  const listActions = {
    picker: toPicker, prev: changeList, next: changeList, mode: keepingMode(changeList), raid: changeList,
    // Refresh reads the newest logs, which is the same check.
    refresh: async (interaction, state) => {
      const catalog = await logCatalog.refresh(state.catalog);
      const kept = catalog.logs.some(entry => entry.raidKey === state.raidKey);
      await advance(interaction, state, { catalog, raidKey: kept ? state.raidKey : null, raidPage: 0, runPage: 0 });
    },
  };

  const stageActions = { picker: pickerActions, recent: recentActions, list: listActions };

  async function handleRaidLogComponent(interaction) {
    const [, id, revision, action] = String(interaction.customId).split(":");
    const state = sessions.get(id);
    // A missing session (expired, evicted or lost in a restart) has no stored
    // language, so the clicker's cached one answers inside the 3 s window.
    const reject = code => interaction.reply(privateNotice(code, {
      lang: state?.lang || getCachedUserLanguage(interaction.user.id),
      owner: state && `<@${state.ownerId}>`,
    }));
    const rejection = PANEL_REJECTIONS.find(({ rejects }) => rejects({ state, interaction, revision, now }));
    if (rejection) return reject(rejection.code);
    const { embeds: [card], components } = cardOf(state);
    // Each stage has its own actions. The search box is a modal, so its answer is not a control of the card.
    const offered = Object.hasOwn(stageActions[state.stage], action)
      && (action === "submit" || offersControl(components, action, interaction.values?.[0]));
    if (!offered) return reject("invalid_selection");
    // The public message is controlled by its caller throughout. Claim before any await.
    state.busy = true;
    const started = now();
    let waitingShown = false;
    let completed = false;
    try {
      if (action !== "search") {
        // Acknowledge and show progress in one request, before any DB/Bible work.
        // The card says so in its own place, with its controls locked, until the result replaces it.
        const name = OPENED_NAME[action]?.(state, interaction);
        const waiting = name
          ? buildOpeningCard(state, name, builders)
          : card.setFooter({ text: `⏳ ${t("raid-log.waiting", state.lang)}` });
        await interaction.update(cardMessage(waiting, buildWaitingComponents(components, interaction)));
        waitingShown = true;
      }
      await stageActions[state.stage][action](interaction, state, action);
      completed = true;
    } catch (error) {
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      if (state.stage === "list" && REVOKING_CODES.has(code)) {
        sessions.delete(id);
        const { name: character, className } = state.catalog.profile;
        await interaction.editReply(cardMessage(buildRevokedNotice(code, { EmbedBuilder, lang: state.lang, character, className })));
      } else {
        // The session stayed on the card it showed, so that card comes back whole.
        if (waitingShown) {
          await interaction.editReply(cardOf(state)).catch(restoreError => {
            log.warn(`[raid-log] card restore failed: ${restoreError.message}`);
          });
        }
        const payload = privateNotice(code, { lang: state.lang });
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
      }
    } finally {
      // Renew the idle lifetime only after a successful action on the current session.
      if (completed && sessions.get(id) === state) state.expires = now() + sessionMs;
      state.busy = false;
      expireSessions();
      log.info(`[raid-log] interaction action=${action} elapsedMs=${now() - started}`);
    }
  }
  return { handleRaidLogCommand, handleRaidLogComponent };
}

module.exports = { createRaidLogCommand };
