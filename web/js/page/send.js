/**
 * web/js/page/send.js
 * Local Reader Sync button: builds the preview job, applies it, and renders
 * the outcome or the error. Attaches the button listener when built.
 */

import { t } from "../core/i18n.js";
import { blockedKindForResponse } from "../core/auth.js";

const BUSY_APPLY_STATES = new Set(["busy", "applying"]);

class ApiError extends Error {
  constructor(status, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
  }
}

/**
 * Attach the Sync button over the page state.
 * @param {object} page - shared page state from app.js
 * @param {object} dom - syncBtn, doneTitle, doneRejected
 * @param {object} deps - updateSyncButton, setStage, showPrompt, showCount, setStatus, clearStatus, showBlocked, syncScope, extractAndForwardSupportCandidates, ensureFreshPreviewBeforeSend, refreshSelectedFile
 * @returns {void}
 */
export function createPageSend(page, dom, deps) {
  const { syncBtn, doneTitle, doneRejected } = dom;
  const {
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
  } = deps;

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

  const applyOutcomeRules = [
    {
      matches: (outcome) => outcome.state === "applied",
      handle: (outcome) => {
        page.pendingJobId = null;
        page.lastDeltas = [];
        page.lastPartyDeltas = [];
        page.lastQueryRows = null;
        page.lastDiffSqlPresent = false;
        page.lastSqliteColumns = null;
        page.lastWeekStartMs = 0;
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
      },
    },
    {
      matches: (outcome) => Boolean(outcome.retryable),
      handle: (outcome) => {
        const written = Number(outcome.written?.raids) || 0;
        setStage("error");
        if (written > 0) setStatus("error", "sync.partial", { done: written, total: page.lastClearCount });
        else setStatus("error", "sync.retryable");
      },
    },
    {
      matches: (outcome) => BUSY_APPLY_STATES.has(outcome.state),
      handle: () => {
        setStage("error");
        setStatus("warn", "sync.busy");
      },
    },
  ];

  function renderApplyOutcome(outcome) {
    const matched = applyOutcomeRules.find((rule) => rule.matches(outcome));
    if (matched) {
      matched.handle(outcome);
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
        const preSendBlockers = [
          { blocked: !fresh, args: ["warn", "sync.fileBusy"] },
          { blocked: page.lastRenderedRevision?.writeVersion === 2, args: ["warn", "sync.walUnsafe"] },
          { blocked: !(page.lastDeltas?.length > 0), args: [] },
        ];
        const blocker = preSendBlockers.find((rule) => rule.blocked);
        if (blocker) {
          returnToPreview(...blocker.args);
          return;
        }
        const jobId = await createPreviewJob();
        if (clickSelection !== page.selectionSerial) return;
        page.pendingJobId = jobId;
      }
      const supportSource = syncScope !== "solo" && page.selectedLocalFile && Array.isArray(page.lastQueryRows)
        ? {
            file: page.selectedLocalFile,
            revision: page.selectedFileRevision,
            rows: page.lastQueryRows,
            diffSqlPresent: page.lastDiffSqlPresent,
            preloadedColumns: page.lastSqliteColumns,
            currentWeekStartMs: page.lastWeekStartMs,
            supportWeekKey: page.lastSupportWeekKey,
          }
        : null;
      const outcome = await postJson("/api/local-sync/apply", { jobId: page.pendingJobId });
      if (clickSelection !== page.selectionSerial) return;
      if (outcome?.state === "applied" && supportSource && typeof extractAndForwardSupportCandidates === "function") {
        void extractAndForwardSupportCandidates(supportSource, postJson).catch((err) => {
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
}
