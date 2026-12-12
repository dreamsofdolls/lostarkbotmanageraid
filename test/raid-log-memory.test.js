"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readCaptureMemory, shouldReleaseBrowser } = require("../bot/services/raid-log/memory");

test("capture diagnostics retain cgroup byte counts and OOM counters without guessing a cause", async () => {
  const values = { current: "123456\n", max: "max\n", peak: "999999\n", events: "low 0\nhigh 0\noom 2\noom_kill 1\n" };
  assert.deepEqual(await readCaptureMemory(async file => values[file.split(".").at(-1)]), {
    current: "123456", max: "max", peak: "999999", events: "low 0; high 0; oom 2; oom_kill 1",
  });
});

test("missing cgroup files remain unavailable, and a partial read preserves available evidence", async () => {
  const missing = async () => { throw new Error("ENOENT"); };
  assert.deepEqual(await readCaptureMemory(missing), {});
  assert.deepEqual(await readCaptureMemory(file => file.endsWith(".current") ? "123\n" : missing()), { current: "123" });
});

test("release policy keeps a renderer reserve without full decoded framing surfaces", () => {
  const limit = 512 * 1024 * 1024;
  const memory = free => ({ max: String(limit), current: String(limit - free) });
  assert.equal(shouldReleaseBrowser(memory(128 * 1024 * 1024)), false);
  assert.equal(shouldReleaseBrowser(memory(128 * 1024 * 1024 - 1)), true);
  assert.equal(shouldReleaseBrowser(memory(140 * 1024 * 1024)), false);
  assert.equal(shouldReleaseBrowser(memory(160 * 1024 * 1024)), false);
  assert.equal(shouldReleaseBrowser(memory(130 * 1024 * 1024)), false);
  assert.equal(shouldReleaseBrowser({ max: "512000000", current: "512000001" }), true);
});

test("unlimited, missing or invalid readings do not invent memory pressure", () => {
  for (const memory of [{}, { max: "max", current: "943718400" }, { max: "bad" }, { max: "0" },
    { max: "1073741824" }, { max: "1073741824", current: "unknown" }, { max: "512000000", current: -1 },
    { max: "512000000", current: null }, { max: "512000000", current: "" }]) {
    assert.equal(shouldReleaseBrowser(memory), false);
  }
});

test("cgroup v2 inactive_file page cache is parsed from memory.stat and subtracted from working set", async () => {
  const values = {
    current: "430788608\n",
    max: "512000000\n",
    stat: "anon 90000000\nfile 320000000\ninactive_file 300000000\nactive_file 20000000\n",
  };
  const reading = await readCaptureMemory(async (file) => {
    const key = file.split(".").at(-1);
    if (!Object.hasOwn(values, key)) throw new Error("ENOENT");
    return values[key];
  });
  assert.deepEqual(reading, {
    current: "430788608",
    max: "512000000",
    inactiveFile: "300000000",
  });
  // Working set = 430.8MB - 300MB = 130.8MB; headroom = 381.2MB >= 128MB reserve.
  assert.equal(shouldReleaseBrowser(reading), false);
  // Real live memory pressure (tiny reclaimable cache) still triggers release.
  assert.equal(shouldReleaseBrowser({
    max: "512000000",
    current: "430788608",
    inactiveFile: "20000000",
  }), true);
});
