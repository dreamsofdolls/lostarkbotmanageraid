"use strict";

const { t, getGuildLanguage } = require("../../i18n");
const {
  ARTIST_QUIET_START_HOUR_VN,
  ARTIST_QUIET_END_HOUR_VN,
  getTargetCleanupSlotKey,
  getTargetVNDayKey,
  getCurrentVNHour,
  isInArtistQuietHours,
  hasReachedArtistWakeupBoundary,
} = require("../../../utils/raid/schedule/artist-clock");
const {
  cleanupCountBucket,
  pickBedtimeNoticeContent,
  pickWakeupNoticeContent,
  buildCleanupNoticePreview,
} = require("../../../utils/raid/schedule/cleanup-notices");
const {
  MAINTENANCE_TIME_ZONE,
  MAINTENANCE_WEEKDAY,
  MAINTENANCE_HOUR,
  MAINTENANCE_MINUTE,
  MAINTENANCE_TICK_MS,
  getMaintenanceSlotForNow,
  pickMaintenanceVariant,
  buildMaintenancePreview,
  getMaintenanceSlotConfigSnapshot,
  buildMaintenanceConfigQuery,
} = require("../../../utils/raid/schedule/maintenance");
const { dailyResetStartMs } = require("../../../utils/raid/schedule/reset-windows");
const { createChannelAnnouncementPoster } = require("../channel-announcements");
const {
  createPendingMessageDeleteService,
} = require("./pending-message-delete-scheduler");
const {
  createAutoCleanupSchedulerService,
} = require("./auto-cleanup-scheduler");
const {
  createAutoManageDailySchedulerService,
} = require("./auto-manage-daily-scheduler");
const { createDailyRosterAnnouncementService } = require("./daily-roster-announcement");
const { createMaintenanceSchedulerService } = require("./maintenance-scheduler");
const { createSideTaskResetService } = require("./side-task-reset");
const {
  createWorldEventReminderSchedulerService,
} = require("./world-event-reminder-scheduler");

/**
 * Compose raid maintenance, all-roster refresh and announcement schedulers.
 * @param {object} deps - Persistence, roster/Bible services and channel helpers.
 * @returns {object} Scheduler lifecycle and timing helpers.
 */
function createRaidSchedulerService({
  GuildConfig,
  PendingMessageDelete = null,
  User,
  saveWithRetry,
  ensureFreshWeek,
  getAnnouncementsConfig,
  cleanupAndRefreshRaidChannel,
  weekResetStartMs,
  acquireAutoManageSyncSlot,
  gatherAutoManageLogsForUserDoc,
  applyAutoManageCollected,
  collectAccountRefresh,
  applyStaleAccountRefreshes,
  onAutoManageCollected = null,
  getBibleBackoffRemainingMs,
  checkServerStatus = null,
}) {
  const pendingMessageDeleteService = createPendingMessageDeleteService({
    PendingMessageDelete,
  });
  const postChannelAnnouncement = createChannelAnnouncementPoster({
    scheduleMessageDelete: pendingMessageDeleteService.scheduleMessageDelete,
  });

  const sideTaskResetService = createSideTaskResetService({
    User,
    dailyResetStartMs,
    weekResetStartMs,
  });

  const { notifyDailyRosterSync, claimCleanupDigest } = createDailyRosterAnnouncementService({
    User,
    GuildConfig,
    getAnnouncementsConfig,
    getGuildLanguage,
    postChannelAnnouncement,
    t,
  });

  const autoCleanupService = createAutoCleanupSchedulerService({
    GuildConfig,
    getAnnouncementsConfig,
    cleanupAndRefreshRaidChannel,
    getGuildLanguage,
    postChannelAnnouncement,
    claimDailyRosterDigest: claimCleanupDigest,
  });

  const maintenanceService = createMaintenanceSchedulerService({
    GuildConfig,
    getAnnouncementsConfig,
    getGuildLanguage,
    postChannelAnnouncement,
  });

  const worldEventReminderService = createWorldEventReminderSchedulerService({
    GuildConfig,
    getAnnouncementsConfig,
    getGuildLanguage,
    postChannelAnnouncement,
    t,
    checkServerStatus,
  });

  const autoManageDailyService = createAutoManageDailySchedulerService({
    User,
    saveWithRetry,
    ensureFreshWeek,
    weekResetStartMs,
    acquireAutoManageSyncSlot,
    gatherAutoManageLogsForUserDoc,
    applyAutoManageCollected,
    collectAccountRefresh,
    applyStaleAccountRefreshes,
    notifyDailyRosterSync,
    onAutoManageCollected,
    getBibleBackoffRemainingMs,
  });

  return {
    AUTO_CLEANUP_TICK_MS: autoCleanupService.AUTO_CLEANUP_TICK_MS,
    AUTO_MANAGE_DAILY_TICK_MS: autoManageDailyService.AUTO_MANAGE_DAILY_TICK_MS,
    MAINTENANCE_TICK_MS,
    WORLD_EVENT_REMINDER_TICK_MS:
      worldEventReminderService.WORLD_EVENT_REMINDER_TICK_MS,
    MAINTENANCE_TIME_ZONE,
    MAINTENANCE_WEEKDAY,
    MAINTENANCE_HOUR,
    MAINTENANCE_MINUTE,
    ARTIST_QUIET_START_HOUR_VN,
    ARTIST_QUIET_END_HOUR_VN,
    postChannelAnnouncement,
    scheduleMessageDelete: pendingMessageDeleteService.scheduleMessageDelete,
    startPendingMessageDeleteScheduler:
      pendingMessageDeleteService.startPendingMessageDeleteScheduler,
    getPendingMessageDeleteSchedulerStartedAtMs:
      pendingMessageDeleteService.getPendingMessageDeleteSchedulerStartedAtMs,
    getTargetCleanupSlotKey,
    getTargetVNDayKey,
    getCurrentVNHour,
    isInArtistQuietHours,
    hasReachedArtistWakeupBoundary,
    buildCleanupNoticePreview,
    cleanupCountBucket,
    pickBedtimeNoticeContent,
    pickWakeupNoticeContent,
    getMaintenanceSlotForNow,
    pickMaintenanceVariant,
    buildMaintenancePreview,
    buildMaintenanceConfigQuery,
    getMaintenanceSlotConfigSnapshot,
    startRaidChannelScheduler: autoCleanupService.startRaidChannelScheduler,
    startAutoManageDailyScheduler: autoManageDailyService.startAutoManageDailyScheduler,
    startMaintenanceScheduler: maintenanceService.startMaintenanceScheduler,
    startWorldEventReminderScheduler:
      worldEventReminderService.startWorldEventReminderScheduler,
    startSideTaskResetScheduler: sideTaskResetService.startSideTaskResetScheduler,
    dailyResetStartMs,
    resetExpiredSideTasks: sideTaskResetService.resetExpiredSideTasks,
    getAutoCleanupSchedulerStartedAtMs: autoCleanupService.getAutoCleanupSchedulerStartedAtMs,
    getAutoManageSchedulerStartedAtMs: autoManageDailyService.getAutoManageSchedulerStartedAtMs,
    getMaintenanceSchedulerStartedAtMs: maintenanceService.getMaintenanceSchedulerStartedAtMs,
    getWorldEventReminderSchedulerStartedAtMs:
      worldEventReminderService.getWorldEventReminderSchedulerStartedAtMs,
    nextWorldEventReminderBoundaryMs:
      worldEventReminderService.nextWorldEventReminderBoundaryMs,
    getSideTaskSchedulerStartedAtMs: sideTaskResetService.getSideTaskSchedulerStartedAtMs,
  };
}

module.exports = {
  createRaidSchedulerService,
};
