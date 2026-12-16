"use strict";

export function decodePayload(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const normalized = parts[0].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    // atob returns one character per byte, and the server encodes the payload
    // as UTF-8, so names with diacritics need the bytes decoded first.
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function resolveCompanionScope(payload) {
  return payload?.scope === "solo" ? "solo" : "full";
}

export function readAndScrubLocalSyncToken(windowRef = window) {
  const url = new URL(windowRef.location.href);
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
  const token = hashParams.get("token") || url.searchParams.get("token");
  if (!token) return null;

  // Fragments stay out of proxy logs and Referer headers. Once JavaScript has
  // captured the bearer token, remove it from the address bar/history too so
  // screenshots and copied URLs cannot accidentally disclose it.
  hashParams.delete("token");
  url.searchParams.delete("token");
  const remainingHash = hashParams.toString();
  const cleanUrl = `${url.pathname}${url.search}${remainingHash ? `#${remainingHash}` : ""}`;
  windowRef.history.replaceState(null, "", cleanUrl);
  return token;
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

// The header line only names the linked user and the time left on the link.
// Failed states render nothing here; the page shows them in the well.
function renderWho({ whoEl, authState, t, escapeHtml, lastRendered = null }) {
  let nextHtml = "";
  let nextTone = null;
  if (authState.kind === "ok") {
    const remSec = Math.max(0, authState.expSec - nowSec());
    const validity = remSec >= 60
      ? t("identity.linkValid", { n: Math.floor(remSec / 60) })
      : t("identity.linkValidSec", { n: remSec });
    const name = authState.username
      ? `<b>${escapeHtml(authState.username)}</b>`
      : escapeHtml(t("identity.linkedAnonymous"));
    nextHtml = `${name} · ${escapeHtml(validity)}`;
    nextTone = remSec < 60 ? "warn" : null;
  }
  if (lastRendered && lastRendered.html === nextHtml && lastRendered.tone === nextTone) {
    return;
  }
  whoEl.innerHTML = nextHtml;
  if (nextTone) whoEl.dataset.tone = nextTone;
  else delete whoEl.dataset.tone;
  if (lastRendered) {
    lastRendered.html = nextHtml;
    lastRendered.tone = nextTone;
  }
}

/**
 * Resolve the link token into an auth state, render the header line and
 * expose the token to the page while the link is valid.
 * @param {object} options
 * @param {string|null} options.token - raw link token
 * @param {object|null} options.payload - decoded token payload
 * @param {HTMLElement} options.whoEl - header element for the identity line
 * @param {Function} options.t - i18n lookup
 * @param {Function} options.escapeHtml
 * @param {Function} [options.onExpire] - called once when a valid link runs out
 * @returns {{readonly state: {kind: "noToken"|"malformed"|"expired"|"ok"}}}
 */
export function bootstrapAuthSession({
  token,
  payload,
  whoEl,
  t,
  escapeHtml,
  onExpire = null,
  windowRef = window,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let authState;
  if (!token) {
    authState = { kind: "noToken" };
  } else if (!payload || !payload.discordId) {
    authState = { kind: "malformed" };
  } else {
    const expSec = payload.exp || 0;
    authState = {
      kind: expSec && expSec < nowSec() ? "expired" : "ok",
      expSec,
      username: typeof payload.username === "string" ? payload.username : null,
    };
  }

  const lastRendered = { html: null, tone: null };
  const render = () => renderWho({ whoEl, authState, t, escapeHtml, lastRendered });
  render();

  let timer = null;
  if (authState.kind === "ok") {
    windowRef.__artistSyncToken = token;
    windowRef.__artistDiscordId = payload.discordId;
    timer = setIntervalFn(() => {
      if (authState.expSec && authState.expSec <= nowSec()) {
        authState = { kind: "expired" };
        clearIntervalFn(timer);
        timer = null;
        render();
        if (onExpire) onExpire();
        return;
      }
      render();
    }, 1000);
  }

  function stop(blockedKind = null) {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (blockedKind && authState.kind !== blockedKind) {
      authState = { kind: blockedKind };
      render();
    }
  }

  return {
    get state() {
      return authState;
    },
    stop,
  };
}

/**
 * Map a Local Reader API error status/message to the blocked-screen kind.
 * @param {number} status
 * @param {string} [error]
 * @returns {"disabled"|"revoked"|"expired"|"malformed"|null}
 */
export function blockedKindForResponse(status, error = "") {
  if (status === 409) return "disabled";
  if (status !== 401) return null;
  if (/revoked/.test(error)) return "revoked";
  if (/expired/.test(error)) return "expired";
  return "malformed";
}

/**
 * Validate a `/api/me/roster` HTTP response and parsed JSON body.
 * Treats HTTP 200 responses with non-JSON or missing `accounts` arrays as a
 * retryable roster error rather than an empty roster.
 * @param {{ ok: boolean, status: number }} resp
 * @param {object|null} data
 * @returns {{ rosterAccounts: Array<object>, rosterError?: string, blockedKind?: string|null }}
 */
export function parseRosterSnapshotResponse(resp, data) {
  if (resp.ok) {
    if (Array.isArray(data?.accounts)) {
      return { rosterAccounts: data.accounts };
    }
    return { rosterAccounts: [], rosterError: "invalid roster response" };
  }
  const rosterError = data?.error || `HTTP ${resp.status}`;
  return {
    rosterAccounts: [],
    rosterError,
    blockedKind: blockedKindForResponse(resp.status, rosterError),
  };
}
