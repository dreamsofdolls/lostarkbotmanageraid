/**
 * services/support-whitelist/public-encounter-client.js
 * Plain HTTP client for `https://lostark.bible/logs/<id>/__data.json`.
 * Runs through the shared BibleRequestLimiter, enforces a strict streaming
 * body size cap, and fails closed on HTTP 429, HTTP 403 / Cloudflare challenge
 * pages, or malformed JSON without ever falling back to Chromium.
 */

"use strict";

const {
  BIBLE_ORIGIN,
  BIBLE_REQUEST_TIMEOUT_MS,
} = require("../bible-endpoint");
const {
  createBibleHttpError,
  isBibleRateLimitError,
} = require("../auto-manage/bible/rate-limit");
const { extractEncounterInfoFromDataJson } = require("./devalue-hydrate");

const BIBLE_USER_AGENT = "Mozilla/5.0 (compatible; LostArkRaidManageBot/1.0)";
// Grounded on real logs: TB0zuGl (4p Nightmare Serca G2) = 360 KB,
// IgblaLm (8p Hard Kazeros G2) = 746 KB; 4 MiB leaves ~5.5x headroom.
const DEFAULT_MAX_DATA_JSON_BYTES = 4 * 1024 * 1024;
const VALID_ENCOUNTER_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;

const HTTP_ERROR_STATUS_KINDS = Object.freeze({
  403: "blocked_or_non_json",
  404: "not_found",
});

function createTimeoutSignal(timeoutMs, externalSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
}

async function cancelResponseBody(res) {
  await res.body?.cancel().catch(() => {});
}

async function readBoundedText(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    const byteLength = Buffer.byteLength(text, "utf8");
    return byteLength > maxBytes
      ? { oversized: true, byteLength, text: "" }
      : { oversized: false, byteLength, text };
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return {
          oversized: false,
          byteLength: totalBytes,
          text: Buffer.concat(chunks, totalBytes).toString("utf8"),
        };
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        return { oversized: true, byteLength: totalBytes, text: "" };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseEncounterDataJson(text, status) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      kind: "blocked_or_non_json",
      status,
      message: "Response body is not valid JSON",
    };
  }

  try {
    const encounterInfo = extractEncounterInfoFromDataJson(parsed);
    if (!encounterInfo) {
      return {
        ok: false,
        kind: "invalid_payload",
        status,
        message: "Missing encounterInfo in __data.json",
      };
    }
    return { ok: true, encounterInfo };
  } catch (err) {
    return {
      ok: false,
      kind: "invalid_payload",
      status,
      message: err?.message || "Failed to hydrate encounterInfo",
    };
  }
}

/**
 * Create a bounded, fail-closed client for public Bible encounter `__data.json`.
 * @param {object} deps
 * @param {{ run: Function }} deps.bibleLimiter
 * @param {Function} [deps.fetchImpl]
 * @param {number} [deps.maxBytes]
 * @param {number} [deps.timeoutMs]
 * @param {string} [deps.origin]
 * @returns {{ fetchEncounterInfo: Function }}
 */
function createPublicEncounterClient({
  bibleLimiter,
  fetchImpl = fetch,
  maxBytes = DEFAULT_MAX_DATA_JSON_BYTES,
  timeoutMs = BIBLE_REQUEST_TIMEOUT_MS,
  origin = BIBLE_ORIGIN,
} = {}) {
  if (!bibleLimiter || typeof bibleLimiter.run !== "function") {
    throw new Error("[public-encounter-client] bibleLimiter with run() is required");
  }

  /**
   * Fetch and hydrate `encounterInfo` for one public Bible encounter ID.
   * Never throws for HTTP/parse/network errors; returns a typed outcome so
   * callers can cleanly distinguish terminal skips from abort/retry signals.
   * @param {string} encounterId
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ ok: true, encounterId: string, encounterInfo: object, bytes: number } | { ok: false, kind: string, status?: number, message?: string }>}
   */
  async function fetchEncounterInfo(encounterId, { signal } = {}) {
    const id = String(encounterId || "").trim();
    if (!VALID_ENCOUNTER_ID_RE.test(id)) {
      return { ok: false, kind: "invalid_id", message: `Invalid encounter id: ${id}` };
    }

    const url = `${origin}/logs/${encodeURIComponent(id)}/__data.json`;
    try {
      return await bibleLimiter.run(async () => {
        signal?.throwIfAborted();
        const res = await fetchImpl(url, {
          method: "GET",
          headers: {
            "User-Agent": BIBLE_USER_AGENT,
            Accept: "application/json",
          },
          signal: createTimeoutSignal(timeoutMs, signal),
        });

        if (res.status === 429) {
          await cancelResponseBody(res);
          // Throw inside bibleLimiter so global 429 backoff opens immediately.
          throw createBibleHttpError(`Bible encounter __data.json returned HTTP 429 for "${id}"`, res);
        }
        if (!res.ok) {
          await cancelResponseBody(res);
          const kind = HTTP_ERROR_STATUS_KINDS[res.status] || "transient_error";
          return { ok: false, kind, status: res.status, message: `HTTP ${res.status}` };
        }

        const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
        if (contentType && !contentType.includes("json")) {
          await cancelResponseBody(res);
          return {
            ok: false,
            kind: "blocked_or_non_json",
            status: res.status,
            message: `Unexpected content-type: ${contentType}`,
          };
        }

        const bounded = await readBoundedText(res, maxBytes);
        if (bounded.oversized) {
          return {
            ok: false,
            kind: "oversized",
            status: res.status,
            message: `Payload exceeded ${maxBytes} bytes`,
          };
        }

        const parsed = parseEncounterDataJson(bounded.text, res.status);
        if (!parsed.ok) return parsed;
        return {
          ok: true,
          encounterId: id,
          encounterInfo: parsed.encounterInfo,
          bytes: bounded.byteLength,
        };
      });
    } catch (err) {
      if (isBibleRateLimitError(err) || err?.isBibleBackoff) {
        return { ok: false, kind: "rate_limited", status: 429, message: err?.message || "HTTP 429" };
      }
      return { ok: false, kind: "transient_error", message: err?.message || String(err) };
    }
  }

  return { fetchEncounterInfo };
}

module.exports = {
  createPublicEncounterClient,
};
