/**
 * bot/services/raid/schedulers/server-status-client.js
 * Read-only fail-open client for LoaLogs' `GET /internal/server-status` route.
 * Used by world-event reminders to stay quiet while Lost Ark servers are down
 * for scheduled or unscheduled maintenance, while failing open whenever the
 * bridge is unset, unreachable, or reporting stale monitor data.
 */

"use strict";

const DEFAULT_TIMEOUT_MS = 4_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const MIN_SECRET_LENGTH = 16;

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function normalizeBridgeBaseUrl(raw) {
  const text = String(raw || "").trim().replace(/\/+$/, "");
  if (!text) return "";
  try {
    const parsed = new URL(text);
    const allowedProtocol = parsed.protocol === "https:"
      || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
    if (!allowedProtocol) return "";
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

const FAIL_OPEN_STATUS = Object.freeze({
  down: false,
  stale: true,
  status: null,
  server: null,
  checked: false,
});

/**
 * Create a cached, fail-open client for LoaLogs' internal server status route.
 * @param {object} [deps]
 * @param {string} [deps.baseUrl] - LoaLogs internal bridge base URL
 * @param {string} [deps.secret] - Shared Bearer secret (min 16 chars)
 * @param {Function} [deps.fetchImpl] - Fetch implementation
 * @param {number} [deps.timeoutMs] - HTTP timeout in ms
 * @param {number} [deps.cacheTtlMs] - TTL for cached valid reads in ms
 * @param {() => number} [deps.nowMs] - Clock source in ms
 * @param {Console} [deps.log]
 * @returns {{ isConfigured: () => boolean, fetchServerStatus: () => Promise<{ down: boolean, stale: boolean, status: string|null, server: string|null, checked: boolean }> }}
 */
function createServerStatusClient({
  baseUrl = "",
  secret = "",
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = () => Date.now(),
  log = console,
} = {}) {
  const resolvedBaseUrl = normalizeBridgeBaseUrl(baseUrl);
  const resolvedSecret = String(secret || "").trim();
  const configured = Boolean(resolvedBaseUrl && resolvedSecret.length >= MIN_SECRET_LENGTH);

  let cachedResult = null;
  let cachedAtMs = 0;
  let lastErrorKey = "";

  function warnErrorOnce(errorKey, ...args) {
    if (lastErrorKey === errorKey) return;
    lastErrorKey = errorKey;
    log?.warn?.(...args);
  }

  async function fetchServerStatus() {
    if (!configured) return FAIL_OPEN_STATUS;

    const now = nowMs();
    if (cachedResult && cacheTtlMs > 0 && now - cachedAtMs < cacheTtlMs) {
      return cachedResult;
    }

    try {
      const res = await fetchImpl(`${resolvedBaseUrl}/internal/server-status`, {
        method: "GET",
        headers: { Authorization: `Bearer ${resolvedSecret}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        warnErrorOnce(
          `http_${res.status}`,
          `[server-status-client] LoaLogs /internal/server-status returned HTTP ${res.status}`
        );
        return FAIL_OPEN_STATUS;
      }
      if (
        !data
        || data.ok !== true
        || typeof data.down !== "boolean"
        || typeof data.stale !== "boolean"
      ) {
        warnErrorOnce(
          "invalid_response",
          "[server-status-client] LoaLogs /internal/server-status returned invalid payload"
        );
        return FAIL_OPEN_STATUS;
      }

      lastErrorKey = "";
      const stale = data.stale === true;
      const result = Object.freeze({
        down: !stale && data.down === true,
        stale,
        status: typeof data.status === "string" ? data.status : null,
        server: typeof data.server === "string" ? data.server : null,
        checked: true,
      });
      cachedResult = result;
      cachedAtMs = now;
      return result;
    } catch (err) {
      warnErrorOnce(
        "network_error",
        "[server-status-client] LoaLogs /internal/server-status request failed:",
        err?.message || err
      );
      return FAIL_OPEN_STATUS;
    }
  }

  return {
    isConfigured: () => configured,
    fetchServerStatus,
  };
}

module.exports = {
  createServerStatusClient,
};
