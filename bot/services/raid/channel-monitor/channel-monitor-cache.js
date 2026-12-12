"use strict";

function createMonitorChannelCache({ GuildConfig, getAnnouncementsConfig = null }) {
  const monitorChannelCache = new Map();
  const whisperAckCache = new Map();
  let monitorCacheHealthy = false;
  let monitorCacheLoadError = null;

  async function loadMonitorChannelCache() {
    try {
      let query = GuildConfig.find({});
      if (typeof query?.select === "function") {
        query = query.select("guildId raidChannelId announcements.whisperAck");
      }
      const configs = await (typeof query?.lean === "function" ? query.lean() : query);
      monitorChannelCache.clear();
      whisperAckCache.clear();
      for (const config of configs) {
        monitorChannelCache.set(config.guildId, config.raidChannelId || null);
        if (typeof getAnnouncementsConfig === "function") {
          whisperAckCache.set(
            config.guildId,
            Boolean(getAnnouncementsConfig(config)?.whisperAck?.enabled)
          );
        } else if (typeof config?.announcements?.whisperAck?.enabled === "boolean") {
          whisperAckCache.set(config.guildId, config.announcements.whisperAck.enabled);
        }
      }
      monitorCacheHealthy = true;
      monitorCacheLoadError = null;
      console.log(`[raid-channel] loaded ${configs.length} guild config(s) into cache.`);
    } catch (err) {
      monitorCacheHealthy = false;
      monitorCacheLoadError = err?.message || String(err);
      console.error("[raid-channel] cache load FAILED - monitor inactive until reload:", monitorCacheLoadError);
    }
  }

  function getMonitorCacheHealth() {
    return { healthy: monitorCacheHealthy, error: monitorCacheLoadError };
  }

  function getCachedMonitorChannelId(guildId) {
    return monitorChannelCache.get(guildId) ?? null;
  }

  function setCachedMonitorChannelId(guildId, channelId) {
    monitorChannelCache.set(guildId, channelId);
  }

  function getCachedWhisperAckEnabled(guildId) {
    return whisperAckCache.has(guildId) ? whisperAckCache.get(guildId) : undefined;
  }

  function setCachedWhisperAckEnabled(guildId, enabled) {
    if (!guildId || typeof enabled !== "boolean") return;
    whisperAckCache.set(guildId, enabled);
  }

  return {
    loadMonitorChannelCache,
    getMonitorCacheHealth,
    getCachedMonitorChannelId,
    setCachedMonitorChannelId,
    getCachedWhisperAckEnabled,
    setCachedWhisperAckEnabled,
  };
}

module.exports = {
  createMonitorChannelCache,
};
