"use strict";

const { normalizeName } = require("../common/shared");
const {
  SHARED_TASK_CAP_DAILY,
  SHARED_TASK_CAP_WEEKLY,
  SHARED_TASK_PRESETS,
  getSharedTaskPreset,
} = require("./shared-tasks/config");
const {
  countSharedTasksByReset,
  ensureSharedTasks,
  getVisibleSharedTasks,
  isRetiredSharedTask,
  parseSharedTaskExpiresAt,
  sharedTaskCapForReset,
} = require("./shared-tasks/state");
const { formatDiscordTimestamp } = require("./shared-tasks/schedule");
const {
  formatSharedResetLabel,
  getSharedTaskDisplay,
} = require("./shared-tasks/display");

module.exports = {
  SHARED_TASK_CAP_DAILY,
  SHARED_TASK_CAP_WEEKLY,
  SHARED_TASK_PRESETS,
  countSharedTasksByReset,
  ensureSharedTasks,
  formatDiscordTimestamp,
  formatSharedResetLabel,
  getSharedTaskDisplay,
  getSharedTaskPreset,
  getVisibleSharedTasks,
  isRetiredSharedTask,
  normalizeName,
  parseSharedTaskExpiresAt,
  sharedTaskCapForReset,
};
