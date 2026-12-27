"use strict";

const {
  SHARED_TASK_CAP_DAILY,
  SHARED_TASK_CAP_WEEKLY,
  SHARED_TASK_PRESETS,
} = require("./config");
const { getLangTzOffsetMinutes } = require("../../schedule/artist-clock");

function ensureSharedTasks(account) {
  if (!account || typeof account !== "object") return [];
  if (!Array.isArray(account.sharedTasks)) account.sharedTasks = [];
  return account.sharedTasks;
}

/**
 * Return true for legacy shared tasks whose preset or scheduled reset has been
 * retired (e.g. Chaos Gate / Field Boss). Those subdocuments remain valid on
 * existing User records so unrelated saves succeed, while read/write surfaces
 * hide them.
 * @param {object} task
 * @returns {boolean}
 */
function isRetiredSharedTask(task) {
  if (!task || typeof task !== "object") return false;
  if (task.reset === "scheduled") return true;
  return Boolean(task.preset && !SHARED_TASK_PRESETS[task.preset]);
}

function countSharedTasksByReset(sharedTasks, reset, nowMs = Date.now()) {
  return (Array.isArray(sharedTasks) ? sharedTasks : []).filter(
    (task) =>
      task?.reset === reset &&
      !isRetiredSharedTask(task) &&
      !isSharedTaskArchived(task) &&
      !isSharedTaskExpired(task, nowMs)
  ).length;
}

function sharedTaskCapForReset(reset) {
  return reset === "daily" ? SHARED_TASK_CAP_DAILY : SHARED_TASK_CAP_WEEKLY;
}

/**
 * Parse a YYYY-MM-DD expiry-date string from the /raid-task add modal
 * into the UTC ms of that day's last millisecond in the lead's language
 * timezone (artist-clock.getLangTzOffsetMinutes), so `<t:..:D>` shows the
 * typed day and the task expires at the lead's local midnight.
 */
function parseSharedTaskExpiresAt(value, lang) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return NaN;
  }
  return ms - getLangTzOffsetMinutes(lang) * 60 * 1000;
}

function isSharedTaskArchived(task) {
  return Number(task?.archivedAt) > 0;
}

function isSharedTaskExpired(task, nowMs = Date.now()) {
  const expiresAt = Number(task?.expiresAt) || 0;
  return expiresAt > 0 && expiresAt < nowMs;
}

function isVisibleSharedTask(task, nowMs = Date.now()) {
  return Boolean(
    task?.taskId &&
    !isRetiredSharedTask(task) &&
    !isSharedTaskArchived(task) &&
    !isSharedTaskExpired(task, nowMs)
  );
}

function getVisibleSharedTasks(account, nowMs = Date.now()) {
  return ensureSharedTasks(account).filter((task) => isVisibleSharedTask(task, nowMs));
}

module.exports = {
  ensureSharedTasks,
  countSharedTasksByReset,
  sharedTaskCapForReset,
  parseSharedTaskExpiresAt,
  isRetiredSharedTask,
  getVisibleSharedTasks,
};
