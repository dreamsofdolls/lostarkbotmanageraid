/**
 * services/support-whitelist/forwarder.js
 * Server-to-server bridge from RaidManage to LoaLogs' internal auto-whitelist
 * endpoint. Filters out every character registered on any RaidManage user's
 * roster before forwarding, and fails soft so a LoaLogs outage never blocks
 * Local Sync raid-progress writes.
 */

"use strict";

const { normalizeName } = require("../../utils/raid/common/shared");
// Vietnam calendar day, shared with Artist's clock.
const { getTargetVNDayKey } = require("../../utils/raid/schedule/artist-clock");
const { resolveLoaLogsBridgeConfig } = require("../loalogs-bridge");

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_PER_USER_PER_DAY = 8;
const MAX_TRACKED_RATE_ENTRIES = 1024;
const DEFAULT_ROSTER_CACHE_TTL_MS = 2 * 60 * 1000;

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
 * @param {number} [deps.rosterCacheTtlMs] - TTL for in-process registered-character cache
 * @param {Console} [deps.log]
 * @returns {{ isConfigured: () => boolean, fetchConfigEnabled: () => Promise<boolean|null>, forwardCandidates: Function, uploadProposalEvidence: Function, invalidateRosterCache: () => void }}
 */
function createSupportWhitelistForwarder({
  User,
  baseUrl = "",
  secret = "",
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxPerUserPerDay = DEFAULT_MAX_PER_USER_PER_DAY,
  rosterCacheTtlMs = DEFAULT_ROSTER_CACHE_TTL_MS,
  nowFn = () => Date.now(),
  log = console,
} = {}) {
  if (!User) throw new Error("[support-whitelist-forwarder] User model required");

  const {
    baseUrl: resolvedBaseUrl,
    secret: resolvedSecret,
    configured,
  } = resolveLoaLogsBridgeConfig({ baseUrl, secret });
  const dailyUserCounts = new Map();
  let lastConfigErrorKey = "";
  let cachedRosterKeys = null;
  let cachedRosterExpiresAt = 0;
  let inFlightRosterKeys = null;

  function invalidateRosterCache() {
    cachedRosterKeys = null;
    cachedRosterExpiresAt = 0;
  }

  async function getRegisteredGuildCharacterKeys() {
    const ttlMs = Number(rosterCacheTtlMs) || 0;
    if (ttlMs > 0 && cachedRosterKeys && nowFn() < cachedRosterExpiresAt) {
      return cachedRosterKeys;
    }
    if (inFlightRosterKeys) return inFlightRosterKeys;

    const pending = loadRegisteredGuildCharacterKeys(User)
      .then((keys) => {
        if (ttlMs > 0) {
          cachedRosterKeys = keys;
          cachedRosterExpiresAt = nowFn() + ttlMs;
        }
        return keys;
      })
      .finally(() => {
        if (inFlightRosterKeys === pending) inFlightRosterKeys = null;
      });
    inFlightRosterKeys = pending;
    return pending;
  }

  function warnConfigErrorOnce(errorKey, ...args) {
    if (lastConfigErrorKey === errorKey) return;
    lastConfigErrorKey = errorKey;
    log?.warn?.(...args);
  }

  function remainingDailyBudget(discordId, dayKey) {
    if (!discordId || !Number.isFinite(maxPerUserPerDay) || maxPerUserPerDay <= 0) {
      return Infinity;
    }
    const used = dailyUserCounts.get(`${discordId}::${dayKey}`) || 0;
    return Math.max(0, maxPerUserPerDay - used);
  }

  function recordDailyUsage(discordId, dayKey, count) {
    if (!discordId || count <= 0) return;
    if (dailyUserCounts.size >= MAX_TRACKED_RATE_ENTRIES) {
      for (const key of dailyUserCounts.keys()) {
        if (!key.endsWith(`::${dayKey}`)) dailyUserCounts.delete(key);
      }
      if (dailyUserCounts.size >= MAX_TRACKED_RATE_ENTRIES) dailyUserCounts.clear();
    }
    const key = `${discordId}::${dayKey}`;
    dailyUserCounts.set(key, (dailyUserCounts.get(key) || 0) + count);
  }

  async function fetchConfigEnabled() {
    if (!configured) return null;
    try {
      const res = await fetchImpl(`${resolvedBaseUrl}/internal/whitelist-sup-auto/config`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${resolvedSecret}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        if (res.status === 401) {
          warnConfigErrorOnce(
            "http_401",
            "[support-whitelist-forwarder] LoaLogs /config returned HTTP 401 (check INTERNAL_API_SECRET match)"
          );
        } else {
          warnConfigErrorOnce(
            `http_${res.status}`,
            `[support-whitelist-forwarder] LoaLogs /config returned HTTP ${res.status}`
          );
        }
        return null;
      }
      const data = await res.json().catch(() => null);
      if (!data || data.ok !== true) {
        warnConfigErrorOnce(
          "invalid_body",
          "[support-whitelist-forwarder] LoaLogs /config returned invalid response body"
        );
        return null;
      }
      lastConfigErrorKey = "";
      return data.enabled === true;
    } catch (err) {
      warnConfigErrorOnce(
        "network_error",
        "[support-whitelist-forwarder] LoaLogs /config request failed:",
        err?.message || err
      );
      return null;
    }
  }

  async function forwardCandidates({
    source = "local",
    weekKey = "",
    reportedByDiscordId = "",
    candidates = [],
    maxProposalsOverride = null,
    skipLocalDailyCap = false,
    isHistorical = false,
    maxHistoricalProposals = null,
  } = {}) {
    if (!configured) {
      return { forwarded: false, reason: "not_configured", skippedGuildMembers: 0 };
    }
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { forwarded: false, reason: "no_candidates", skippedGuildMembers: 0 };
    }

    const reporterId = String(reportedByDiscordId || "").trim();
    const dayKey = getTargetVNDayKey(new Date(nowFn()));
    const useHistorical = isHistorical === true;
    const useOverride = skipLocalDailyCap === true
      && Number.isInteger(maxProposalsOverride)
      && maxProposalsOverride >= 0;
    const budget = useOverride
      ? maxProposalsOverride
      : remainingDailyBudget(reporterId, dayKey);

    let registeredKeys;
    try {
      registeredKeys = await getRegisteredGuildCharacterKeys();
    } catch (err) {
      log.warn("[support-whitelist-forwarder] guild roster lookup failed:", err?.message || err);
      return { forwarded: false, reason: "roster_lookup_failed", skippedGuildMembers: 0 };
    }
    const { kept, skippedGuildMembers } = filterOutGuildRosterSupports(candidates, registeredKeys);
    if (kept.length === 0) {
      return { forwarded: false, reason: "all_guild_members", skippedGuildMembers };
    }

    // Cap raw request batch size while letting a user with 1 proposal remaining
    // still submit both G1 and G2 of one raid clear.
    const batch = kept.slice(0, 64);
    const hasHistoricalCap = Number.isInteger(maxHistoricalProposals) && maxHistoricalProposals >= 0;
    const hasIntegerPassBudget = Number.isInteger(budget) && budget >= 0;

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
          reportedByDiscordId: reporterId,
          ...(useHistorical ? { isHistorical: true, maxProposals: 0 } : {}),
          ...(hasHistoricalCap ? { maxHistoricalProposals } : {}),
          ...(!useHistorical && hasIntegerPassBudget ? { maxProposals: budget } : {}),
          candidates: batch,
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
      if (!data || data.ok !== true) {
        log.warn("[support-whitelist-forwarder] LoaLogs evaluate returned invalid body");
        return {
          forwarded: false,
          reason: "invalid_body",
          skippedGuildMembers,
        };
      }
      const results = Array.isArray(data?.results) ? data.results : [];
      const passProposedCount = Number.isInteger(data?.passProposedCount)
        ? data.passProposedCount
        : results.filter((entry) => entry?.status === "proposed" && entry?.tier !== "near").length;
      const nearProposedCount = Number.isInteger(data?.nearProposedCount)
        ? data.nearProposedCount
        : results.filter((entry) => entry?.status === "proposed" && entry?.tier === "near").length;
      const totalProposedCount = passProposedCount + nearProposedCount;
      if (!useOverride && !useHistorical) {
        recordDailyUsage(reporterId, dayKey, passProposedCount);
      }
      const passCapReached = useHistorical
        ? (hasHistoricalCap && totalProposedCount >= maxHistoricalProposals)
        : (useOverride
            ? passProposedCount >= budget
            : remainingDailyBudget(reporterId, dayKey) <= 0);
      const nearMissBudgetExhausted = results.some((entry) => entry?.reason === "near_miss_budget_exhausted");
      return {
        forwarded: true,
        skippedGuildMembers,
        enabled: data?.enabled === true,
        proposedCount: passProposedCount,
        passProposedCount,
        nearProposedCount,
        totalProposedCount,
        passCapReached,
        // Stop Local Reader chunking only when LoaLogs is off or neither pass nor near-miss budget can accept more.
        capReached: data?.enabled === false
          || (useHistorical ? passCapReached : (passCapReached && nearMissBudgetExhausted)),
        results,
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

  /**
   * Upload a stitched Party Buffs PNG screenshot for a pending auto-whitelist
   * proposal. Always fails soft so an upload error never blocks Auto Sync.
   * @param {{ requestId: string, buffer: Buffer, uploadTimeoutMs?: number }} input
   * @returns {Promise<{ uploaded: boolean, status?: string, reason?: string }>}
   */
  async function uploadProposalEvidence({
    requestId,
    buffer,
    uploadTimeoutMs = 20_000,
  } = {}) {
    if (!configured) return { uploaded: false, reason: "not_configured" };
    const trimmedId = String(requestId || "").trim();
    if (!trimmedId || !Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { uploaded: false, reason: "invalid_input" };
    }
    try {
      const res = await fetchImpl(
        `${resolvedBaseUrl}/internal/whitelist-sup-auto/proposals/${encodeURIComponent(trimmedId)}/evidence`,
        {
          method: "POST",
          headers: {
            "Content-Type": "image/png",
            Authorization: `Bearer ${resolvedSecret}`,
          },
          body: buffer,
          signal: AbortSignal.timeout(uploadTimeoutMs),
        }
      );
      const data = await res.json().catch((err) => {
        log.warn("[support-whitelist-forwarder] evidence response JSON parse failed:", err?.message || err);
        return null;
      });
      if (!res.ok) {
        log.warn(
          `[support-whitelist-forwarder] evidence upload HTTP ${res.status}: ${data?.error || data?.status || "failed"}`
        );
        return { uploaded: false, reason: `http_${res.status}` };
      }
      return {
        uploaded: data?.ok === true,
        status: String(data?.status || "attached"),
      };
    } catch (err) {
      log.warn("[support-whitelist-forwarder] evidence upload failed:", err?.message || err);
      return { uploaded: false, reason: "network_error" };
    }
  }

  return {
    isConfigured: () => configured,
    fetchConfigEnabled,
    forwardCandidates,
    uploadProposalEvidence,
    invalidateRosterCache,
  };
}

module.exports = {
  createSupportWhitelistForwarder,
};
