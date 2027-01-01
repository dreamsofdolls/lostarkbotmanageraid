"use strict";

const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");
const { createRaidLogCommand } = require("../../bot/handlers/raid/log");
const { CLASS_EMOJI_MAP } = require("../../bot/models/Class");
const { silentLog } = require("./silent-log");

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 8, 27, 12, 0);

// Sets emojis in one of the maps the startup bootstrap fills, and restores it after the test.
function withEmojis(t, map, emojis) {
  const saved = { ...map };
  Object.assign(map, emojis);
  t.after(() => {
    for (const name of Object.keys(emojis)) if (!(name in saved)) delete map[name];
    Object.assign(map, saved);
  });
}
const withClassIcons = (t, icons) => withEmojis(t, CLASS_EMOJI_MAP, icons);

/**
 * A dealer's catalog log, `hours` hours old; each log of the default raid is a run of its own.
 * @param {string} id
 * @param {number} hours
 * @param {object} [extra] fields to replace
 * @returns {object}
 */
function logEntry(id, hours, extra = {}) {
  return {
    id, url: `https://lostark.bible/logs/${id}`, character: "Qiylyn", raidKey: "kazeros", raidLabel: "Kazeros", gate: "G2",
    difficulty: "Hard", timestamp: NOW - hours * HOUR, duration: 90_000, spec: "Wind Fury", itemLevel: 1775, combatPower: 6911.75,
    dps: 1.06e9, ndps: 386e6, percentile: 0.99, normalizedPercentile: 0.98, contributionPercentile: null, rContribution: null,
    buffs: [0.963, 0.934, 0.802, 0.328], isDead: false, isBus: false, ...extra,
  };
}
const SERCA = { raidKey: "serca", raidLabel: "Serca" };
const HORIZON = { raidKey: "horizon", raidLabel: "Horizon" };
const DEFAULT_LOGS = [logEntry("new", 1), logEntry("old", 2), logEntry("serca", 3, SERCA)];

/**
 * The /raid-log handlers over a fake catalog and Discord message, with every call recorded in `events`.
 * With a `User` model the handlers read and save the caller through it; else the fixture stands in for both.
 */
function fixture({ lang = "vi", accounts = [], logs = DEFAULT_LOGS, profile = { name: "Qiylyn", className: "Aeromancer" }, hasMore = false,
  sessionMs, maxSessions, now, logCatalog: catalogOverride, log = silentLog, User } = {}) {
  const events = [];
  let payload, modal, openFailure, verifyFailure, beforeVerify, beforeOpen, loadFailure, recentResult, modeFailure;
  let failEdit = false;
  let userDoc = { language: lang, accounts };
  const edits = [];
  const failWith = error => { if (error) throw error; };
  const logCatalog = catalogOverride || {
    open: async name => { events.push(["open", name]); await beforeOpen?.(); failWith(openFailure); return { profile, logs, page: 1, hasMore }; },
    verify: async () => { events.push("verify"); await beforeVerify?.(); failWith(verifyFailure); },
    more: async current => { events.push("more"); return { ...current, hasMore: false, logs: [...current.logs, logEntry("extra", 90, HORIZON)] }; },
    refresh: async current => { events.push("refresh"); failWith(verifyFailure); return { ...current, logs: [logEntry("latest", 0), ...current.logs] }; },
  };
  const editReply = async next => {
    events.push("edit");
    if (failEdit) throw new Error("Discord unavailable");
    edits.push(next);
    payload = { ...payload, ...next };
    return { id: "message" };
  };
  const handlers = createRaidLogCommand({
    EmbedBuilder, MessageFlags, UI: { colors: { progress: 0xfee75c, neutral: 0x5865f2 } }, log,
    logCatalog, sessionMs, maxSessions, now,
    recentLogs: {
      countCandidates: list => list.flatMap(account => account.characters).length,
      load: async (ownerId, list, options) => {
        events.push(["recent", ownerId, options]);
        if (recentResult instanceof Error) throw recentResult;
        return recentResult;
      },
    },
    ...(User ? { User } : {
      loadCaller: async id => { events.push(["load", id]); failWith(loadFailure); return userDoc; },
      resolveStoredLanguage: async (id, doc) => { assert.equal(doc, userDoc); return lang; },
      saveScoreMode: async () => failWith(modeFailure),
    }),
  });
  const slash = { user: { id: "author" }, guildId: "guild", channelId: "channel",
    deferReply: async options => { assert.deepEqual(options, {}); events.push("ack"); }, editReply };
  const flat = () => payload.components.flatMap(row => row.toJSON().components);
  function component(action, value, overrides = {}) {
    const controls = flat();
    const customId = action === "submit" ? modal.custom_id
      : controls.find(c => c.custom_id.endsWith(`:${action}`))?.custom_id || controls[0].custom_id.replace(/:[^:]+$/, `:${action}`);
    const interaction = {
      user: { id: "someone-else" }, guildId: "guild", channelId: "channel", message: { id: "message" },
      customId, values: value === undefined ? undefined : [value],
      fields: { getTextInputValue: name => { assert.equal(name, "character"); return value; } },
      showModal: async next => { modal = next.toJSON(); events.push(["modal", modal]); },
      update: async next => { events.push("ack-update"); await editReply(next); interaction.replied = true; }, editReply,
      reply: async reply => events.push(["reply", reply]), followUp: async reply => events.push(["followUp", reply]),
      ...overrides,
    };
    return interaction;
  }
  const open = () => handlers.handleRaidLogCommand(slash);
  const click = interaction => handlers.handleRaidLogComponent(interaction);
  const owner = (action, value, overrides) => component(action, value, { user: slash.user, ...overrides });
  const search = async (name = "Qiylyn") => { await click(owner("search")); await click(owner("submit", name)); };
  return {
    events, handlers, slash, component, owner, open, search, click, run: async () => { await open(); await search(); },
    get payload() { return payload; }, get modal() { return modal; }, get edits() { return edits; },
    set recentResult(value) { recentResult = value; }, set openFailure(error) { openFailure = error; },
    set verifyFailure(error) { verifyFailure = error; }, set beforeVerify(fn) { beforeVerify = fn; },
    set failEdit(value) { failEdit = value; }, set beforeOpen(fn) { beforeOpen = fn; },
    set userDoc(value) { userDoc = value; }, set loadFailure(value) { loadFailure = value; },
    set modeFailure(error) { modeFailure = error; },
  };
}
const control = (f, action) => f.payload.components.flatMap(row => row.toJSON().components).find(c => c.custom_id.endsWith(`:${action}`));
// The embed as Discord receives it.
const card = f => JSON.parse(JSON.stringify(f.payload.embeds[0]));
// The ids of the logs the card links, top to bottom.
const linkedLogs = f => [...JSON.stringify(card(f).fields || []).matchAll(/bible\/logs\/([A-Za-z0-9_-]+)/g)].map(match => match[1]);
// How often the fake catalog or service was asked for `name`.
const eventCount = (f, name) => f.events.filter(event => event === name || event[0] === name).length;

// Title and description of the notice card a reply, follow-up or edit carries.
function noticeText(payload) {
  const { title, description } = payload.embeds[0].toJSON();
  return `${title}\n${description}`;
}
// The notice text of the last reply or follow-up.
const lastNotice = f => noticeText(f.events.at(-1)[1]);

module.exports = { fixture, logEntry, HOUR, NOW, SERCA, HORIZON, control, card, linkedLogs, eventCount, noticeText, lastNotice, withClassIcons, withEmojis };
