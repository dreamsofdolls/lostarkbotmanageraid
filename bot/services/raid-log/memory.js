"use strict";

const { readFile } = require("node:fs/promises");

const INACTIVE_FILE_RE = /(?:^|\n)inactive_file\s+(\d+)\b/;

function parseNonNegativeBytes(raw) {
  if (raw === "" || raw == null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

// Container-wide memory, including Chromium. Missing cgroup v2 files mean
// unavailable metrics (e.g. Windows), not zero memory use or proof of no OOM.
async function readCaptureMemory(read = readFile) {
  const names = ["current", "max", "peak", "events", "stat"];
  const readings = await Promise.allSettled(names.map(name => read(`/sys/fs/cgroup/memory.${name}`, "utf8")));
  const entries = [];
  for (let index = 0; index < names.length; index += 1) {
    const result = readings[index];
    if (result.status !== "fulfilled" || typeof result.value !== "string") continue;
    const name = names[index];
    if (name === "stat") {
      const inactiveMatch = INACTIVE_FILE_RE.exec(result.value);
      if (inactiveMatch) entries.push(["inactiveFile", inactiveMatch[1]]);
      continue;
    }
    entries.push([name, result.value.trim().replace(/\s*\n\s*/g, "; ")]);
  }
  return Object.fromEntries(entries);
}

/**
 * Compute container working-set memory in bytes from cgroup v2 readings.
 * Subtracts reclaimable kernel file page cache (`inactive_file` from memory.stat)
 * when available so Chromium binaries retained in page cache after exit do not
 * masquerade as live heap pressure.
 * @param {{ current?: string, inactiveFile?: string }} memory container byte counts
 * @returns {number | null}
 */
function getWorkingSetBytes(memory) {
  const current = parseNonNegativeBytes(memory?.current);
  if (current === null) return null;
  const inactiveFile = parseNonNegativeBytes(memory?.inactiveFile);
  if (inactiveFile === null) return current;
  return Math.max(0, current - inactiveFile);
}

// Allow for renderer growth, encoded buffers and streamed PNG scanlines.
// Framing streams PNG scanlines instead of holding full decoded surfaces. This
// is a reserve, not an exact peak prediction or an OOM guarantee.
const MEMORY_RESERVE = 128 * 1024 * 1024;

/**
 * @param {{ max?: string, current?: string, inactiveFile?: string }} memory container byte counts
 * @returns {boolean} whether the idle browser leaves too little renderer headroom
 */
function shouldReleaseBrowser(memory) {
  const limit = Number(memory?.max);
  const workingSet = getWorkingSetBytes(memory);
  if (!Number.isFinite(limit) || limit <= 0 || workingSet === null) return false;
  return limit - workingSet < MEMORY_RESERVE;
}

module.exports = { readCaptureMemory, getWorkingSetBytes, shouldReleaseBrowser };
