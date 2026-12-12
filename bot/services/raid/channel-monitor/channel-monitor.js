"use strict";

const {
  applyRaidChannelWritePlans,
  applyRaidChannelUpdatePlans,
  buildWritePlanSegments,
  resolveRaidChannelWriteBatch,
  resolveRaidChannelWritePlans,
} = require("./channel-monitor-write-plans");
const { createMonitorChannelCache } = require("./channel-monitor-cache");
const {
  cleanupRaidChannelMessages,
  resolveRaidMonitorChannel,
} = require("./channel-monitor-cleanup");
const { createRaidChannelEmbedBuilders } = require("./channel-monitor-embeds");
const { createRaidChannelHintService } = require("./channel-monitor-hints");
const {
  createRaidChannelMessageHandler,
} = require("./channel-monitor-message-handler");
const { createRaidChannelPermissionHelpers } = require("./channel-monitor-permissions");
const { createRaidChannelResetService } = require("./channel-monitor-reset");
const { createRaidChannelWelcomeService } = require("./channel-monitor-welcome");
const { parseRaidMessage } = require("./channel-monitor-parser");
const User = require("../../../models/user");
const { tPick, getUserLanguage, getGuildLanguage } = require("../../i18n");

function createRaidChannelMonitorService({
  PermissionFlagsBits,
  EmbedBuilder,
  UI,
  GuildConfig,
  RAID_REQUIREMENT_MAP,
  getGatesForRaid,
  getRaidLabel,
  applyRaidSetForDiscordId,
  applyRaidSetBatchForDiscordId = null,
  getAccessibleAccounts,
  getAnnouncementsConfig,
  normalizeName,
}) {
  const {
    loadMonitorChannelCache,
    getMonitorCacheHealth,
    getCachedMonitorChannelId,
    setCachedMonitorChannelId,
    getCachedWhisperAckEnabled,
    setCachedWhisperAckEnabled,
  } = createMonitorChannelCache({ GuildConfig, getAnnouncementsConfig });
  const {
    isTextMonitorEnabled,
    getMissingBotChannelPermissions,
    getMissingAnnouncementChannelPermissions,
  } = createRaidChannelPermissionHelpers({ PermissionFlagsBits });
  const {
    buildRaidChannelReceiptEmbed,
    buildRaidChannelWelcomeEmbed,
  } = createRaidChannelEmbedBuilders({ EmbedBuilder, UI });
  const { postRaidChannelWelcome } = createRaidChannelWelcomeService({
    GuildConfig,
    getGuildLanguage,
    buildRaidChannelWelcomeEmbed,
  });

  const { cleanupAndRefreshRaidChannel } = createRaidChannelResetService({
    cleanupRaidChannelMessages,
    postRaidChannelWelcome,
  });
  const hintService = createRaidChannelHintService({
    UI,
    UserModel: User,
    normalizeName,
    getUserLanguage,
  });
  const { handleRaidChannelMessage } = createRaidChannelMessageHandler({
    GuildConfig,
    RAID_REQUIREMENT_MAP,
    UI,
    applyRaidSetBatchForDiscordId,
    applyRaidSetForDiscordId,
    buildRaidChannelReceiptEmbed,
    getAccessibleAccounts,
    getAnnouncementsConfig,
    getCachedMonitorChannelId,
    getCachedWhisperAckEnabled,
    setCachedWhisperAckEnabled,
    getGatesForRaid,
    getRaidLabel,
    getUserLanguage,
    parseRaidMessage,
    // tPick, not t: whisperAck is a variant pool, and every other key the
    // message handler resolves is a plain string that tPick passes through.
    t: tPick,
    UserModel: User,
    ...hintService,
  });

  return {
    loadMonitorChannelCache,
    getMonitorCacheHealth,
    getCachedMonitorChannelId,
    setCachedMonitorChannelId,
    getCachedWhisperAckEnabled,
    setCachedWhisperAckEnabled,
    isTextMonitorEnabled,
    getMissingBotChannelPermissions,
    getMissingAnnouncementChannelPermissions,
    parseRaidMessage,
    handleRaidChannelMessage,
    cleanupAndRefreshRaidChannel,
    cleanupRaidChannelMessages,
    postRaidChannelWelcome,
    resolveRaidMonitorChannel,
  };
}

module.exports = {
  createRaidChannelMonitorService,
  _test: {
    resolveRaidChannelWriteBatch,
    resolveRaidChannelWritePlans,
    applyRaidChannelWritePlans,
    applyRaidChannelUpdatePlans,
    buildWritePlanSegments,
  },
};
