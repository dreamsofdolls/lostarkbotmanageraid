/**
 * web/js/page/preview.js
 * Local Reader preview refresh: reads the picked LOA Logs file with wa-sqlite,
 * fetches the roster snapshot, commits the preview the Sync button sends, and
 * watches the file for changes with retries. Owns the latest-only refresh runner.
 */

import { parseRosterSnapshotResponse } from "../core/auth.js";
import {
  listColumns,
  quoteIdent,
  resolveEncounterSource,
} from "../sync/sqlite-schema.js";
import {
  MAX_ENCOUNTER_GROUPS,
  buildEncounterPreviewSql,
  filterRowsForSyncScope,
} from "../sync/encounter-query.js";
import { computePreviewState } from "../sync/preview-state.js";
import {
  createLatestOnlyRunner,
  fileRevisionKey,
  readFileHandleSnapshot,
  readFileRevision,
  readStableFileHandleSnapshot,
  resolveRetryableFileSnapshot,
  sameFileRevision,
} from "../sync/file/file-change-monitor.js";

const PRE_SEND_CHANGE_SETTLE_MS = 80;
const SQLITE_READONLY_PRAGMAS = "PRAGMA cache_size = -16384; PRAGMA temp_store = MEMORY;";

/**
 * Build the preview refresh over the page state.
 * @param {object} page - shared page state from app.js
 * @param {object} dom - stage
 * @param {object} deps - updateSyncButton, setStage, syncOwnsStage, setBusy, showPrompt, showCount, setStatus, clearStatus, renderFileLine, renderConflictWarning, showProblem, showBlocked, syncScope
 * @returns {object} stopFileMonitoring, clearPreviewRetry, extractAndForwardSupportCandidates, warmupPreviewResources, previewRefreshRunner, resetSyncSurface, queuePreviewRefresh, activateSyncPreview, ensureFreshPreviewBeforeSend, refreshSelectedFile
 */
export function createPagePreview(page, dom, deps) {
  const { stage } = dom;
  const {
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
  } = deps;

  function makeAbortError(message = "preview superseded") {
    const error = new Error(message);
    error.name = "AbortError";
    return error;
  }

  function makeProblemError(problemKey, message) {
    const error = new Error(message);
    error.problemKey = problemKey;
    return error;
  }

  function throwIfPreviewSuperseded(context, expectedSelection = page.selectionSerial) {
    if (context?.signal?.aborted
        || (typeof context?.isCurrent === "function" && !context.isCurrent())
        || expectedSelection !== page.selectionSerial) {
      throw makeAbortError();
    }
  }

  function stopFileMonitoring() {
    page.fileChangeMonitor?.stop();
    page.fileChangeMonitor = null;
  }

  function clearPreviewRetry({ resetAttempts = true } = {}) {
    if (page.previewRetryTimer != null) clearTimeout(page.previewRetryTimer);
    page.previewRetryTimer = null;
    if (resetAttempts) page.previewRetryAttempts = 0;
  }

  function schedulePreviewRetry(expectedSelection = page.selectionSerial) {
    const hasRetrySource = Boolean(page.selectedFileHandle || (page.selectedLocalFile && page.selectedFileRevision));
    if (page.previewRetryTimer != null || !hasRetrySource) return;
    const delay = Math.min(30_000, 1_250 * (2 ** Math.min(page.previewRetryAttempts, 5)));
    page.previewRetryAttempts += 1;
    page.previewRetryTimer = setTimeout(async () => {
      page.previewRetryTimer = null;
      if (expectedSelection !== page.selectionSerial) return;
      if (!page.selectedFileHandle && (!page.selectedLocalFile || !page.selectedFileRevision)) return;
      try {
        const snapshot = await resolveRetryableFileSnapshot({
          handle: page.selectedFileHandle,
          file: page.selectedLocalFile,
          revision: page.selectedFileRevision,
        });
        if (!snapshot) {
          schedulePreviewRetry(expectedSelection);
          return;
        }
        page.selectedLocalFile = snapshot.file;
        page.selectedFileRevision = snapshot.revision;
        void queuePreviewRefresh(snapshot, {
          reason: "retry",
          expectedSelection,
        });
      } catch (error) {
        console.warn("[local-sync] realtime retry failed:", error?.message || error);
        schedulePreviewRetry(expectedSelection);
      }
    }, delay);
  }

  function loadPreviewUtils() {
    if (!page.previewUtilsPromise) {
      page.previewUtilsPromise = import("/sync/js/sync/preview-utils.js").then(async (mod) => {
        await mod.loadCatalog();
        return mod;
      }).catch((err) => {
        page.previewUtilsPromise = null;
        throw err;
      });
    }
    return page.previewUtilsPromise;
  }

  function loadSupportBuffQuery() {
    if (!page.supportBuffQueryPromise) {
      page.supportBuffQueryPromise = import("/sync/js/sync/support-buff-query.js").catch((err) => {
        page.supportBuffQueryPromise = null;
        throw err;
      });
    }
    return page.supportBuffQueryPromise;
  }

  const previewRefreshRunner = createLatestOnlyRunner(runPreviewRefresh);
  // FileBackedVFS holds one active file mapping per tab. Serialize every
  // SQLite open/query/close pass so deferred support extraction and realtime
  // preview refreshes never overlap on vfs.setFile().
  let sqliteAccessChain = Promise.resolve();

  function withSqliteLock(fn) {
    const run = sqliteAccessChain.then(fn, fn);
    sqliteAccessChain = run.then(() => {}, () => {});
    return run;
  }

  function resetSyncSurface({ keepFile = true } = {}) {
    clearPreviewRetry();
    previewRefreshRunner.invalidate();
    if (!keepFile) {
      page.selectedLocalFile = null;
      page.selectedFileHandle = null;
      page.selectedFileRevision = null;
      page.cachedEncounterQuery = null;
      page.lastForwardedSupportKey = "";
    }
    page.lastDeltas = null;
    page.lastPartyDeltas = null;
    page.lastQueryRows = null;
    page.lastDiffSqlPresent = false;
    page.lastSqliteColumns = null;
    page.lastWeekStartMs = 0;
    page.lastSupportWeekKey = "";
    page.lastRenderedRevision = null;
    page.lastClearCount = 0;
    page.pendingJobId = null;
    renderConflictWarning([]);
  }

  function queuePreviewRefresh(snapshot, {
    reason = "manual",
    showLoading = false,
    expectedSelection = page.selectionSerial,
    scheduleOnFailure = true,
  } = {}) {
    if (!snapshot?.file || !snapshot?.revision) return Promise.resolve(null);
    if (reason !== "retry") clearPreviewRetry();
    if (showLoading) {
      setStage("reading");
      showPrompt("well.reading", "well.readingHint");
    }
    setBusy(true);
    updateSyncButton();
    const promise = previewRefreshRunner.request({
      ...snapshot,
      handle: page.selectedFileHandle,
      reason,
      expectedSelection,
    });
    promise.catch((error) => {
      if (error?.name === "AbortError" || expectedSelection !== page.selectionSerial) return;
      console.error("[local-sync] preview refresh failed:", error);
      if (!syncOwnsStage()) showProblem(error.problemKey || "problem.openFailed");
      if (scheduleOnFailure && !error.problemKey) schedulePreviewRetry(expectedSelection);
    }).finally(() => {
      if (previewRefreshRunner.isIdle()) setBusy(false);
      updateSyncButton();
    });
    return promise;
  }

  async function activateSyncPreview(file, { revision = null } = {}) {
    if (!file) return;
    const nextRevision = revision || await readFileRevision(file);
    return queuePreviewRefresh({ file, revision: nextRevision }, {
      reason: "initial",
      showLoading: true,
      expectedSelection: page.selectionSerial,
    });
  }

  // wa-sqlite + FileBackedVFS only reads the SQLite B-tree pages touched by
  // the query (~tens of MB on a 4 GB DB), so file size is no limit. Trade-off:
  // more async coordination, and the asyncify-built WASM is ~2 MB uncompressed
  // (served compressed over HTTP).

  const WA_SQLITE_BASE = "/sync/vendor/wa-sqlite";

  async function loadSqliteRuntime() {
    if (!page.sqliteRuntimePromise) {
      page.sqliteRuntimePromise = (async () => {
        // Imports and WASM compilation are cached once for the entire tab.
        // Realtime refreshes only swap the File snapshot inside the same VFS.
        const [SQLiteESMFactoryModule, SQLiteAPI, FileVfsModule] = await Promise.all([
          import(`${WA_SQLITE_BASE}/dist/wa-sqlite-async.mjs`),
          import(`${WA_SQLITE_BASE}/src/sqlite-api.js`),
          import("/sync/js/sync/file/file-vfs.js"),
        ]);
        const module = await SQLiteESMFactoryModule.default();
        const sqlite3 = SQLiteAPI.Factory(module);
        const vfs = await FileVfsModule.FileBackedVFS.create("file-vfs", module);
        sqlite3.vfs_register(vfs, false);
        return { sqlite3, SQLiteAPI, vfs };
      })().catch((error) => {
        page.sqliteRuntimePromise = null;
        throw error;
      });
    }
    return page.sqliteRuntimePromise;
  }

  async function openReadonlySqlite(file, run, { checkSuperseded = null } = {}) {
    const { sqlite3, SQLiteAPI, vfs } = await loadSqliteRuntime();
    if (checkSuperseded) checkSuperseded();
    return withSqliteLock(async () => {
      if (checkSuperseded) checkSuperseded();
      vfs.setFile("encounters.db", file);
      let db = null;
      try {
        db = await sqlite3.open_v2(
          "encounters.db",
          SQLiteAPI.SQLITE_OPEN_READONLY,
          "file-vfs"
        );
        try {
          await sqlite3.exec(db, SQLITE_READONLY_PRAGMAS);
        } catch {
          // Optional performance PRAGMAs must not fail read-only queries.
        }
        return await run(sqlite3, db);
      } finally {
        try {
          if (db != null) await sqlite3.close(db);
        } finally {
          await vfs.close();
        }
      }
    });
  }

  async function queryPreviewFile(file, context, expectedSelection) {
    return openReadonlySqlite(
      file,
      (sqlite3, db) => runPreviewQuery(sqlite3, db, context, expectedSelection),
      { checkSuperseded: () => throwIfPreviewSuperseded(context, expectedSelection) }
    );
  }

  // Query the current LOA Logs preview table first. Recent LOA Logs versions
  // moved boss/char/difficulty/clear metadata from `encounter` into
  // `encounter_preview`; `encounter` now stores mostly raw damage totals.
  // Fall back to the older single-table shape for legacy DBs.
  async function runPreviewQuery(sqlite3, db, context, expectedSelection) {
    const [previewCols, encounterCols] = await Promise.all([
      listColumns(sqlite3, db, "encounter_preview"),
      listColumns(sqlite3, db, "encounter"),
    ]);
    throwIfPreviewSuperseded(context, expectedSelection);
    if (previewCols.size === 0 && encounterCols.size === 0) {
      return { kind: "problem", key: "problem.notLoaLogs" };
    }
    const source = resolveEncounterSource({ previewCols, encounterCols });
    if (!source) {
      // Column lists go to the console for bug reports; the page stays short.
      console.warn("[local-sync] encounter columns missing:", {
        encounter_preview: [...previewCols],
        encounter: [...encounterCols],
      });
      return { kind: "problem", key: "problem.schema" };
    }
    const { table, bossCol, tsCol, charCol, diffCol, clearedCol, playersCol } = source;
    const tableSql = quoteIdent(table);
    const bossSql = quoteIdent(bossCol);
    const tsSql = quoteIdent(tsCol);
    const diffSql = diffCol ? quoteIdent(diffCol) : null;
    const clearedSql = clearedCol ? quoteIdent(clearedCol) : null;
    const charSql = charCol ? quoteIdent(charCol) : null;
    const playersSql = playersCol ? quoteIdent(playersCol) : null;
    // Lazy-load preview-utils once per preview. The reset-window helper is
    // needed before SQL so the DB scan only covers the active raid week.
    const { currentWeeklyResetStartMs } = await loadPreviewUtils();
    throwIfPreviewSuperseded(context, expectedSelection);
    const currentWeekStartMs = currentWeeklyResetStartMs();
    if (syncScope === "solo" && !diffSql) {
      return { kind: "problem", key: "problem.soloDifficulty" };
    }
    const sql = buildEncounterPreviewSql({
      tableSql,
      bossSql,
      tsSql,
      diffSql,
      clearedSql,
      charSql,
      playersSql,
      scope: syncScope,
    });
    const rows = [];
    try {
      await sqlite3.exec(db, sql.replace("?", String(currentWeekStartMs)), (row) => {
        rows.push(row);
      });
    } catch (err) {
      console.error("[local-sync] encounter query failed:", { table, bossCol, tsCol }, err);
      throw makeProblemError("problem.schema", err?.message || String(err));
    }
    throwIfPreviewSuperseded(context, expectedSelection);
    const scopedRows = filterRowsForSyncScope(rows, syncScope);
    if (scopedRows.length === 0) {
      return { kind: "none", currentWeekStartMs };
    }

    const supportWeekKey = new Date(currentWeekStartMs).toISOString().slice(0, 10);
    return {
      kind: "rows",
      rows: scopedRows,
      diffSqlPresent: Boolean(diffSql),
      supportWeekKey,
      currentWeekStartMs,
      preloadedColumns: { encounterCols, previewCols },
    };
  }

  async function extractAndForwardSupportCandidates(source, postJson) {
    if (syncScope === "solo" || !source?.file || !Array.isArray(source.rows) || source.rows.length === 0) {
      return;
    }
    const utils = await loadPreviewUtils();
    if (!utils.isSupportWhitelistEnabled()) return;

    const revKey = fileRevisionKey(source.revision);
    const forwardKey = revKey ? `${revKey}::${source.supportWeekKey || ""}` : "";
    if (forwardKey && page.lastForwardedSupportKey === forwardKey) return;

    const {
      hasEligibleSupportPreviewRow,
      querySupportBuffCandidates,
      forwardSupportCandidatesInChunks,
    } = await loadSupportBuffQuery();
    const resolveSupportRaidGate = (boss, rawDifficulty) => {
      const gateInfo = utils.getRaidGateForBoss(boss);
      const difficulty = utils.normalizeDifficulty(rawDifficulty);
      if (!gateInfo || !difficulty) return null;
      return { raidKey: gateInfo.raidKey, difficulty, gate: gateInfo.gate };
    };
    const mayHaveEligibleSupportClear =
      !source.diffSqlPresent
      || source.rows.length >= MAX_ENCOUNTER_GROUPS
      || hasEligibleSupportPreviewRow(source.rows, resolveSupportRaidGate);
    if (!mayHaveEligibleSupportClear) {
      if (forwardKey) page.lastForwardedSupportKey = forwardKey;
      return;
    }

    const extracted = await openReadonlySqlite(source.file, (sqlite3, db) => (
      querySupportBuffCandidates(sqlite3, db, {
        currentWeekStartMs: source.currentWeekStartMs,
        resolveRaidGate: resolveSupportRaidGate,
        preloadedColumns: source.preloadedColumns || null,
      })
    ));
    if (extracted?.supported && Array.isArray(extracted.candidates) && extracted.candidates.length > 0) {
      await forwardSupportCandidatesInChunks(extracted.candidates, {
        weekKey: source.supportWeekKey || "",
        postJson,
      });
    }
    if (forwardKey) page.lastForwardedSupportKey = forwardKey;
  }

  function warmupPreviewResources() {
    void loadSqliteRuntime().catch(() => {});
    void loadPreviewUtils().catch(() => {});
  }

  // Pure-data half of the preview pipeline. It deliberately returns a state
  // object instead of mutating the DOM: only runPreviewRefresh may commit, after
  // one final file-revision check proves the SQLite snapshot is still current.
  async function fetchRosterSnapshot(context) {
    try {
      const resp = await fetch("/api/me/roster", {
        signal: context?.signal,
        headers: { "Authorization": `Bearer ${window.__artistSyncToken}` },
      });
      const data = await resp.json().catch(() => null);
      const parsed = parseRosterSnapshotResponse(resp, data);
      if (parsed.rosterError) {
        console.warn("[local-sync] roster fetch failed:", resp.status, parsed.rosterError);
      }
      return parsed;
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      console.warn("[local-sync] roster fetch threw:", err?.message || err);
      return { rosterAccounts: [], rosterError: err?.message || String(err) };
    }
  }

  async function buildPreviewStateFromRows(
    rows,
    context,
    expectedSelection,
    { previewUtilsReady = null, rosterSnapshotReady = null } = {}
  ) {
    // Both promises are started before SQLite opens. Awaiting them here overlaps
    // catalog/roster I/O with WASM setup and the weekly encounter scan.
    const utilsPromise = previewUtilsReady || loadPreviewUtils();
    const rosterPromise = rosterSnapshotReady || fetchRosterSnapshot(context);
    const utils = await utilsPromise;
    throwIfPreviewSuperseded(context, expectedSelection);
    const { rosterAccounts, rosterError, blockedKind } = await rosterPromise;
    throwIfPreviewSuperseded(context, expectedSelection);
    return {
      ...computePreviewState({ rows, rosterAccounts, utils, syncScope }),
      rosterError,
      blockedKind,
    };
  }

  function commitPreview(result) {
    if (result.kind === "problem") {
      page.lastDeltas = [];
      page.lastPartyDeltas = [];
      page.lastQueryRows = null;
      page.lastDiffSqlPresent = false;
      page.lastSqliteColumns = null;
      page.lastWeekStartMs = 0;
      page.lastSupportWeekKey = "";
      page.lastClearCount = 0;
      if (!syncOwnsStage()) showProblem(result.key);
      return;
    }
    const state = result.kind === "rows" ? result.state : null;
    page.lastDeltas = state?.deltas || [];
    page.lastPartyDeltas = state?.partyDeltas || [];
    page.lastQueryRows = result.kind === "rows" ? result.rows : null;
    page.lastDiffSqlPresent = result.kind === "rows" ? Boolean(result.diffSqlPresent) : false;
    page.lastSqliteColumns = result.kind === "rows" ? (result.preloadedColumns || null) : null;
    page.lastWeekStartMs = result.kind === "rows" ? (Number(result.currentWeekStartMs) || 0) : 0;
    page.lastSupportWeekKey = result.supportWeekKey || "";
    page.lastClearCount = state?.clearCount || 0;
    renderConflictWarning(state?.conflicts || []);
    if (syncOwnsStage()) return;
    const current = stage.dataset.stage;
    if (page.lastClearCount > 0) {
      if (current !== "ready") setStage("ready");
      showCount(page.lastClearCount);
    } else if (current !== "done") {
      // After a sync the next read finds nothing new; the stamp stays up.
      setStage("nothing");
      showPrompt("well.nothing", "well.nothingHint");
    }
  }

  async function resolveCachedOrQueryFile(file, revision, context, expectedSelection, previewUtilsReady) {
    const revKey = fileRevisionKey(revision);
    const cached = page.cachedEncounterQuery;
    if (revKey && cached && cached.revisionKey === revKey && cached.scope === syncScope) {
      const utils = await previewUtilsReady;
      throwIfPreviewSuperseded(context, expectedSelection);
      if (utils.currentWeeklyResetStartMs() === cached.weekStartMs) {
        return cached.result;
      }
    }
    const queryResult = await queryPreviewFile(file, context, expectedSelection);
    if (revKey && (queryResult.kind === "rows" || queryResult.kind === "none")) {
      page.cachedEncounterQuery = {
        revisionKey: revKey,
        weekStartMs: queryResult.currentWeekStartMs,
        scope: syncScope,
        result: queryResult,
      };
    }
    return queryResult;
  }

  async function runPreviewRefresh(request, context) {
    const {
      file,
      revision,
      handle,
      expectedSelection,
    } = request;
    throwIfPreviewSuperseded(context, expectedSelection);

    const previewUtilsReady = loadPreviewUtils();
    const rosterSnapshotReady = fetchRosterSnapshot(context);
    // A malformed/empty SQLite file can finish before either warmup is consumed.
    // Attach observers immediately so those intentionally abandoned promises can
    // never surface as unhandled rejections.
    void previewUtilsReady.catch(() => {});
    void rosterSnapshotReady.catch(() => {});
    const queryResult = await resolveCachedOrQueryFile(
      file,
      revision,
      context,
      expectedSelection,
      previewUtilsReady
    );
    throwIfPreviewSuperseded(context, expectedSelection);
    const previewState = queryResult.kind === "rows"
      ? await buildPreviewStateFromRows(queryResult.rows, context, expectedSelection, {
          previewUtilsReady,
          rosterSnapshotReady,
        })
      : null;
    throwIfPreviewSuperseded(context, expectedSelection);
    if (previewState?.blockedKind) {
      showBlocked(previewState.blockedKind);
      throw makeAbortError("link no longer valid");
    }

    // File objects are immutable snapshots. Re-open the handle after all async
    // SQLite/network work; if LOA Logs committed meanwhile, discard everything
    // above and queue only the newest on-disk state.
    if (handle && handle === page.selectedFileHandle) {
      const latest = await readFileHandleSnapshot(handle);
      throwIfPreviewSuperseded(context, expectedSelection);
      if (!sameFileRevision(revision, latest.revision)) {
        page.selectedLocalFile = latest.file;
        page.selectedFileRevision = latest.revision;
        void queuePreviewRefresh(latest, {
          reason: "post-query-change",
          expectedSelection,
          scheduleOnFailure: false,
        });
        throw makeAbortError("file changed while preview was building");
      }
    }

    throwIfPreviewSuperseded(context, expectedSelection);
    // A roster read that failed would turn every clear into "not in roster".
    // Keep the last committed preview and try again instead.
    if (previewState?.rosterError) {
      setStatus("warn", "sync.rosterRetrying");
      schedulePreviewRetry(expectedSelection);
      return { revision, actionable: page.lastDeltas?.length || 0 };
    }

    page.lastRenderedRevision = revision;
    page.selectedLocalFile = file;
    page.selectedFileRevision = revision;
    renderFileLine(file, Boolean(handle));
    commitPreview(previewState
      ? {
          kind: "rows",
          state: previewState,
          rows: queryResult.rows,
          diffSqlPresent: queryResult.diffSqlPresent,
          preloadedColumns: queryResult.preloadedColumns,
          currentWeekStartMs: queryResult.currentWeekStartMs,
          supportWeekKey: queryResult.supportWeekKey,
        }
      : queryResult);
    page.fileChangeMonitor?.setBaseline(revision);

    clearPreviewRetry();
    if (!handle) {
      setStatus("info", "file.liveStatic");
    } else if (revision.writeVersion === 2) {
      setStatus("warn", "file.liveWalWarning");
    } else if (!syncOwnsStage()) {
      clearStatus();
    }
    return { revision, actionable: page.lastDeltas.length };
  }

  async function ensureFreshPreviewBeforeSend(maxAttempts = 4) {
    if (!page.selectedFileHandle) return true;
    const expectedHandle = page.selectedFileHandle;
    const expectedSelection = page.selectionSerial;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      await previewRefreshRunner.whenIdle();
      if (expectedHandle !== page.selectedFileHandle || expectedSelection !== page.selectionSerial) {
        return false;
      }
      // Fast path: a fresh 100-byte header probe proves that the immutable file
      // snapshot rendered on screen is still the one on disk. The preview-job
      // endpoint re-projects against the current roster, so an unchanged file
      // does not need another SQLite scan or roster round trip on every click.
      const latest = await readFileHandleSnapshot(expectedHandle);
      page.selectedLocalFile = latest.file;
      page.selectedFileRevision = latest.revision;
      if (sameFileRevision(page.lastRenderedRevision, latest.revision)) {
        return true;
      }

      // Only a changed file pays the stability window. Reuse the probe above to
      // avoid another getFile(), then rebuild the newest settled revision.
      const stable = await readStableFileHandleSnapshot(expectedHandle, {
        settleMs: PRE_SEND_CHANGE_SETTLE_MS,
        maxAttempts: 4,
        initialSnapshot: latest,
      });
      if (!stable) return false;
      page.selectedLocalFile = stable.file;
      page.selectedFileRevision = stable.revision;
      const outcome = await queuePreviewRefresh(stable, {
        reason: "pre-send",
        expectedSelection,
      });
      if (outcome?.status === "completed"
          && sameFileRevision(page.lastRenderedRevision, stable.revision)) {
        // Close the post-query window with one immediate header read. A commit
        // after this read belongs to the next user action; a commit before it is
        // detected and sent through another latest-only iteration.
        const finalSnapshot = await readFileHandleSnapshot(expectedHandle);
        if (expectedHandle !== page.selectedFileHandle || expectedSelection !== page.selectionSerial) {
          return false;
        }
        page.selectedLocalFile = finalSnapshot.file;
        page.selectedFileRevision = finalSnapshot.revision;
        if (sameFileRevision(page.lastRenderedRevision, finalSnapshot.revision)) {
          return true;
        }
      }
    }
    return false;
  }

  function refreshSelectedFile() {
    if (page.selectedFileHandle) {
      void readFileHandleSnapshot(page.selectedFileHandle)
        .then((snapshot) => queuePreviewRefresh(snapshot, { reason: "stale-job" }))
        .catch((err) => console.warn("[local-sync] stale-job refresh failed:", err?.message || err));
    } else if (page.selectedLocalFile && page.selectedFileRevision) {
      void queuePreviewRefresh({ file: page.selectedLocalFile, revision: page.selectedFileRevision }, { reason: "stale-job" });
    }
  }

  return {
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
  };
}
