"use strict";

const { randomBytes } = require("node:crypto");
const { getCachedUserLanguage, getUserLanguage, t } = require("../../services/i18n");
const { parseRaidLogSource, normalizeCharacterName } = require("../../services/raid-log/source");
const { RaidLogError, raidLogErrorCode } = require("../../services/raid-log/errors");
const { MAX_IMAGE_BYTES } = require("../../services/raid-log/capture");
const {
  buildLogComponents, buildLogEmbeds, buildWaitingComponents, openRaidLogs, PAGE_SIZE, PAGE_STEPS,
} = require("./log/view");
const { tabsForPlayer } = require("../../services/raid-log/tabs");
const { rosterChoices, pickerOptions, buildLogPicker, buildLogSearchModal } = require("./log/picker");
const { buildRaidLogNotice, buildRevokedNotice } = require("./log/notices");
const { buildRecentLoading, buildRecentView, recentOptions } = require("./log/recent-view");

const PICKER_ACTION_TYPES = { search: "isButton", recent_open: "isButton", character: "isStringSelectMenu", submit: "isModalSubmit" };
const RECENT_ACTION_TYPES = { picker: "isButton", recent_refresh: "isButton", recent: "isStringSelectMenu" };
const LOG_ACTION_TYPES = {
  tab_prev: "isButton", tab_next: "isButton", bracketed: "isButton", reset: "isButton",
  player: "isStringSelectMenu", raid: "isStringSelectMenu", log: "isStringSelectMenu", tab: "isStringSelectMenu",
};
// Each stage accepts only its own controls.
const ACTION_TYPES = { picker: PICKER_ACTION_TYPES, recent: RECENT_ACTION_TYPES, log: LOG_ACTION_TYPES };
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
// "timeout" says nothing about which capture step or Bible call ran out.
function describeFailure(error) {
  const details = [
    error.stage && `stage=${error.stage}`,
    error.cause?.message && error.cause.message.split("\n")[0],
  ].filter(Boolean);
  return details.length ? ` (${details.join("; ")})` : "";
}

// A menu value must be one the card offered.
function requireOption(options, value) {
  if (!options.some(option => option.value === value)) throw new RaidLogError("invalid_selection");
}

/**
 * @param {object} options Discord builders, data services and session limits
 * @returns {{ handleRaidLogCommand: Function, handleRaidLogComponent: Function }} public log handlers
 */
function createRaidLogCommand({
  EmbedBuilder, AttachmentBuilder, MessageFlags, UI, User, captureRaidLog, logCatalog, recentLogs,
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
  const embeds = (state, result) => buildLogEmbeds(state, result, builders);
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
  async function render(interaction, state, refresh = false) {
    try {
      const captureStarted = now();
      const result = await captureRaidLog(state.selected.url, {
        view: "full", tab: state.tab, bracketed: state.bracketed, player: state.player, useCache: true, refresh,
      });
      const captureMs = now() - captureStarted;
      const limit = interaction.attachmentSizeLimit || MAX_IMAGE_BYTES;
      if (result.images.some(image => image.buffer.length > limit)) throw new RaidLogError("too_large");
      const { images, ...metadata } = result;
      state.result = { ...metadata, images: images.map(image => ({ filename: image.filename })) };
      const uploadStarted = now();
      const message = await interaction.editReply({
        content: null, embeds: embeds(state, state.result), components: buildLogComponents(state),
        attachments: [], files: images.map(image => new AttachmentBuilder(image.buffer, { name: image.filename })), allowedMentions: { parse: [] },
      });
      log.info(`[raid-log] rendered id=${state.selected.id} player=${state.player?.id || "team"} tab=${state.tab} images=${images.length} bracketed=${state.bracketed} cached=${Boolean(result.cached)} queueMs=${result.queueMs || 0} captureMs=${captureMs} uploadMs=${now() - uploadStarted}`);
      return message;
    } catch (error) {
      // The notice links the log being opened; the session still points at the previous one.
      error.logUrl = state.selected.url;
      throw error;
    }
  }

  // The session takes the change only once `show` has put its card on screen;
  // a failed edit leaves the session on the card still showing.
  async function advance(state, changes, show) {
    const next = { ...state, ...changes, revision: state.revision + 1 };
    await show(next);
    Object.assign(state, next);
  }

  // Resolve against the owner's latest saved roster, never another member's
  // shared/manager-accessible accounts or a stale array index.
  async function requireSavedCharacter(state, matches) {
    const fresh = await loadCaller(state.ownerId);
    if (!rosterChoices(fresh?.accounts).some(matches)) throw new RaidLogError("roster_changed");
  }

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
      const message = await interaction.editReply(buildLogPicker(state, builders));
      state.messageId = message.id;
    } catch (error) {
      if (state) sessions.delete(state.id);
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      await interaction.editReply({ content: null, embeds: [buildRaidLogNotice(code, { EmbedBuilder, lang })],
        components: [], files: [], attachments: [], allowedMentions: { parse: [] } });
    } finally {
      if (state) state.busy = false;
      expireSessions();
    }
  }

  const pickerActions = {
    search: (interaction, state) => interaction.showModal(buildLogSearchModal(state)),
    recent_open: (interaction, state) => {
      // The button is on the picker only when there are saved characters.
      if (!state.choices.length) throw new RaidLogError("invalid_selection");
      return showRecent(interaction, state, false);
    },
    submit: (interaction, state) => openLog(interaction, state, interaction.fields.getTextInputValue("character")),
  };

  async function selectCharacter(interaction, state, action) {
    if (Object.hasOwn(pickerActions, action)) return pickerActions[action](interaction, state);
    const value = interaction.values?.[0];
    requireOption(pickerOptions(state), value);
    const step = PAGE_STEPS.get(value);
    if (step) return advance(state, { page: state.page + step }, next => interaction.editReply(buildLogPicker(next, builders)));
    const choice = state.choices[Number(value)];
    await requireSavedCharacter(state, entry => entry.key === choice.key);
    await openLog(interaction, state, choice.name);
  }

  // Opens the panel on the character's newest log, or on logId when given.
  async function openLog(interaction, state, name, logId) {
    const source = parseRaidLogSource({ character: name });
    const catalog = await logCatalog.open(source.character, { logId });
    const selected = logId ? catalog.logs.find(entry => entry.id === logId) : catalog.logs[0];
    if (!selected) throw new RaidLogError("invalid_selection");
    const logIndex = openRaidLogs({ catalog, selected }).findIndex(entry => entry.id === selected.id);
    await advance(state, {
      stage: "log", expires: now() + sessionMs, catalog, selected, tab: "damage", player: null, bracketed: true,
      raidPage: 0, logPage: Math.floor(logIndex / PAGE_SIZE), choices: [], recent: null,
    }, next => render(interaction, next));
  }

  async function showRecent(interaction, state, refresh) {
    const accounts = (await loadCaller(state.ownerId))?.accounts;
    // The loading card has no controls; busy stays held until the result replaces it.
    await interaction.editReply(buildRecentLoading(state, recentLogs.countCandidates(accounts), builders));
    try {
      const recent = await recentLogs.load(state.ownerId, accounts, { refresh });
      await advance(state, { stage: "recent", recent, expires: now() + sessionMs },
        next => interaction.editReply(buildRecentView(next, builders)));
    } catch (error) {
      // Put the card the loading card replaced back, controls included, before the notice.
      await interaction.editReply(state.stage === "recent" ? buildRecentView(state, builders) : buildLogPicker(state, builders))
        .catch(restoreError => {
          log.warn(`[raid-log] recent card restore failed: ${restoreError.message}`);
        });
      // Mark the error so handleRaidLogComponent skips its redundant restore editReply.
      error.cardRestored = true;
      throw error;
    }
  }

  async function handleRecent(interaction, state, action) {
    if (action === "recent_refresh") return showRecent(interaction, state, true);
    if (action === "picker") {
      return advance(state, { stage: "picker", recent: null }, next => interaction.editReply(buildLogPicker(next, builders)));
    }
    const value = interaction.values?.[0];
    requireOption(recentOptions(state), value);
    const entry = state.recent.entries[Number(value)];
    // As with the roster menu, the character must still be in the caller's saved roster.
    const name = normalizeCharacterName(entry.character);
    await requireSavedCharacter(state, choice => normalizeCharacterName(choice.name) === name);
    await openLog(interaction, state, entry.character, entry.id);
  }

  function stepTab(state, direction) {
    const tabs = Object.keys(tabsForPlayer(state.player, state.result));
    return { tab: tabs[tabs.indexOf(state.tab) + direction] };
  }
  const viewSelections = {
    bracketed: state => ({ bracketed: !state.bracketed }),
    reset: () => ({ player: null, tab: "damage", bracketed: true }),
    tab_prev: state => stepTab(state, -1),
    tab_next: state => stepTab(state, 1),
    tab: (state, value) => ({ tab: value }),
    player: (state, value) => ({ player: state.result.players?.find(entry => entry.id === value) || null, tab: "damage" }),
  };

  function validateLogControl(components, action, value) {
    const control = components.flatMap(row => row.toJSON().components)
      .find(component => component.custom_id.endsWith(`:${action}`));
    if (!control || control.disabled) throw new RaidLogError("invalid_selection");
    if (control.options) requireOption(control.options, value);
  }

  // The session fields a log-panel control changes.
  async function applySelection(state, action, value) {
    if (Object.hasOwn(viewSelections, action)) return viewSelections[action](state, value);
    if (value === "__refresh") {
      const catalog = await logCatalog.refresh(state.catalog);
      // Keep the active historical log selectable even at the history limit.
      if (!catalog.logs.some(entry => entry.id === state.selected.id)) catalog.logs = [...catalog.logs.slice(0, -1), state.selected];
      const selected = catalog.logs.find(entry => entry.id === state.selected.id);
      return { catalog, selected, raidPage: 0, logPage: 0 };
    }
    if (value === "__more") return { catalog: await logCatalog.more(state.catalog) };
    const pageKey = action === "raid" ? "raidPage" : "logPage";
    const step = PAGE_STEPS.get(value);
    if (step) return { [pageKey]: state[pageKey] + step };
    const selected = action === "raid"
      ? state.catalog.logs.find(entry => entry.raidKey === value)
      : openRaidLogs(state).find(entry => entry.id === value);
    if (!selected) throw new RaidLogError("invalid_selection");
    const changes = { selected };
    if (selected.id !== state.selected.id) Object.assign(changes, { player: null, tab: "damage" });
    if (action === "raid") changes.logPage = 0;
    return changes;
  }

  async function changeView(interaction, state, action, currentComponents) {
    const value = interaction.values?.[0];
    validateLogControl(currentComponents || buildLogComponents(state), action, value);
    // Refresh re-reads the log list itself, so it skips the separate privacy check.
    const refreshing = action === "raid" && value === "__refresh";
    const loadingMore = action === "raid" && value === "__more";
    let changes;
    if (loadingMore) {
      // Overlap privacy verification with fetching the next page while still
      // enforcing revocation before any newly fetched page is rendered.
      // applySelection stays the one place that knows what `__more` loads.
      const [verifyResult, selectionResult] = await Promise.allSettled([
        logCatalog.verify(state.catalog),
        applySelection(state, action, value),
      ]);
      if (verifyResult.status === "rejected") throw verifyResult.reason;
      if (selectionResult.status === "rejected") throw selectionResult.reason;
      changes = selectionResult.value;
    } else {
      if (!refreshing) await logCatalog.verify(state.catalog);
      changes = await applySelection(state, action, value);
    }
    await advance(state, changes, next => {
      const changed = next.tab !== state.tab || next.bracketed !== state.bracketed || next.selected.id !== state.selected.id || next.player?.id !== state.player?.id;
      if (changed || refreshing) return render(interaction, next, refreshing);
      return interaction.editReply({ content: null, embeds: embeds(next, next.result), components: buildLogComponents(next), allowedMentions: { parse: [] } });
    });
  }

  const stages = { picker: selectCharacter, recent: handleRecent, log: changeView };

  // The controls of the card the session is showing.
  function cardComponents(state) {
    if (state.stage === "picker") return buildLogPicker(state, builders).components;
    if (state.stage === "recent") return buildRecentView(state, builders).components;
    return buildLogComponents(state);
  }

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
    if (!validAction) return reject("invalid_selection");
    // The public message is controlled by its caller throughout. Claim before any await.
    state.busy = true;
    const started = now();
    let waitingShown = false;
    let completed = false;
    let currentComponents;
    try {
      if (action !== "search") {
        // Acknowledge and show progress in one request, before any DB/Bible work.
        // The card's controls stay locked until the result replaces them.
        currentComponents = cardComponents(state);
        const waiting = `${t("raid-log.waiting", state.lang)}\n-# ${t("raid-log.waitingHint", state.lang)}`;
        await interaction.update({
          content: waiting,
          components: buildWaitingComponents(currentComponents, interaction),
          allowedMentions: { parse: [] },
        });
        waitingShown = true;
      }
      await stages[state.stage](interaction, state, action, currentComponents);
      completed = true;
    } catch (error) {
      const code = raidLogErrorCode(error);
      log.warn(`[raid-log] ${code}: ${error.message}${describeFailure(error)}`);
      if (state.stage === "log" && REVOKING_CODES.has(code)) {
        sessions.delete(id);
        await interaction.editReply({
          content: null, embeds: [buildRevokedNotice(code, {
            EmbedBuilder, lang: state.lang, character: state.catalog.profile.name, className: state.catalog.profile.className,
          })],
          attachments: [], files: [], components: buildLogComponents(state, true), allowedMentions: { parse: [] },
        });
      } else {
        // The session stayed on the card it showed, so its controls come back as they were.
        if (waitingShown && !error.cardRestored) {
          await interaction.editReply({ content: null, components: currentComponents || cardComponents(state) }).catch(cleanupError => {
            log.warn(`[raid-log] waiting notice cleanup: ${cleanupError.message}`);
          });
        }
        const payload = {
          embeds: [buildRaidLogNotice(code, { EmbedBuilder, lang: state.lang, logUrl: error.logUrl })],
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
