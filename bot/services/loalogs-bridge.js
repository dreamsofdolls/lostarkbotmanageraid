/**
 * services/loalogs-bridge.js
 * Shared URL and Bearer secret validation for RaidManage's internal HTTP
 * clients talking to LoaLogs (support-whitelist forwarder and server-status).
 */

"use strict";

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
    // Require HTTPS for remote hosts so the shared Bearer secret never travels
    // over plaintext HTTP; allow loopback HTTP for local development and tests.
    const allowedProtocol = parsed.protocol === "https:"
      || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
    if (!allowedProtocol) return "";
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * Validate and normalize LoaLogs internal bridge connection settings.
 * @param {{ baseUrl?: string, secret?: string }} [options]
 * @returns {{ baseUrl: string, secret: string, configured: boolean }}
 */
function resolveLoaLogsBridgeConfig({ baseUrl = "", secret = "" } = {}) {
  const resolvedBaseUrl = normalizeBridgeBaseUrl(baseUrl);
  const resolvedSecret = String(secret || "").trim();
  const configured = Boolean(resolvedBaseUrl && resolvedSecret.length >= MIN_SECRET_LENGTH);
  return {
    baseUrl: resolvedBaseUrl,
    secret: resolvedSecret,
    configured,
  };
}

module.exports = {
  resolveLoaLogsBridgeConfig,
};
