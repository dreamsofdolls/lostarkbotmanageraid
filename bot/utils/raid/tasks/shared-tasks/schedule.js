"use strict";

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function getZonedParts(date = new Date(), timeZone = "UTC") {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const weekday = WEEKDAY_SHORT.indexOf(byType.weekday);
  return {
    year: Number(byType.year),
    month: Number(byType.month),
    day: Number(byType.day),
    weekday: weekday === -1 ? 0 : weekday,
    hour: Number(byType.hour),
    minute: Number(byType.minute),
  };
}

function shiftLocalDate(parts, deltaDays) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
  };
}

function zonedDateTimeToUtcMs(parts, hour, minute, timeZone = "UTC") {
  const targetWallMs = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute);
  let guessMs = targetWallMs;
  let lastDeltaMs = 0;
  for (let i = 0; i < 4; i += 1) {
    const current = getZonedParts(new Date(guessMs), timeZone);
    const currentWallMs = Date.UTC(
      current.year,
      current.month - 1,
      current.day,
      current.hour,
      current.minute
    );
    lastDeltaMs = currentWallMs - targetWallMs;
    if (lastDeltaMs === 0) break;
    guessMs -= lastDeltaMs;
  }
  // A Spring Forward gap never reaches delta 0 and oscillates on the hour
  // before the jump; step forward across the skipped hour instead of falling back.
  if (lastDeltaMs < 0) {
    guessMs -= lastDeltaMs;
  }
  return guessMs;
}

function formatDiscordTimestamp(ms, style = "f") {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "";
  return `<t:${Math.floor(value / 1000)}:${style}>`;
}

module.exports = {
  getZonedParts,
  shiftLocalDate,
  zonedDateTimeToUtcMs,
  formatDiscordTimestamp,
};
