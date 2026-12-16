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
//   - This file holds the shared page state, the DOM lookups and the auth
//     boot, and builds the modules in web/js/page/ in dependency order:
//     view, preview, file input, then send.

"use strict";

import {
  setActiveLang,
  applyDomTranslations,
  t,
} from "/sync/js/core/i18n.js";
import {
  bootstrapAuthSession,
  decodePayload,
  readAndScrubLocalSyncToken,
  resolveCompanionScope,
} from "/sync/js/core/auth.js";
import { escapeHtml } from "/sync/js/core/html.js";
import { createPageView } from "/sync/js/page/view.js";
import { createFileInput } from "/sync/js/page/file-input.js";
import { createPagePreview } from "/sync/js/page/preview.js";
import { createPageSend } from "/sync/js/page/send.js";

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
  lastQueryRows: null,
  lastDiffSqlPresent: false,
  lastSqliteColumns: null,
  lastWeekStartMs: 0,
  lastSupportWeekKey: "",
  cachedEncounterQuery: null,
  lastForwardedSupportKey: "",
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

let authSession = null;

// kind: noToken | malformed | expired | revoked | disabled
function showBlocked(kind) {
  authSession?.stop(kind);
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

authSession = bootstrapAuthSession({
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
  extractAndForwardSupportCandidates,
  warmupPreviewResources,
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
  // Overlap WASM + catalog warmup with IndexedDB restore / user file picking
  // so cold opens do not wait serially for the 2 MB wa-sqlite binary.
  warmupPreviewResources();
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

// ----- 3. Sync -----

createPageSend(page, {
  syncBtn, doneTitle, doneRejected,
}, {
  updateSyncButton,
  setStage,
  showPrompt,
  showCount,
  setStatus,
  clearStatus,
  showBlocked,
  syncScope,
  extractAndForwardSupportCandidates,
  ensureFreshPreviewBeforeSend,
  refreshSelectedFile,
});
