/**
 * services/raid/schedulers/pending-message-delete-scheduler.js
 * Restart-durable auto-delete manager for temporary channel announcements.
 *
 * Each expiring post persists `{ messageId, channelId, deleteAt }` in MongoDB
 * AND arms a local timer for exact-time deletion during normal uptime. If the
 * bot restarts before the timer fires, the one-minute sweeper deletes every
 * due message once `deleteAt` passes and clears terminal Discord errors
 * (10008 Unknown Message, 10003 Unknown Channel, 50001/50013 Missing Access).
 */

"use strict";

const { createNonOverlappingIntervalRunner } = require("./scheduler-runner");

const PENDING_DELETE_TICK_MS = 60 * 1000;
const PENDING_DELETE_BATCH_SIZE = 50;
const PENDING_DELETE_RETRY_BACKOFF_MS = 5 * 60 * 1000;
const PENDING_DELETE_SAFETY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Discord API codes where retrying can never succeed: the message or channel
// is already gone, or the bot no longer has permission to touch it.
const TERMINAL_DISCORD_ERROR_CODES = Object.freeze(new Set([
  10003, // Unknown Channel
  10008, // Unknown Message
  50001, // Missing Access
  50013, // Missing Permissions
]));

function isTerminalDiscordError(err) {
  return TERMINAL_DISCORD_ERROR_CODES.has(Number(err?.code));
}

function createPendingMessageDeleteService({
  PendingMessageDelete = null,
  nowMs = () => Date.now(),
  setTimeoutFn = setTimeout,
  log = console,
} = {}) {
  const inFlightIds = new Set();
  // Local timers by message id, so that a message deleted early is not
  // deleted a second time when its timer would have fired.
  const timers = new Map();

  async function clearPendingRecord(messageId) {
    clearTimeout(timers.get(messageId));
    timers.delete(messageId);
    if (!PendingMessageDelete || !messageId) return;
    try {
      await PendingMessageDelete.deleteOne({ messageId });
    } catch (err) {
      log.warn("[pending-delete] record cleanup failed:", err?.message || err);
    }
  }

  async function deferPendingRecord(messageId) {
    if (!PendingMessageDelete || !messageId || typeof PendingMessageDelete.updateOne !== "function") {
      return;
    }
    try {
      await PendingMessageDelete.updateOne(
        { messageId },
        { $set: { deleteAt: new Date(nowMs() + PENDING_DELETE_RETRY_BACKOFF_MS) } }
      );
    } catch (err) {
      log.warn("[pending-delete] record backoff update failed:", err?.message || err);
    }
  }

  /**
   * Persist an auto-delete record and arm an in-process timer for a sent message.
   * @param {{ sent: object, channel?: object, ttlMs: number, logTag?: string }} params
   * @returns {Promise<void>}
   */
  async function scheduleMessageDelete({
    sent,
    channel = null,
    ttlMs,
    logTag = "announcement",
  }) {
    if (!sent || !(ttlMs > 0)) return;

    const messageId = String(sent.id || "").trim();
    const channelId = String(sent.channelId || channel?.id || "").trim();
    const guildId = String(sent.guildId || channel?.guildId || channel?.guild?.id || "").trim() || null;

    if (PendingMessageDelete && messageId && channelId) {
      const deleteAtMs = nowMs() + ttlMs;
      const expiresAtMs = deleteAtMs + PENDING_DELETE_SAFETY_TTL_MS;
      try {
        await PendingMessageDelete.updateOne(
          { messageId },
          {
            $set: {
              channelId,
              guildId,
              deleteAt: new Date(deleteAtMs),
              logTag: String(logTag || "announcement"),
              expiresAt: new Date(expiresAtMs),
            },
          },
          { upsert: true }
        );
      } catch (err) {
        log.warn(`[${logTag}] pending-delete persist failed (using timer fallback):`, err?.message || err);
      }
    }

    const timer = setTimeoutFn(() => {
      void (async () => {
        if (messageId && inFlightIds.has(messageId)) return;
        if (messageId) inFlightIds.add(messageId);
        try {
          await sent.delete();
          await clearPendingRecord(messageId);
        } catch (err) {
          if (isTerminalDiscordError(err)) {
            await clearPendingRecord(messageId);
          }
          // Transient Discord errors keep the persisted record so the sweeper retries it.
        } finally {
          if (messageId) inFlightIds.delete(messageId);
        }
      })();
    }, ttlMs);
    timer?.unref?.();
    if (messageId) timers.set(messageId, timer);
  }

  async function resolveTextChannel(client, channelId) {
    const cached = client?.channels?.cache?.get?.(channelId);
    if (cached) return { ok: true, channel: cached };
    if (typeof client?.channels?.fetch !== "function") {
      return { ok: false, terminal: true };
    }
    try {
      const fetched = await client.channels.fetch(channelId);
      if (!fetched || typeof fetched.messages?.delete !== "function") {
        return { ok: false, terminal: true };
      }
      return { ok: true, channel: fetched };
    } catch (err) {
      return { ok: false, terminal: isTerminalDiscordError(err), err };
    }
  }

  /**
   * Sweep all persisted pending deletes whose `deleteAt <= now`.
   * @param {object} client - Discord client
   * @returns {Promise<{ checked: number, deleted: number, cleared: number, deferred: number }>}
   */
  async function sweepDuePendingDeletes(client) {
    const summary = { checked: 0, deleted: 0, cleared: 0, deferred: 0 };
    if (!PendingMessageDelete || !client) return summary;

    let dueRecords;
    try {
      dueRecords = await PendingMessageDelete.find({
        deleteAt: { $lte: new Date(nowMs()) },
      })
        .sort({ deleteAt: 1 })
        .limit(PENDING_DELETE_BATCH_SIZE)
        .lean();
    } catch (err) {
      log.warn("[pending-delete] due query failed:", err?.message || err);
      return summary;
    }

    for (const record of dueRecords) {
      const messageId = String(record?.messageId || "").trim();
      const channelId = String(record?.channelId || "").trim();
      if (!messageId || !channelId) {
        if (messageId) await clearPendingRecord(messageId);
        continue;
      }
      if (inFlightIds.has(messageId)) continue;

      summary.checked += 1;
      inFlightIds.add(messageId);
      try {
        const resolved = await resolveTextChannel(client, channelId);
        if (!resolved.ok) {
          if (resolved.terminal) {
            await clearPendingRecord(messageId);
            summary.cleared += 1;
          } else {
            await deferPendingRecord(messageId);
            summary.deferred += 1;
          }
          continue;
        }
        if (typeof resolved.channel.messages?.delete !== "function") {
          await clearPendingRecord(messageId);
          summary.cleared += 1;
          continue;
        }
        try {
          await resolved.channel.messages.delete(messageId);
          await clearPendingRecord(messageId);
          summary.deleted += 1;
        } catch (err) {
          if (isTerminalDiscordError(err)) {
            await clearPendingRecord(messageId);
            summary.cleared += 1;
          } else {
            await deferPendingRecord(messageId);
            summary.deferred += 1;
            log.warn(
              `[pending-delete] delete retry deferred message=${messageId} channel=${channelId}:`,
              err?.message || err
            );
          }
        }
      } finally {
        inFlightIds.delete(messageId);
      }
    }

    return summary;
  }

  /**
   * Take down the earlier announcements that a newer one in the same channel
   * replaces. They become due now and go with a sweep, so a delete that
   * Discord refuses is tried again later.
   * @param {object} client - Discord client
   * @param {{ channelId: string, logTag: RegExp, keepMessageId: string }} replaced -
   *   which records to take, and the newer message that stays
   * @returns {Promise<void>}
   */
  async function deleteReplacedMessages(client, { channelId, logTag, keepMessageId }) {
    if (!PendingMessageDelete) return;
    try {
      await PendingMessageDelete.updateMany(
        { channelId, logTag, messageId: { $ne: keepMessageId } },
        { $set: { deleteAt: new Date(nowMs()) } }
      );
    } catch (err) {
      log.warn("[pending-delete] marking replaced messages failed:", err?.message || err);
      return;
    }
    await sweepDuePendingDeletes(client);
  }

  const runner = createNonOverlappingIntervalRunner({
    tickMs: PENDING_DELETE_TICK_MS,
    runTick: sweepDuePendingDeletes,
    overlapMessage: "[pending-delete] previous sweep still running - skipping overlap",
    errorMessage: "[pending-delete] sweep tick failed:",
  });

  return {
    scheduleMessageDelete,
    sweepDuePendingDeletes,
    deleteReplacedMessages,
    startPendingMessageDeleteScheduler: (client) => runner.start(client),
    getPendingMessageDeleteSchedulerStartedAtMs: runner.getStartedAtMs,
  };
}

module.exports = {
  createPendingMessageDeleteService,
};
