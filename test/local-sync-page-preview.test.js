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
