/**
 * web/js/page/file-input.js
 * Local Reader file input: the picker, drag and drop onto the page, and the
 * restore of a remembered file. Attaches its listeners when built.
 */

import { saveHandle as savePersistedHandle, tryRestoreForUser } from "../sync/file/file-persistence.js";
import { createFileChangeMonitor, readFileRevision } from "../sync/file/file-change-monitor.js";

const DROP_STAGES = new Set(["empty", "restore", "problem", "ready", "nothing", "done", "error"]);
// Drop stages whose well shows the text prompt, which can swap to the drag hint.
const DROP_PROMPT_STAGES = new Set(["empty", "restore", "problem", "nothing"]);

/**
 * Build the file input over the page state and attach its listeners.
 * @param {object} page - shared page state from app.js
 * @param {object} dom - stage, well, syncBtn, changeFileBtn
 * @param {object} deps - setStage, renderPromptText, showPrompt, setStatus, clearStatus, renderFileLine, stopFileMonitoring, resetSyncSurface, queuePreviewRefresh, activateSyncPreview
 * @returns {{ attemptRestoreFromIdb }}
 */
export function createFileInput(page, dom, deps) {
  const { stage, well, syncBtn, changeFileBtn } = dom;
  const {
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
  } = deps;

  async function loadFile(file, { handle = null } = {}) {
    stopFileMonitoring();
    page.selectionSerial += 1;
    const expectedSelection = page.selectionSerial;
    resetSyncSurface({ keepFile: false });
    page.pendingRestoreHandle = null;
    clearStatus();
    const revision = await readFileRevision(file);
    // Auto-restore and a user-initiated picker can overlap during page startup.
    // Whichever selection started last owns the UI; an older getFile()/header
    // read must never come back later and replace it.
    if (expectedSelection !== page.selectionSerial) return;
    page.selectedLocalFile = file;
    page.selectedFileHandle = handle;
    page.selectedFileRevision = revision;
    renderFileLine(file, Boolean(handle));
    if (handle) {
      page.fileChangeMonitor = createFileChangeMonitor({
        handle,
        onChange: (snapshot) => {
          if (expectedSelection !== page.selectionSerial || handle !== page.selectedFileHandle) {
            return null;
          }
          page.selectedLocalFile = snapshot.file;
          page.selectedFileRevision = snapshot.revision;
          return queuePreviewRefresh(snapshot, {
            reason: "file-change",
            expectedSelection,
            scheduleOnFailure: false,
          });
        },
        onStatus: ({ type }) => {
          if (expectedSelection !== page.selectionSerial) return;
          if (type === "detected" || type === "stable") {
            syncBtn.disabled = true;
          } else if (type === "error") {
            setStatus("warn", "file.liveRetrying");
          }
        },
      });
      page.fileChangeMonitor.start({ baselineRevision: page.selectedFileRevision });
    } else {
      setStatus("info", "file.liveStatic");
    }
    await activateSyncPreview(file, { revision: page.selectedFileRevision }).catch(() => {
      // queuePreviewRefresh already rendered the failure. Keep the selected
      // handle alive so the monitor can retry after the file settles.
    });
    if (expectedSelection !== page.selectionSerial || handle !== page.selectedFileHandle) return;
    // Persist the handle for next visit. Plain File (drag-drop without
    // FSA handle promotion) can't persist - skip silently in that case.
    if (handle && window.__artistDiscordId) {
      savePersistedHandle({
        discordId: window.__artistDiscordId,
        handle,
        fileName: file.name,
      }).catch((err) => {
        console.warn("[local-sync] saveHandle failed:", err?.message || err);
      });
    }
  }

  async function openPicker() {
    if (typeof window.showOpenFilePicker !== "function") {
      setStatus("warn", "file.fsaUnavailable");
      return;
    }
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: "LOA Logs encounters DB", accept: { "application/octet-stream": [".db"] } }],
        excludeAcceptAllOption: false,
        multiple: false,
      });
      const file = await handle.getFile();
      await loadFile(file, { handle });
    } catch (err) {
      if (err?.name === "AbortError") return;
      console.error("[local-sync] file pick failed:", err);
      setStatus("error", "file.pickFailed", { error: err?.message || String(err) });
    }
  }

  async function restoreRememberedFile() {
    const handle = page.pendingRestoreHandle;
    try {
      const permission = await handle.requestPermission({ mode: "read" });
      if (permission !== "granted") {
        setStatus("warn", "file.restoreDenied");
        return;
      }
      await loadFile(await handle.getFile(), { handle });
    } catch (err) {
      console.warn("[local-sync] restore-permission failed:", err?.message || err);
      setStatus("error", "file.pickFailed", { error: err?.message || String(err) });
    }
  }

  well.addEventListener("click", () => {
    // The permission prompt only opens inside this click's user gesture.
    if (stage.dataset.stage === "restore" && page.pendingRestoreHandle) {
      void restoreRememberedFile();
      return;
    }
    void openPicker();
  });
  changeFileBtn.addEventListener("click", () => {
    void openPicker();
  });

  function canAcceptDrop() {
    return DROP_STAGES.has(stage.dataset.stage) && !page.sendInFlight;
  }

  function hasDraggedFiles(event) {
    return Array.from(event.dataTransfer?.types || []).includes("Files");
  }

  function setDragging(dragging) {
    const active = dragging && canAcceptDrop();
    if (active) stage.dataset.drag = "on";
    else delete stage.dataset.drag;
    if (!DROP_PROMPT_STAGES.has(stage.dataset.stage)) return;
    if (active) renderPromptText("well.dragging", null);
    else renderPromptText(page.currentPrompt.titleKey, page.currentPrompt.hintKey);
  }

  document.addEventListener("dragenter", (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    page.dragDepth += 1;
    if (page.dragDepth === 1) setDragging(true);
  });
  document.addEventListener("dragover", (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = canAcceptDrop() ? "copy" : "none";
  });
  document.addEventListener("dragleave", (e) => {
    if (!hasDraggedFiles(e)) return;
    page.dragDepth = Math.max(0, page.dragDepth - 1);
    if (page.dragDepth === 0) setDragging(false);
  });
  document.addEventListener("drop", async (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    page.dragDepth = 0;
    setDragging(false);
    if (!canAcceptDrop()) return;
    // Prefer DataTransferItem.getAsFileSystemHandle() so the resulting
    // FileSystemFileHandle is persistable in IDB. Falls back to plain
    // File for browsers without that API (handle stays null, file works
    // for THIS session but won't survive refresh).
    const item = e.dataTransfer?.items?.[0];
    let handle = null;
    let file = null;
    if (item && typeof item.getAsFileSystemHandle === "function") {
      try {
        const h = await item.getAsFileSystemHandle();
        if (h && h.kind === "file") {
          handle = h;
          file = await h.getFile();
        }
      } catch (err) {
        console.warn("[local-sync] getAsFileSystemHandle failed:", err?.message || err);
      }
    }
    if (!file) {
      file = e.dataTransfer?.files?.[0];
    }
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".db")) {
      setStatus("error", "file.invalidExt");
      return;
    }
    await loadFile(file, { handle });
  });

  // Restore-on-load: bring back the previously picked file when the same user
  // opens a fresh link. The browser's persistent FSA permission ("Allow on
  // every visit") makes this seamless when granted; otherwise the well asks
  // for a click so requestPermission() runs inside a user gesture.
  async function attemptRestoreFromIdb() {
    const expectedRestoreSelection = page.selectionSerial;
    let restore;
    try {
      restore = await tryRestoreForUser(window.__artistDiscordId);
    } catch (err) {
      console.warn("[local-sync] restore lookup failed:", err?.message || err);
      return;
    }
    // A manual pick that happened while IndexedDB was opening always outranks
    // the automatic restore started at page boot.
    if (expectedRestoreSelection !== page.selectionSerial || page.selectedLocalFile) return;
    if (!restore) return;
    if (restore.granted) {
      try {
        const file = await restore.handle.getFile();
        if (expectedRestoreSelection !== page.selectionSerial || page.selectedLocalFile) return;
        await loadFile(file, { handle: restore.handle });
      } catch (err) {
        console.warn("[local-sync] auto-restore getFile failed:", err?.message || err);
      }
      return;
    }
    page.pendingRestoreHandle = restore.handle;
    setStage("restore");
    showPrompt("well.restore", "well.restoreHint");
  }

  return { attemptRestoreFromIdb };
}
