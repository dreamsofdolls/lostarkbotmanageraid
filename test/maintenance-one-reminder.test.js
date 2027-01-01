"use strict";

// A new maintenance reminder takes the place of the one before it, so a
// channel never shows two countdowns at once.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createChannelAnnouncementPoster } = require("../bot/services/raid/channel-announcements");
const { createMaintenanceSchedulerService } = require("../bot/services/raid/schedulers/maintenance-scheduler");
const { createPendingMessageDeleteService } = require("../bot/services/raid/schedulers/pending-message-delete-scheduler");

const START = Date.UTC(2026, 3, 22, 7, 0); // Wednesday 00:00 PDT
const MINUTE = 60_000;
const silent = { log() {}, warn() {}, error() {} };

function pendingModel() {
  const rows = [];
  const fits = (row, { channelId, logTag, messageId, deleteAt }) => (
    (!channelId || row.channelId === channelId)
    && (!logTag || logTag.test(row.logTag))
    && (!messageId || (typeof messageId === "string" ? row.messageId === messageId : row.messageId !== messageId.$ne))
    && (!deleteAt || row.deleteAt <= deleteAt.$lte)
  );
  const change = (filter, { $set }) => rows.filter((row) => fits(row, filter)).forEach((row) => Object.assign(row, $set));
  return {
    rows,
    async updateOne(filter, update) {
      if (!rows.some((row) => fits(row, filter))) rows.push({ messageId: filter.messageId });
      change(filter, update);
    },
    async updateMany(filter, update) { change(filter, update); },
    async deleteOne({ messageId }) { rows.splice(rows.findIndex((row) => row.messageId === messageId), 1); },
    find(filter) {
      const query = { sort: () => query, limit: () => query, lean: async () => rows.filter((row) => fits(row, filter)).map((row) => ({ ...row })) };
      return query;
    },
  };
}

function setup({ setTimeoutFn = () => null } = {}) {
  let now = START;
  let nextId = 0;
  const shown = [];
  const refuse = new Set();
  const lateDeletes = [];
  const send = async ({ content }) => {
    if (refuse.has("send")) throw new Error("no connection");
    const id = `m${(nextId += 1)}`;
    shown.push({ id, content });
    return { id, channelId: "raid", guildId: "g", delete: async () => lateDeletes.push(id) };
  };
  const channel = {
    id: "raid",
    send,
    messages: {
      async delete(id) {
        if (refuse.has("delete")) throw new Error("busy");
        shown.splice(shown.findIndex((message) => message.id === id), 1);
      },
    },
  };
  const client = {
    channels: { cache: new Map([["raid", channel]]) },
    guilds: { cache: new Map([["g", { channels: { cache: new Map([["raid", channel]]), fetch: async () => null } }]]) },
  };
  const pending = pendingModel();
  const pendingDeletes = createPendingMessageDeleteService({
    PendingMessageDelete: pending, nowMs: () => now, setTimeoutFn, log: silent,
  });
  const post = createChannelAnnouncementPoster({ scheduleMessageDelete: pendingDeletes.scheduleMessageDelete });
  const cfg = {
    guildId: "g",
    raidChannelId: "raid",
    announcements: { maintenanceEarly: { enabled: true }, maintenanceCountdown: { enabled: true } },
  };
  const service = createMaintenanceSchedulerService({
    GuildConfig: { find: () => ({ lean: async () => [cfg] }), findOneAndUpdate: async () => cfg },
    getAnnouncementsConfig: (doc) => doc.announcements,
    getGuildLanguage: async () => "vi",
    postChannelAnnouncement: post,
    deleteReplacedMessages: pendingDeletes.deleteReplacedMessages,
    nowDate: () => new Date(now),
    waitBeforeRetry: async () => {},
  });
  const at = (minutesBefore) => {
    now = START - minutesBefore * MINUTE;
    return service.runMaintenanceTick(client);
  };
  return { at, channel, client, lateDeletes, pending, pendingDeletes, post, refuse, shown };
}

test("each new maintenance reminder replaces the one before it", async () => {
  const { at, pending, shown } = setup();
  for (const minutesBefore of [180, 120, 60, 15, 10, 5, 1]) {
    await at(minutesBefore);
    assert.equal(shown.length, 1, `${minutesBefore} minutes before: ${shown.map(({ id }) => id)}`);
    assert.equal(pending.rows.length, 1);
  }
  assert.equal(shown[0].id, "m7");
});

test("a new reminder leaves every other temporary message alone", async () => {
  const { at, channel, post, shown } = setup();
  await post(channel, "weekly reset", 30 * MINUTE, "weekly-reset");
  await at(15);
  await at(10);
  assert.deepEqual(shown.map(({ id }) => id), ["m1", "m3"]);
});

test("a reminder that could not be sent leaves the one before it standing", async () => {
  const { at, refuse, shown } = setup();
  await at(15);
  refuse.add("send");
  await at(10);
  assert.deepEqual(shown.map(({ id }) => id), ["m1"]);
});

test("an old reminder Discord would not delete goes with a later sweep", async () => {
  const { at, client, pendingDeletes, refuse, shown } = setup();
  await at(15);
  refuse.add("delete");
  await at(10);
  assert.equal(shown.length, 2);
  refuse.clear();
  await at(4); // no slot: only the clock moves
  await pendingDeletes.sweepDuePendingDeletes(client);
  assert.deepEqual(shown.map(({ id }) => id), ["m2"]);
});

test("the timer of a replaced reminder is cancelled, the one on show keeps its own", async () => {
  const soon = (run) => setTimeout(run, 20);
  const { at, lateDeletes } = setup({ setTimeoutFn: soon });
  await at(15);
  await at(10);
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  assert.deepEqual(lateDeletes, ["m2"]);
});
