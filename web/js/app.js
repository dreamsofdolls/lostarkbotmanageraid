// Local Reader - streaming SQLite via wa-sqlite, one-button sync.
//
// Architecture choices:
//   - vanilla JS (no React/Next/Vite). The page parses the signed URL,
//     restores FSA permission, watches encounters.db revisions, queries
//     SQLite, builds a roster diff, then syncs it with two POSTs: store the
//     delta preview as a job, then apply that job. The state machine is
//     explicit, so a UI framework would add runtime weight without improving
//     the file/query correctness boundary.
//   - wa-sqlite (asyncify build) served from this deployment. A custom
//     async VFS (web/js/sync/file/file-vfs.js) that streams from File.slice()
//     instead of loading the whole file into memory, so multi-GB
//     encounters.db files don't blow Chrome's ArrayBuffer cap.
//   - SQLite only fetches the B-tree pages it needs - tens of MB even
//     on a 4 GB DB. Schema-detection via PRAGMA table_info adapts the
//     query to whichever LOA Logs version wrote the file.
//   - Every screen change goes through setStage(); styles.css keys the
//     transitions off main[data-stage].
//   - Active locale comes from the JWT token payload (`lang` field
//     minted by the bot). web/js/core/i18n.js + web/js/core/locales.js power the
//     vi/jp/en string swap. data-i18n attributes in index.html drive
//     the static-text swap; dynamic UI strings call t() inline.

"use strict";

import {
  setActiveLang,
  applyDomTranslations,
  t,
} from "/sync/js/core/i18n.js";
import {
  blockedKindForResponse,
  bootstrapAuthSession,
  decodePayload,
  readAndScrubLocalSyncToken,
  resolveCompanionScope,
} from "/sync/js/core/auth.js";
import { escapeHtml } from "/sync/js/core/html.js";
import { createPageView } from "/sync/js/page/view.js";
import { createFileInput } from "/sync/js/page/file-input.js";
import { createPagePreview } from "/sync/js/page/preview.js";

const $ = (id) => document.getElementById(id);
const stage = $("stage");
const well = $("well");
const promptFace = well.querySelector(".face-prompt");
const promptTitle = $("prompt-title");
const promptHint = $("prompt-hint");
const countEl = $("count");
const syncBtn = $("sync-btn");
const doneTitle = $("done-title");
const doneRejected = $("done-rejected");
const warnEl = $("warn");
const statusEl = $("status");
const fileLine = stage.querySelector(".file-line");
const fileMeta = $("file-meta");
const changeFileBtn = $("change-file");
const whoEl = $("who");

// Mutable page state shared by the view, file input, preview refresh and send code.
const page = {
  // Cache only the last atomically committed query result so the Sync button
  // can POST it without accepting data from a superseded refresh.
  lastDeltas: null,
  lastPartyDeltas: null,
  lastSupportCandidates: [],
  lastSupportWeekKey: "",
  lastClearCount: 0,
  previewUtilsPromise: null,
  supportBuffQueryPromise: null,
  selectedLocalFile: null,
  selectedFileHandle: null,
  selectedFileRevision: null,
  lastRenderedRevision: null,
  fileChangeMonitor: null,
  selectionSerial: 0,
  sqliteRuntimePromise: null,
  previewRetryTimer: null,
  previewRetryAttempts: 0,
  // The job this page stored and has not seen applied. A retry must reuse it:
  // the gates an earlier attempt wrote reach party propagation only through
  // the same job, and a new job would supersede it.
  pendingJobId: null,
  // A remembered file whose read permission needs a click to re-grant.
  pendingRestoreHandle: null,
  currentPrompt: { titleKey: "well.drop", hintKey: "well.dropHint" },
  shownCount: 0,
  countFrame: 0,
  dragDepth: 0,
  // True from a Sync click until its requests settle. The pre-send refresh
  // commits a preview mid-click, and that commit must not move the stage.
  sendInFlight: false,
};

class ApiError extends Error {
  constructor(status, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
  }
}

// ----- Stage rendering -----

const {
  updateSyncButton,
  setStage,
  syncOwnsStage,
  setBusy,
  renderPromptText,
  showPrompt,
  showCount,
  setStatus,
  clearStatus,
  renderFileLine,
  renderConflictWarning,
  showEmpty,
  showProblem,
} = createPageView(page, {
  stage, well, promptFace, promptTitle, promptHint, countEl, syncBtn, statusEl, fileLine, fileMeta, warnEl,
}, { isPreviewIdle: () => previewRefreshRunner.isIdle() });

// kind: noToken | malformed | expired | revoked | disabled
function showBlocked(kind) {
  stopFileMonitoring();
  // A file read still in flight must not come back and replace this screen.
  page.selectionSerial += 1;
  resetSyncSurface({ keepFile: false });
  page.pendingRestoreHandle = null;
  clearStatus();
  setBusy(false);
  setStage("blocked");
  showPrompt(`identity.${kind}`, `identity.${kind}Hint`);
}

// ----- 1. Token parsing + i18n bootstrap -----
//
// Token is decoded client-side (no fetch) since it carries Discord ID + lang
// + expiry signed by the bot's HMAC secret. The decode is presentational
// only because the server re-verifies every POST; only the payload fields are
// needed on the client.

// New links keep the bearer token in the URL fragment, which browsers never
// send to Railway/proxy access logs or Referer headers. Query parsing remains
// as a migration fallback for previously issued short-lived links.
const token = readAndScrubLocalSyncToken(window);

const payload = token ? decodePayload(token) : null;
const syncScope = resolveCompanionScope(payload);

// Resolve the active language BEFORE rendering anything user-facing.
// Token's `lang` field is the bot-side getUserLanguage(discordId) result
// at mint time. Falls back to vi (User.language schema default) when:
//   - no token present (page opened without a Discord link)
//   - token is malformed (bad payload)
//   - token doesn't carry lang (legacy mint before Phase i18n)
window.__artistSyncScope = syncScope;
setActiveLang(payload?.lang || "vi");
applyDomTranslations();

// Static <html lang> + <body dir> attributes follow the active locale so
// fonts + line-breaking heuristics match. JP/Chinese-derived glyphs in
// particular benefit from the right `lang` hint for browser font fallback.
document.documentElement.setAttribute("lang", window.__artistLang || "vi");

const authSession = bootstrapAuthSession({
  token,
  payload,
  whoEl,
  t,
  escapeHtml,
  onExpire: () => showBlocked("expired"),
});

// ----- Preview refresh -----

const {
  stopFileMonitoring,
  clearPreviewRetry,
  loadSupportBuffQuery,
  previewRefreshRunner,
  resetSyncSurface,
  queuePreviewRefresh,
  activateSyncPreview,
  ensureFreshPreviewBeforeSend,
  refreshSelectedFile,
} = createPagePreview(page, {
  stage,
}, {
  updateSyncButton,
  setStage,
  syncOwnsStage,
  setBusy,
  showPrompt,
  showCount,
  setStatus,
  clearStatus,
  renderFileLine,
  renderConflictWarning,
  showProblem,
  showBlocked,
  syncScope,
});

// ----- 2. File pick / drop / restore -----

const { attemptRestoreFromIdb } = createFileInput(page, {
  stage, well, syncBtn, changeFileBtn,
}, {
  setStage,
  renderPromptText,
  showPrompt,
  setStatus,
  clearStatus,
  renderFileLine,
  stopFileMonitoring,
  resetSyncSurface,
  queuePreviewRefresh,
  activateSyncPreview,
});

if (authSession.state.kind === "ok") {
  showEmpty();
  attemptRestoreFromIdb().catch((err) => {
    console.warn("[local-sync] restore attempt threw:", err?.message || err);
  });
} else {
  showBlocked(authSession.state.kind);
}

window.addEventListener("beforeunload", () => {
  stopFileMonitoring();
  clearPreviewRetry();
  previewRefreshRunner.invalidate();
});

// ----- 4. Sync -----


async function postJson(path, body) {
  const resp = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${window.__artistSyncToken}`,
    },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) throw new ApiError(resp.status, data?.error);
  return data;
}

async function createPreviewJob() {
  const data = await postJson("/api/local-sync/preview-job", {
    deltas: page.lastDeltas.map((delta) => ({ ...delta })),
    partyDeltas: (page.lastPartyDeltas || []).map((delta) => ({ ...delta })),
  });
  return data.jobId;
}

// Back from a Sync attempt that wrote nothing, to whatever the current
// preview shows.
function returnToPreview(tone, key) {
  if (page.lastClearCount > 0) {
    setStage("ready");
    showCount(page.lastClearCount);
  } else {
    setStage("nothing");
    showPrompt("well.nothing", "well.nothingHint");
  }
  if (key) setStatus(tone, key);
}


function renderApplyOutcome(outcome) {
  if (outcome.state === "applied") {
    page.pendingJobId = null;
    page.lastDeltas = [];
    page.lastPartyDeltas = [];
    page.lastSupportCandidates = [];
    page.lastSupportWeekKey = "";
    page.lastClearCount = 0;
    // Only a number is interpolated into the markup of done.title.
    doneTitle.innerHTML = t("done.title", { n: Number(outcome.written?.raids) || 0 });
    const rejected = Number(outcome.rejected) || 0;
    doneRejected.hidden = rejected === 0;
    doneRejected.textContent = rejected > 0 ? t("done.rejected", { n: rejected }) : "";
    clearStatus();
    setStage("done");
    // Re-read against the updated roster. A clear logged during the sync may
    // already sit behind the monitor baseline, so no file change would show it.
    refreshSelectedFile();
    return;
  }
  if (outcome.retryable) {
    const written = Number(outcome.written?.raids) || 0;
    setStage("error");
    if (written > 0) setStatus("error", "sync.partial", { done: written, total: page.lastClearCount });
    else setStatus("error", "sync.retryable");
    return;
  }
  if (outcome.state === "busy" || outcome.state === "applying") {
    setStage("error");
    setStatus("warn", "sync.busy");
    return;
  }
  // expired, superseded, cancelled or failed: this job can no longer be
  // applied, so the next Sync builds a fresh one from a new read.
  page.pendingJobId = null;
  setStage("error");
  setStatus("warn", "sync.stale");
  refreshSelectedFile();
}

function renderSyncError(err) {
  const blockedKind = err instanceof ApiError ? blockedKindForResponse(err.status, err.message) : null;
  if (blockedKind) {
    showBlocked(blockedKind);
    return;
  }
  if (err instanceof ApiError && err.status === 404) {
    page.pendingJobId = null;
    setStage("error");
    setStatus("warn", "sync.stale");
    refreshSelectedFile();
    return;
  }
  setStage("error");
  if (err instanceof ApiError) setStatus("error", "sync.failed", { status: err.status });
  else setStatus("error", "sync.networkError");
}

syncBtn.addEventListener("click", async () => {
  if (page.sendInFlight) return;
  page.sendInFlight = true;
  // A blocked link or another picked file resets the selection mid-click, and
  // this click's outcome must not replace that screen.
  const clickSelection = page.selectionSerial;
  clearStatus();
  setStage("syncing");
  try {
    if (!page.pendingJobId) {
      const fresh = await ensureFreshPreviewBeforeSend();
      if (clickSelection !== page.selectionSerial) return;
      if (!fresh) {
        returnToPreview("warn", "sync.fileBusy");
        return;
      }
      if (page.lastRenderedRevision?.writeVersion === 2) {
        returnToPreview("warn", "sync.walUnsafe");
        return;
      }
      if (!(page.lastDeltas?.length > 0)) {
        returnToPreview();
        return;
      }
      const jobId = await createPreviewJob();
      if (clickSelection !== page.selectionSerial) return;
      page.pendingJobId = jobId;
    }
    const supportCandidatesToSend = syncScope !== "solo" && Array.isArray(page.lastSupportCandidates)
      ? [...page.lastSupportCandidates]
      : [];
    const supportWeekKeyToSend = page.lastSupportWeekKey;
    const outcome = await postJson("/api/local-sync/apply", { jobId: page.pendingJobId });
    if (clickSelection !== page.selectionSerial) return;
    if (outcome?.state === "applied" && supportCandidatesToSend.length > 0) {
      void loadSupportBuffQuery()
        .then(({ forwardSupportCandidatesInChunks }) => forwardSupportCandidatesInChunks(
          supportCandidatesToSend,
          { weekKey: supportWeekKeyToSend, postJson },
        ))
        .catch((err) => {
          console.warn("[local-sync] support whitelist forward failed (non-fatal):", err?.message || err);
        });
    }
    renderApplyOutcome(outcome);
  } catch (err) {
    console.error("[local-sync] sync failed:", err);
    if (clickSelection !== page.selectionSerial) return;
    renderSyncError(err);
  } finally {
    page.sendInFlight = false;
    updateSyncButton();
  }
});
