/**
 * scripts/run-tests.js
 * Sharded parallel test runner for LostArk_RaidManage.
 *
 * Pure unit test files share a small pool of `--test-isolation=none` Node
 * workers to avoid paying hundreds of cold CJS startups on Windows, while any
 * file that mutates process-wide state (env vars, require.cache, prototypes,
 * globals, Mongo connections, native canvas/resvg, HTTP servers, or fake
 * timers) stays in its own isolated `node --test <file>` process.
 *
 * Passing any CLI argument (file paths, flags) or `TEST_ISOLATION=process`
 * delegates straight to `node --test` unchanged.
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const TEST_DIR = path.join(ROOT_DIR, "test");

// Any test file matching one of these patterns runs in its own Node process.
const ISOLATE_PATTERNS = Object.freeze([
  /require\.cache/,
  /mock\.module\s*\(/,
  /\.prototype\b/,
  /process\.env\.[A-Z0-9_]+\s*=/,
  /mongodb-memory-server|helpers\/mongo|mongoose\.connect|mongoose\.connection|mock\.method\(\s*mongoose/,
  /globalThis\.[A-Za-z_$][\w$]*\s*=|global\.[A-Za-z_$][\w$]*\s*=/,
  /setGlobalDispatcher|jsdom|@napi-rs\/canvas|@resvg\/resvg-js|renderSvgInChild/,
  /http\.createServer|createLocalSyncHttpServer/,
  /process\.on\(|process\.exit/,
  /t\.mock\.timers/,
  /CLASS_EMOJI_MAP/,
]);

function parseWorkerCount() {
  const raw = Number(process.env.TEST_WORKERS);
  if (Number.isInteger(raw) && raw >= 1) return raw;
  return Math.max(2, os.availableParallelism());
}

function runPassthrough(args) {
  const child = spawn(process.execPath, ["--test", ...(args.length > 0 ? args : ["test"])], {
    cwd: ROOT_DIR,
    stdio: "inherit",
  });
  const forward = (sig) => {
    if (!child.killed) child.kill(sig);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("close", (code, signal) => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
    process.exit(signal ? 1 : (code ?? 1));
  });
}

function classifyTestFiles() {
  const entries = fs.readdirSync(TEST_DIR)
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => {
      const rel = path.join("test", name);
      const abs = path.join(TEST_DIR, name);
      const source = fs.readFileSync(abs, "utf8");
      return {
        rel,
        size: source.length,
        isolated: ISOLATE_PATTERNS.some((pattern) => pattern.test(source)),
      };
    });

  const isolated = entries
    .filter((entry) => entry.isolated)
    .sort((a, b) => b.size - a.size)
    .map((entry) => entry.rel);
  const shared = entries
    .filter((entry) => !entry.isolated)
    .sort((a, b) => b.size - a.size)
    .map((entry) => entry.rel);

  return { isolated, shared };
}

function parseSummaryCounts(output) {
  const read = (label) => {
    const match = new RegExp(`(?:ℹ|#) ${label} (\\d+)`).exec(output);
    return match ? Number(match[1]) : 0;
  };
  return {
    tests: read("tests"),
    pass: read("pass"),
    fail: read("fail"),
    cancelled: read("cancelled"),
    skipped: read("skipped"),
    todo: read("todo"),
  };
}

async function runShardedSuite() {
  const startedAt = Date.now();
  const workers = parseWorkerCount();
  const { isolated, shared } = classifyTestFiles();
  const shardCount = shared.length === 0
    ? 0
    : Math.min(workers, Math.max(1, Math.ceil(shared.length / 15)));
  const shards = Array.from({ length: shardCount }, () => []);
  shared.forEach((file, index) => {
    shards[index % shardCount].push(file);
  });

  // Schedule largest isolated files and shards first to minimize tail latency.
  const jobs = [
    ...shards.map((files, index) => ({
      label: `shard-${index + 1} (${files.length} files)`,
      args: ["--test", "--test-reporter=spec", "--test-isolation=none", ...files],
    })),
    ...isolated.map((file) => ({
      label: path.basename(file),
      args: ["--test", "--test-reporter=spec", file],
    })),
  ];

  const activeChildren = new Set();
  let aborted = false;
  const onSignal = (sig) => {
    aborted = true;
    for (const child of activeChildren) {
      if (!child.killed) child.kill(sig);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const failures = [];
  let cursor = 0;

  const runJob = (job) => new Promise((resolve) => {
    const child = spawn(process.execPath, job.args, {
      cwd: ROOT_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    let output = "";
    let settled = false;
    const finish = (code, extraError) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      const counts = parseSummaryCounts(output);
      for (const key of Object.keys(totals)) totals[key] += counts[key];
      if (extraError || code !== 0) {
        failures.push({
          label: job.label,
          code: code ?? 1,
          output: extraError ? `${output}\n${extraError.stack || extraError.message}` : output,
        });
      }
      resolve();
    };
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (err) => finish(1, err));
    child.on("close", (code, signal) => finish(signal ? 1 : (code ?? 1), null));
  });

  try {
    await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, async () => {
      while (!aborted && cursor < jobs.length) {
        const job = jobs[cursor++];
        await runJob(job);
      }
    }));
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  for (const failure of failures) {
    process.stderr.write(`\n--- FAILED: ${failure.label} (exit ${failure.code}) ---\n`);
    process.stderr.write(failure.output);
    if (!failure.output.endsWith("\n")) process.stderr.write("\n");
  }

  const durationMs = Date.now() - startedAt;
  console.log(`ℹ runner sharded (${shared.length} shared in ${shardCount} shards, ${isolated.length} isolated, ${workers} workers)`);
  console.log(`ℹ tests ${totals.tests}`);
  console.log(`ℹ pass ${totals.pass}`);
  console.log(`ℹ fail ${totals.fail}`);
  console.log(`ℹ cancelled ${totals.cancelled}`);
  console.log(`ℹ skipped ${totals.skipped}`);
  console.log(`ℹ todo ${totals.todo}`);
  console.log(`ℹ duration_ms ${durationMs}`);

  process.exit(aborted || failures.length > 0 || totals.fail > 0 ? 1 : 0);
}

const rawArgs = process.argv.slice(2);
if (rawArgs.length > 0 || process.env.TEST_ISOLATION === "process") {
  runPassthrough(rawArgs);
} else {
  runShardedSuite();
}
