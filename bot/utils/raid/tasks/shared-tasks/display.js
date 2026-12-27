"use strict";

const { getSharedTaskPreset } = require("./config");
const { t } = require("../../../../services/i18n");
const { isTaskDone } = require("../task-cycle");

const SHARED_RESET_LABEL_KEY_BY_TYPE = new Map([
  ["daily", "shared-task.reset.daily"],
  ["weekly", "shared-task.reset.weekly"],
]);

function formatSharedResetLabel(reset, lang) {
  const labelKey = SHARED_RESET_LABEL_KEY_BY_TYPE.get(reset)
    || "shared-task.reset.weekly";
  return t(labelKey, lang);
}

/**
 * Display fields of one shared task. `completed` is true only for the current
 * cycle: a daily or weekly task completed before the last reset reads false.
 * @param {object} task - Shared task.
 * @param {Date} [now=new Date()] - Clock for the reset cycle.
 * @param {string} [lang] - Viewer language.
 * @returns {object} Name, emoji, completed flag, status texts and schedule state.
 */
function getSharedTaskDisplay(task, now = new Date(), lang) {
  const preset = getSharedTaskPreset(task?.preset);
  const name = String(task?.name || preset.defaultName).trim();
  const label = formatSharedResetLabel(task?.reset, lang);
  return {
    name,
    emoji: preset.emoji,
    completed: isTaskDone(task, now),
    status: label,
    optionStatus: label,
    scheduleText: label,
    active: true,
    key: null,
  };
}

module.exports = {
  formatSharedResetLabel,
  getSharedTaskDisplay,
};
