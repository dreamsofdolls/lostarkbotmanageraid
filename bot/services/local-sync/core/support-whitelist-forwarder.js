/**
 * services/local-sync/core/support-whitelist-forwarder.js
 * Server-to-server bridge from RaidManage to LoaLogs' internal auto-whitelist
 * endpoint. Filters out every character registered on any RaidManage user's
 * roster before forwarding, and fails soft so a LoaLogs outage never blocks
 * Local Sync raid-progress writes.
 */

"use strict";

const { normalizeName } = require("../../../utils/raid/common/shared");

const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_SECRET_LENGTH = 16;

function normalizeBaseUrl(raw) {
  const text = String(raw || "").trim().replace(/\/+$/, "");
  if (!text) return "";
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * Collect lowercased names of every character registered across RaidManage rosters.
 * @param {object} User - Mongoose User model
 * @returns {Promise<Set<string>>}
 */
async function loadRegisteredGuildCharacterKeys(User) {
  const docs = await User.find({ "accounts.0": { $exists: true } })
    .select("accounts.characters.name")
    .lean();
  const keys = new Set();
  for (const doc of docs || []) {
    for (const account of doc?.accounts || []) {
      for (const character of account?.characters || []) {
        const key = normalizeName(character?.name);
        if (key) keys.add(key);
      }
    }
  }
  return keys;
}

/**
 * Filter out candidates belonging to registered RaidManage guild members.
 * @param {object[]} candidates
 * @param {Set<string>} registeredKeys
 * @returns {{ kept: object[], skippedGuildMembers: number }}
 */
function filterOutGuildRosterSupports(candidates, registeredKeys) {
  const kept = [];
  let skippedGuildMembers = 0;
  for (const candidate of candidates || []) {
    const key = normalizeName(candidate?.support?.name);
    if (key && registeredKeys.has(key)) {
      skippedGuildMembers += 1;
      continue;
    }
    kept.push(candidate);
  }
  return { kept, skippedGuildMembers };
}

/**
 * Create the server-to-server support auto-whitelist forwarder.
 * @param {object} deps
 * @param {object} deps.User - RaidManage User model (for guild-roster exclusion)
 * @param {string} [deps.baseUrl] - LoaLogs internal API base URL
 * @param {string} [deps.secret] - Shared Bearer secret (min 16 chars)
 * @param {Function} [deps.fetchImpl] - Fetch implementation
 * @param {number} [deps.timeoutMs]
 * @param {Console} [deps.log]
 * @returns {{ isConfigured: () => boolean, forwardCandidates: Function }}
 */
function createSupportWhitelistForwarder({
  User,
  baseUrl = "",
  secret = "",
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log = console,
} = {}) {
  if (!User) throw new Error("[support-whitelist-forwarder] User model required");

  const resolvedBaseUrl = normalizeBaseUrl(baseUrl);
  const resolvedSecret = String(secret || "").trim();
  const configured = Boolean(resolvedBaseUrl && resolvedSecret.length >= MIN_SECRET_LENGTH);

  async function forwardCandidates({ source = "local", weekKey = "", candidates = [] } = {}) {
    if (!configured) {
      return { forwarded: false, reason: "not_configured", skippedGuildMembers: 0 };
    }
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { forwarded: false, reason: "no_candidates", skippedGuildMembers: 0 };
    }

    const registeredKeys = await loadRegisteredGuildCharacterKeys(User);
    const { kept, skippedGuildMembers } = filterOutGuildRosterSupports(candidates, registeredKeys);
    if (kept.length === 0) {
      return { forwarded: false, reason: "all_guild_members", skippedGuildMembers };
    }

    try {
      const res = await fetchImpl(`${resolvedBaseUrl}/internal/whitelist-sup-auto/evaluate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${resolvedSecret}`,
        },
        body: JSON.stringify({
          source: source === "public" ? "public" : "local",
          weekKey: String(weekKey || ""),
          candidates: kept,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        log.warn(`[support-whitelist-forwarder] LoaLogs HTTP ${res.status}: ${data?.error || "failed"}`);
        return {
          forwarded: false,
          reason: `http_${res.status}`,
          skippedGuildMembers,
        };
      }
      return {
        forwarded: true,
        skippedGuildMembers,
        enabled: data?.enabled === true,
        results: Array.isArray(data?.results) ? data.results : [],
      };
    } catch (err) {
      log.warn("[support-whitelist-forwarder] request failed:", err?.message || err);
      return {
        forwarded: false,
        reason: "network_error",
        skippedGuildMembers,
      };
    }
  }

  return {
    isConfigured: () => configured,
    forwardCandidates,
  };
}

module.exports = {
  createSupportWhitelistForwarder,
  filterOutGuildRosterSupports,
  loadRegisteredGuildCharacterKeys,
};
