"use strict";

const { mapWithConcurrency } = require("../../../../utils/async/bounded-concurrency");

/**
 * Select named logs in one pass; wholly unnamed legacy responses pass through.
 * @param {Array} logs Raw Bible log rows.
 * @param {string} expectedName Character requested by the caller.
 * @param {Function} normalizeName Pure character-name normalizer.
 * @returns {{logs: Array, mismatchedNames: Array, hadNamedLogs: boolean}}
 */
function filterLogsForCharacter(logs, expectedName, normalizeName) {
  const expected = normalizeName(expectedName);
  if (!expected || !Array.isArray(logs) || logs.length === 0) {
    return { logs: Array.isArray(logs) ? logs : [], mismatchedNames: [], hadNamedLogs: false };
  }
  const filtered = [];
  const mismatchedNames = new Set();
  let hadNamedLogs = false;
  logs.forEach((log) => {
    const name = log?.name;
    const normalized = normalizeName(name);
    if (!normalized) return;
    hadNamedLogs = true;
    if (normalized === expected) filtered.push(log);
    else mismatchedNames.add(name);
  });
  if (!hadNamedLogs) {
    return { logs, mismatchedNames: [], hadNamedLogs: false };
  }
  return { logs: filtered, mismatchedNames: [...mismatchedNames], hadNamedLogs };
}

module.exports = {
  filterLogsForCharacter,
  mapWithConcurrency,
};
