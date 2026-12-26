"use strict";

const { randomBytes } = require("node:crypto");
const { getCachedUserLanguage, getUserLanguage, t } = require("../../services/i18n");
const { RaidLogError, raidLogErrorCode } = require("../../services/raid-log/errors");
const { buildWaitingComponents, PAGE_STEPS } = require("./log/controls");
const { rosterChoices, buildLogPicker, buildLogSearchModal } = require("./log/picker");
const { buildRaidLogNotice, buildRevokedNotice } = require("./log/notices");
const { buildRecentLoading, buildRecentView } = require("./log/recent-view");
const { buildListView } = require("./log/list-view");

const PICKER_ACTION_TYPES = { search: "isButton", recent_open: "isButton", character: "isStringSelectMenu", submit: "isModalSubmit" };
const CARD_ACTION_TYPES = { picker: "isButton", prev: "isButton", next: "isButton", refresh: "isButton" };
// Each stage accepts only its own controls: the picker, the roster's recent logs, one character's logs.
const ACTION_TYPES = { picker: PICKER_ACTION_TYPES, recent: CARD_ACTION_TYPES, list: { ...CARD_ACTION_TYPES, raid: "isStringSelectMenu" } };
const VIEWS = { picker: buildLogPicker, recent: buildRecentView, list: buildListView };
const RUN_PAGE_STEPS = { prev: -1, next: 1 };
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
    "language accounts.accountName accounts.characters.name accounts.characters.class accounts.characters.itemLevel"
    + " accounts.characters.bibleSerial accounts.characters.bibleCid accounts.characters.bibleRid"
    + " accounts.characters.publicLogDisabled accounts.characters.publicLogDisabledAt",
  ).lean(),
  resolveStoredLanguage = (id, userDoc) => getUserLanguage(id, { UserModel: User, userDoc }),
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
        stage: "picker", ownerId: interaction.user.id, lang, page: 0,
        choices: rosterChoices(userDoc?.accounts), rosterUnavailable,
      };
      remember(state);
      const message = await interaction.editReply(cardOf(state));
      state.messageId = message.id;
    } catch (error) {
      if (state) sessions.delete(state.id);
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      await interaction.editReply({ content: null, embeds: [buildRaidLogNotice(code, { EmbedBuilder, lang })],
        components: [], allowedMentions: { parse: [] } });
    } finally {
      if (state) state.busy = false;
      expireSessions();
    }
  }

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
    try {
      const recent = await recentLogs.load(state.ownerId, accounts, { refresh });
      await advance(interaction, state, { stage: "recent", recent, runPage: 0 });
    } catch (error) {
      // Put the card the loading card replaced back, controls included, before the notice.
      await interaction.editReply(cardOf(state)).catch(restoreError => {
        log.warn(`[raid-log] recent card restore failed: ${restoreError.message}`);
      });
      // Mark the error so handleRaidLogComponent skips its redundant restore editReply.
      error.cardRestored = true;
      throw error;
    }
  }

  const turnPage = (interaction, state, action) => advance(interaction, state, { runPage: state.runPage + RUN_PAGE_STEPS[action] });
  const recentActions = {
    picker: toPicker, prev: turnPage, next: turnPage,
    refresh: (interaction, state) => showRecent(interaction, state, true),
  };

  // The session fields a control of one character's card changes.
  async function listChanges(state, action, value) {
    if (action !== "raid") return { runPage: state.runPage + RUN_PAGE_STEPS[action] };
    if (value === "__more") return { catalog: await logCatalog.more(state.catalog) };
    const step = PAGE_STEPS.get(value);
    if (step) return { raidPage: state.raidPage + step };
    return { raidKey: value === "__all" ? null : value, runPage: 0 };
  }
  // Every change checks that the character still shares logs. Older logs load beside
  // that check, and a character that went private wins over whatever they returned.
  async function changeList(interaction, state, action) {
    const [verified, changes] = await Promise.allSettled([
      logCatalog.verify(state.catalog), listChanges(state, action, interaction.values?.[0]),
    ]);
    const failed = [verified, changes].find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
    await advance(interaction, state, changes.value);
  }
  const listActions = {
    picker: toPicker, prev: changeList, next: changeList, raid: changeList,
    // Refresh reads the newest logs, which is the same check.
    refresh: async (interaction, state) => {
      const catalog = await logCatalog.refresh(state.catalog);
      const kept = catalog.logs.some(entry => entry.raidKey === state.raidKey);
      await advance(interaction, state, { catalog, raidKey: kept ? state.raidKey : null, raidPage: 0, runPage: 0 });
    },
  };

  const STAGE_ACTIONS = { picker: pickerActions, recent: recentActions, list: listActions };

  async function handleRaidLogComponent(interaction) {
    const [, id, revision, action] = String(interaction.customId).split(":");
    const state = sessions.get(id);
    const reject = code => interaction.reply({
      // A missing session (expired, evicted or lost in a restart) has no stored
      // language, so the clicker's cached one answers inside the 3 s window.
      embeds: [buildRaidLogNotice(code, {
        EmbedBuilder,
        lang: state?.lang || getCachedUserLanguage(interaction.user.id),
        owner: state && `<@${state.ownerId}>`,
      })],
      flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    });
    const rejection = PANEL_REJECTIONS.find(({ rejects }) => rejects({ state, interaction, revision, now }));
    if (rejection) return reject(rejection.code);
    const actionTypes = ACTION_TYPES[state.stage];
    const validAction = Object.hasOwn(actionTypes, action) && interaction[actionTypes[action]]?.();
    const { components } = cardOf(state);
    // The search box is a modal, so its answer is not a control of the card.
    const offered = action === "submit" || offersControl(components, action, interaction.values?.[0]);
    if (!validAction || !offered) return reject("invalid_selection");
    // The public message is controlled by its caller throughout. Claim before any await.
    state.busy = true;
    const started = now();
    let waitingShown = false;
    let completed = false;
    try {
      if (action !== "search") {
        // Acknowledge and show progress in one request, before any DB/Bible work.
        // The card's controls stay locked until the result replaces them.
        const waiting = `${t("raid-log.waiting", state.lang)}\n-# ${t("raid-log.waitingHint", state.lang)}`;
        await interaction.update({
          content: waiting,
          components: buildWaitingComponents(components, interaction),
          allowedMentions: { parse: [] },
        });
        waitingShown = true;
      }
      await STAGE_ACTIONS[state.stage][action](interaction, state, action);
      completed = true;
    } catch (error) {
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      if (state.stage === "list" && REVOKING_CODES.has(code)) {
        sessions.delete(id);
        await interaction.editReply({
          content: null, embeds: [buildRevokedNotice(code, {
            EmbedBuilder, lang: state.lang, character: state.catalog.profile.name, className: state.catalog.profile.className,
          })],
          components: [], allowedMentions: { parse: [] },
        });
      } else {
        // The session stayed on the card it showed, so its controls come back as they were.
        if (waitingShown && !error.cardRestored) {
          await interaction.editReply({ content: null, components }).catch(cleanupError => {
            log.warn(`[raid-log] waiting notice cleanup: ${cleanupError.message}`);
          });
        }
        const payload = {
          embeds: [buildRaidLogNotice(code, { EmbedBuilder, lang: state.lang })],
          flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
        };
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
