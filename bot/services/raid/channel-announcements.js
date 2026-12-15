"use strict";

/**
 * Create a channel announcement poster backed by an optional restart-durable
 * `scheduleMessageDelete` implementation (falls back to in-memory `setTimeout`
 * when omitted, such as in standalone unit tests).
 * @param {{ scheduleMessageDelete?: (args: object) => Promise<void> }} [deps]
 * @returns {(channel: object, content: string, ttlMs: number, logTag?: string, components?: Array<object>) => Promise<object | null>}
 */
function createChannelAnnouncementPoster({ scheduleMessageDelete = null } = {}) {
  return async function postChannelAnnouncement(
    channel,
    content,
    ttlMs,
    logTag = "announcement",
    components
  ) {
    let sent = null;
    try {
      const payload = { content };
      if (Array.isArray(components) && components.length > 0) {
        payload.components = components;
      }
      sent = await channel.send(payload);
    } catch (err) {
      console.warn(`[${logTag}] send failed:`, err?.message || err);
      return null;
    }

    if (ttlMs > 0) {
      if (typeof scheduleMessageDelete === "function") {
        await scheduleMessageDelete({ sent, channel, ttlMs, logTag });
      } else {
        setTimeout(() => {
          sent.delete().catch(() => {});
        }, ttlMs);
      }
    }
    return sent;
  };
}

const postChannelAnnouncement = createChannelAnnouncementPoster();

module.exports = {
  createChannelAnnouncementPoster,
  postChannelAnnouncement,
};
