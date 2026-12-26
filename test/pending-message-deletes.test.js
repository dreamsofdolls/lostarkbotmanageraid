"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createPendingMessageDeleteService,
} = require("../bot/services/raid/schedulers/pending-message-delete-scheduler");
const {
  createChannelAnnouncementPoster,
} = require("../bot/services/raid/channel-announcements");

function createFakePendingDeleteModel() {
  const rows = new Map();
  return {
    rows,
    async updateOne(filter, update) {
      const prev = rows.get(filter.messageId) || {};
      rows.set(filter.messageId, { ...prev, messageId: filter.messageId, ...update.$set });
    },
    async deleteOne(filter) {
      rows.delete(filter.messageId);
    },
    find(query) {
      const cutoff = query?.deleteAt?.$lte?.getTime?.() ?? Infinity;
      const matched = [...rows.values()]
        .filter((row) => row.deleteAt.getTime() <= cutoff)
        .sort((a, b) => a.deleteAt.getTime() - b.deleteAt.getTime());
      return {
        sort() { return this; },
        limit(n) {
          this._limited = matched.slice(0, n);
          return this;
        },
        async lean() {
          return (this._limited || matched).map((row) => ({ ...row }));
        },
      };
    },
  };
}

test("persisted auto-delete survives a bot restart and sweeps the expired message once due", async () => {
  const PendingMessageDelete = createFakePendingDeleteModel();
  let now = Date.UTC(2026, 11, 15, 3, 40, 0); // 10:40 VN
  const timers = [];

  // Process 1: posts the Chaos Gate reminder at 10:40 VN with 21m TTL, then restarts at 10:49 VN
  // before the in-memory timer ever fires.
  const process1 = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => now,
    setTimeoutFn: (fn, delay) => {
      timers.push({ fn, delay });
      return { unref() {} };
    },
  });
  const postChannelAnnouncement = createChannelAnnouncementPoster({
    scheduleMessageDelete: process1.scheduleMessageDelete,
  });

  const channel = {
    id: "chan-1",
    guildId: "guild-1",
    send: async () => ({
      id: "msg-1040",
      channelId: "chan-1",
      guildId: "guild-1",
      delete: async () => { throw new Error("process 1 timer should not fire after restart"); },
    }),
  };

  await postChannelAnnouncement(channel, "Chaos Gate at 11:00", 20 * 60 * 1000, "world-event reminder");
  assert.equal(PendingMessageDelete.rows.size, 1);
  assert.equal(PendingMessageDelete.rows.get("msg-1040").deleteAt.getTime(), now + 20 * 60 * 1000);
  assert.equal(timers.length, 1);

  // Process 2 boots at 10:49 VN: message is not due yet, so sweep does nothing.
  now = Date.UTC(2026, 11, 15, 3, 49, 0);
  const deletedIds = [];
  const client = {
    channels: {
      cache: new Map(),
      fetch: async (id) => ({
        id,
        messages: {
          delete: async (msgId) => { deletedIds.push(msgId); },
        },
      }),
    },
  };
  const process2 = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => now,
  });

  const beforeDue = await process2.sweepDuePendingDeletes(client);
  assert.deepEqual(beforeDue, { checked: 0, deleted: 0, cleared: 0, deferred: 0 });
  assert.deepEqual(deletedIds, []);
  assert.equal(PendingMessageDelete.rows.size, 1);

  // At 11:01 VN, process 2 sweeps and deletes the pre-restart Chaos Gate message + clears DB row.
  now = Date.UTC(2026, 11, 15, 4, 1, 0);
  const afterDue = await process2.sweepDuePendingDeletes(client);
  assert.deepEqual(afterDue, { checked: 1, deleted: 1, cleared: 0, deferred: 0 });
  assert.deepEqual(deletedIds, ["msg-1040"]);
  assert.equal(PendingMessageDelete.rows.size, 0);
});

test("in-process timer deletes the message on schedule and removes its persisted record", async () => {
  const PendingMessageDelete = createFakePendingDeleteModel();
  let scheduledCallback = null;
  const service = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => 1_000_000,
    setTimeoutFn: (fn) => { scheduledCallback = fn; },
  });

  let deleted = false;
  await service.scheduleMessageDelete({
    sent: {
      id: "msg-timer",
      channelId: "chan-2",
      guildId: "guild-2",
      delete: async () => { deleted = true; },
    },
    ttlMs: 5_000,
    logTag: "maintenance",
  });

  assert.equal(PendingMessageDelete.rows.size, 1);
  scheduledCallback();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(deleted, true);
  assert.equal(PendingMessageDelete.rows.size, 0);
});

test("sweep clears terminal Discord errors (10008/50013) and retains transient failures for retry", async () => {
  const PendingMessageDelete = createFakePendingDeleteModel();
  const now = 2_000_000;
  PendingMessageDelete.rows.set("msg-gone", {
    messageId: "msg-gone",
    channelId: "chan-1",
    deleteAt: new Date(now - 1000),
  });
  PendingMessageDelete.rows.set("msg-transient", {
    messageId: "msg-transient",
    channelId: "chan-1",
    deleteAt: new Date(now - 500),
  });

  const warnings = [];
  const service = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => now,
    log: { warn: (...args) => warnings.push(args) },
  });

  const client = {
    channels: {
      cache: new Map([
        ["chan-1", {
          id: "chan-1",
          messages: {
            delete: async (id) => {
              if (id === "msg-gone") throw Object.assign(new Error("Unknown Message"), { code: 10008 });
              throw new Error("socket hang up");
            },
          },
        }],
      ]),
    },
  };

  const result = await service.sweepDuePendingDeletes(client);
  assert.deepEqual(result, { checked: 2, deleted: 0, cleared: 1, deferred: 1 });
  assert.equal(PendingMessageDelete.rows.has("msg-gone"), false);
  assert.equal(PendingMessageDelete.rows.has("msg-transient"), true);
  assert.equal(warnings.length, 1);
});

test("scheduleMessageDelete falls back to the local timer when Mongo persistence fails", async () => {
  let scheduledCallback = null;
  const warnings = [];
  const service = createPendingMessageDeleteService({
    PendingMessageDelete: {
      updateOne: async () => { throw new Error("mongo unavailable"); },
      deleteOne: async () => {},
    },
    setTimeoutFn: (fn) => { scheduledCallback = fn; },
    log: { warn: (...args) => warnings.push(args) },
  });

  let deleted = false;
  await service.scheduleMessageDelete({
    sent: { id: "msg-fb", channelId: "chan-fb", delete: async () => { deleted = true; } },
    ttlMs: 1_000,
    logTag: "world-event reminder",
  });

  assert.equal(warnings.length, 1);
  scheduledCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deleted, true);
});

test("sweep backs off persistent non-terminal failures so newer due deletes are not starved", async () => {
  const PendingMessageDelete = createFakePendingDeleteModel();
  let now = 5_000_000;

  for (let i = 0; i < 50; i += 1) {
    PendingMessageDelete.rows.set(`stuck-${i}`, {
      messageId: `stuck-${i}`,
      channelId: "chan-1",
      deleteAt: new Date(now - 60_000 + i),
    });
  }
  PendingMessageDelete.rows.set("fresh-due", {
    messageId: "fresh-due",
    channelId: "chan-1",
    deleteAt: new Date(now - 1000),
  });

  const deletedIds = [];
  const client = {
    channels: {
      cache: new Map([
        ["chan-1", {
          id: "chan-1",
          messages: {
            delete: async (id) => {
              if (id.startsWith("stuck-")) throw new Error("transient 503");
              deletedIds.push(id);
            },
          },
        }],
      ]),
    },
  };

  const service = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => now,
    log: { warn: () => {} },
  });

  // First sweep hits the 50 oldest failing entries and pushes their deleteAt forward by 5m.
  const first = await service.sweepDuePendingDeletes(client);
  assert.deepEqual(first, { checked: 50, deleted: 0, cleared: 0, deferred: 50 });
  assert.equal(PendingMessageDelete.rows.get("stuck-0").deleteAt.getTime(), now + 5 * 60 * 1000);

  // Next 1-minute sweep advances past the backed-off rows and deletes fresh-due.
  now += 60_000;
  const second = await service.sweepDuePendingDeletes(client);
  assert.deepEqual(second, { checked: 1, deleted: 1, cleared: 0, deferred: 0 });
  assert.deepEqual(deletedIds, ["fresh-due"]);
  assert.equal(PendingMessageDelete.rows.has("fresh-due"), false);
});

test("scheduleMessageDelete unrefs its in-process timer handle so graceful shutdown is not held open", async () => {
  const PendingMessageDelete = createFakePendingDeleteModel();
  let unrefCalls = 0;
  const service = createPendingMessageDeleteService({
    PendingMessageDelete,
    nowMs: () => 1_000_000,
    setTimeoutFn: () => ({
      unref() {
        unrefCalls += 1;
      },
    }),
  });

  await service.scheduleMessageDelete({
    sent: { id: "msg-unref", channelId: "chan-unref", delete: async () => {} },
    ttlMs: 30 * 60 * 1000,
    logTag: "weekly-reset",
  });

  assert.equal(unrefCalls, 1);
});
