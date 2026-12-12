/**
 * test/local-sync-page-preview.test.js
 * Node tests for web/js/page/preview.js paths the browser harness cannot
 * reach, such as a FileSystemFileHandle whose file changes before Sync.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

function makeSqliteFile(changeCounter) {
  const header = new Uint8Array(100);
  header.set(Buffer.from("SQLite format 3\0", "binary"), 0);
  header[18] = 1;
  const view = new DataView(header.buffer);
  view.setUint32(24, changeCounter, false);
  view.setUint32(92, changeCounter, false);
  return {
    name: "encounters.db",
    size: 4096,
    lastModified: 1000,
    slice(start, end) {
      const bytes = header.slice(start, Math.min(end, header.length));
      return {
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      };
    },
  };
}

const noop = () => {};

test("Sync on a handle that keeps changing waits for it to settle, then declines", async () => {
  const { createPagePreview } = await import("../web/js/page/preview.js");
  let handleReads = 0;
  const handle = {
    async getFile() {
      handleReads += 1;
      return makeSqliteFile(handleReads);
    },
  };
  const page = {
    selectedFileHandle: handle,
    selectionSerial: 0,
    lastRenderedRevision: null,
    selectedLocalFile: null,
    selectedFileRevision: null,
    previewRetryTimer: null,
    previewRetryAttempts: 0,
  };
  const preview = createPagePreview(page, { stage: { dataset: {} } }, {
    updateSyncButton: noop,
    setStage: noop,
    syncOwnsStage: () => true,
    setBusy: noop,
    showPrompt: noop,
    showCount: noop,
    setStatus: noop,
    clearStatus: noop,
    renderFileLine: noop,
    renderConflictWarning: noop,
    showProblem: noop,
    showBlocked: noop,
    syncScope: null,
  });

  const ready = await preview.ensureFreshPreviewBeforeSend(1);

  assert.equal(ready, false, "an unsettled file is not sent");
  assert.equal(handleReads, 5, "one probe plus four stability reads");
  assert.equal(page.selectedFileRevision.changeCounter, 1);
});

test("createPageView enables the drop well only on interactive stages and updates sync button labels", async () => {
  const { createPageView } = await import("../web/js/page/view.js");
  const prevWindow = globalThis.window;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.window = { matchMedia: () => ({ matches: true }) };
  globalThis.cancelAnimationFrame = noop;
  try {
    const page = {
      pendingJobId: null,
      sendInFlight: false,
      lastRenderedRevision: null,
      lastDeltas: [{ id: 1 }],
      countFrame: null,
      shownCount: 0,
    };
    const dom = {
      stage: { dataset: { stage: "empty" } },
      well: { disabled: false },
      promptFace: { classList: { remove: noop, add: noop }, offsetWidth: 0 },
      promptTitle: { textContent: "" },
      promptHint: { textContent: "" },
      countEl: { textContent: "" },
      syncBtn: { textContent: "", disabled: false },
      statusEl: { textContent: "", dataset: {} },
      fileLine: { hidden: true },
      fileMeta: { textContent: "" },
      warnEl: { hidden: true, textContent: "" },
    };
    const view = createPageView(page, dom, { isPreviewIdle: () => true });

    for (const interactive of ["empty", "restore", "problem"]) {
      view.setStage(interactive);
      assert.equal(dom.well.disabled, false, `expected well enabled on ${interactive}`);
    }
    for (const nonInteractive of ["ready", "syncing", "done", "error"]) {
      view.setStage(nonInteractive);
      assert.equal(dom.well.disabled, true, `expected well disabled on ${nonInteractive}`);
    }

    view.setStage("syncing");
    const syncingLabel = dom.syncBtn.textContent;
    page.pendingJobId = "job-1";
    view.setStage("error");
    const retryLabel = dom.syncBtn.textContent;
    page.pendingJobId = null;
    view.setStage("ready");
    const readyLabel = dom.syncBtn.textContent;
    assert.notEqual(syncingLabel, readyLabel);
    assert.notEqual(retryLabel, readyLabel);
    assert.notEqual(syncingLabel, retryLabel);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("createPageSend blocks unsafe pre-send states and routes apply outcomes in priority order", async () => {
  const { createPageSend } = await import("../web/js/page/send.js");
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  globalThis.window = { __artistSyncToken: "tok" };

  async function runClick({ page, fresh = true, applyOutcome = null }) {
    let clickHandler = null;
    const stages = [];
    const statuses = [];
    let refreshed = 0;
    const dom = {
      syncBtn: { addEventListener: (_evt, fn) => { clickHandler = fn; } },
      doneTitle: { innerHTML: "" },
      doneRejected: { hidden: true, textContent: "" },
    };
    globalThis.fetch = async (url) => {
      if (url === "/api/local-sync/preview-job") {
        return { ok: true, status: 200, json: async () => ({ jobId: "job-99" }) };
      }
      return { ok: true, status: 200, json: async () => applyOutcome };
    };
    createPageSend(page, dom, {
      updateSyncButton: noop,
      setStage: (s) => stages.push(s),
      showPrompt: noop,
      showCount: noop,
      setStatus: (tone, key, params) => statuses.push({ tone, key, params }),
      clearStatus: noop,
      showBlocked: noop,
      syncScope: "solo",
      extractAndForwardSupportCandidates: async () => {},
      ensureFreshPreviewBeforeSend: async () => fresh,
      refreshSelectedFile: () => { refreshed += 1; },
    });
    await clickHandler();
    return { stages, statuses, refreshed, dom };
  }

  try {
    const basePage = () => ({
      sendInFlight: false,
      selectionSerial: 1,
      pendingJobId: null,
      lastRenderedRevision: { writeVersion: 1 },
      lastDeltas: [{ id: 1 }],
      lastPartyDeltas: [],
      lastClearCount: 1,
    });

    const busy = await runClick({ page: basePage(), fresh: false });
    assert.deepEqual(busy.statuses.at(-1), { tone: "warn", key: "sync.fileBusy", params: undefined });

    const walPage = { ...basePage(), lastRenderedRevision: { writeVersion: 2 } };
    const wal = await runClick({ page: walPage });
    assert.deepEqual(wal.statuses.at(-1), { tone: "warn", key: "sync.walUnsafe", params: undefined });

    const emptyPage = { ...basePage(), lastDeltas: [], lastClearCount: 0 };
    const empty = await runClick({ page: emptyPage });
    assert.equal(empty.stages.at(-1), "nothing");
    assert.equal(empty.statuses.length, 0);

    const partial = await runClick({
      page: basePage(),
      applyOutcome: { state: "failed", retryable: true, written: { raids: 1 } },
    });
    assert.equal(partial.stages.at(-1), "error");
    assert.equal(partial.statuses.at(-1).key, "sync.partial");

    const retryable = await runClick({
      page: basePage(),
      applyOutcome: { state: "failed", retryable: true, written: { raids: 0 } },
    });
    assert.equal(retryable.statuses.at(-1).key, "sync.retryable");

    const busyApply = await runClick({
      page: basePage(),
      applyOutcome: { state: "busy", retryable: false },
    });
    assert.equal(busyApply.statuses.at(-1).key, "sync.busy");

    const stalePage = basePage();
    const stale = await runClick({
      page: stalePage,
      applyOutcome: { state: "expired", retryable: false },
    });
    assert.equal(stale.statuses.at(-1).key, "sync.stale");
    assert.equal(stalePage.pendingJobId, null);
    assert.equal(stale.refreshed, 1);

    const appliedPage = basePage();
    const applied = await runClick({
      page: appliedPage,
      applyOutcome: { state: "applied", written: { raids: 2 }, rejected: 0 },
    });
    assert.equal(applied.stages.at(-1), "done");
    assert.equal(appliedPage.pendingJobId, null);
    assert.equal(applied.refreshed, 1);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
