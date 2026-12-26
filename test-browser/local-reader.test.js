/**
 * test-browser/local-reader.test.js
 * Drives the Local Reader page (web/js/app.js) in headless Chromium against the
 * real local-sync HTTP server with stub API handlers and a fixture LOA Logs
 * database. Node cannot load app.js (absolute /sync/js imports, DOM at load),
 * so this is the only test that runs its controller. Run: npm run test:browser.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const { chromium } = require("playwright");
const { startLocalSyncHttpServer } = require("../bot/services/local-sync/http/server");
const { buildLocalSyncCatalog } = require("../bot/services/local-sync/core/catalog");

const ROOT = path.join(__dirname, "..");
const SERCA_G1 = "Witch of Agony, Serca";
const SERCA_G2 = "Corvus Tul Rak";
const KAZEROS_G1 = "Abyss Lord Kazeros";
const WAIT_MS = 20_000;

let browser;

test.before(async () => {
  browser = await chromium.launch({ headless: true });
});

test.after(async () => {
  await browser?.close();
});

/**
 * Build a page token the way the page reads it: base64url(JSON payload).signature.
 * The page only decodes the payload; the stub handlers never verify the signature.
 * @param {object} payload - token payload fields
 * @returns {string}
 */
function makeToken(payload) {
  return `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test-signature`;
}

/**
 * Write a fixture LOA Logs database with an encounter_preview table.
 * @param {Array<{ boss: string, difficulty: string, char: string, players?: string }>} clears
 * @returns {string} base64 of the database file
 */
function fixtureDatabase(clears) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-reader-"));
  const file = path.join(dir, "encounters.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE encounter_preview (
    id INTEGER PRIMARY KEY, current_boss TEXT, fight_start INTEGER, local_player TEXT,
    difficulty TEXT, cleared INTEGER, players TEXT)`);
  const insert = db.prepare(`INSERT INTO encounter_preview
    (current_boss, fight_start, local_player, difficulty, cleared, players) VALUES (?, ?, ?, ?, 1, ?)`);
  // Counting up from now keeps every clear inside the current reset week.
  const now = Date.now();
  clears.forEach((clear, index) => insert.run(clear.boss, now + index, clear.char, clear.difficulty, clear.players || ""));
  db.close();
  const bytes = fs.readFileSync(file).toString("base64");
  fs.rmSync(dir, { recursive: true, force: true });
  return bytes;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, body, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Start the real local-sync server with stub API handlers.
 * @param {object} scenario
 * @param {Array<object>} scenario.roster - roster accounts before the sync
 * @param {Array<object>} [scenario.rosterAfterApply] - roster once an apply succeeds
 * @param {Array<object>} [scenario.applyOutcomes] - apply responses, in order; the last repeats
 * @returns {Promise<{ baseUrl: string, calls: { rosterFetches: number, previewJobs: Array<object>, applies: Array<object> }, stop: Function }>}
 */
async function startHarness({
  roster,
  rosterAfterApply = roster,
  applyOutcomes = [{ state: "applied", written: { raids: 1 }, rejected: 0 }],
  supportWhitelistEnabled = false,
}) {
  const calls = { rosterFetches: 0, previewJobs: [], applies: [], supportPayloads: [] };
  let currentRoster = roster;
  const { server, ready, stop } = startLocalSyncHttpServer({
    port: 0,
    webDir: path.join(ROOT, "web"),
    waSqliteDir: path.join(ROOT, "node_modules", "@journeyapps", "wa-sqlite"),
    apiHandlers: {
      "GET /api/local-sync/catalog": (req, res) => sendJson(res, { catalog: buildLocalSyncCatalog(), supportWhitelistEnabled }),
      "GET /api/me/roster": (req, res) => {
        calls.rosterFetches += 1;
        sendJson(res, { accounts: currentRoster });
      },
      "POST /api/local-sync/preview-job": async (req, res) => {
        calls.previewJobs.push(await readJson(req));
        sendJson(res, { jobId: `job-${calls.previewJobs.length}` });
      },
      "POST /api/local-sync/apply": async (req, res) => {
        const body = await readJson(req);
        const outcome = applyOutcomes[Math.min(calls.applies.length, applyOutcomes.length - 1)];
        calls.applies.push(body);
        // The page re-reads the roster after an applied sync; the stub must
        // reflect the write or the done screen flips back to the preview.
        if (outcome.state === "applied") currentRoster = rosterAfterApply;
        sendJson(res, outcome);
      },
      "POST /api/local-sync/support-whitelist": async (req, res) => {
        calls.supportPayloads.push(await readJson(req));
        sendJson(res, { ok: true, capReached: false });
      },
    },
  });
  await ready;
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, calls, stop };
}

/**
 * Open the page in a fresh context and collect page and console errors.
 * @param {string} url
 * @returns {Promise<{ page: object, errors: string[], close: Function }>}
 */
async function openPage(url) {
  const context = await browser.newContext({ reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(`console: ${msg.text()}`); });
  const origin = new URL(url).origin;
  await page.route("**/*", (route) => (
    route.request().url().startsWith(origin)
      ? route.continue()
      : route.fulfill({ status: 200, contentType: "text/css", body: "" })
  ));
  await page.goto(url);
  return { page, errors, close: () => context.close() };
}

/**
 * Start a scenario and open the page, registering teardown on the test so the
 * page closes and the server stops even when opening the page fails.
 * @param {object} t - node:test context
 * @param {object} scenario - startHarness scenario
 * @param {{ token?: boolean }} [options] - open without a token when false
 * @returns {Promise<{ harness: object, page: object, errors: string[] }>}
 */
async function openScenario(t, scenario, { token = true } = {}) {
  const harness = await startHarness(scenario);
  let close = async () => {};
  t.after(async () => {
    await close();
    await harness.stop();
  });
  const opened = await openPage(token ? validTokenUrl(harness.baseUrl) : `${harness.baseUrl}/sync/`);
  close = opened.close;
  return { harness, page: opened.page, errors: opened.errors };
}

async function waitForStage(page, stage) {
  await page.waitForFunction((want) => document.getElementById("stage")?.dataset.stage === want, stage, { timeout: WAIT_MS });
}

async function waitUntil(check, label) {
  const deadline = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function dropDatabase(page, base64) {
  const dataTransfer = await page.evaluateHandle((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "encounters.db", { type: "application/octet-stream" }));
    return transfer;
  }, base64);
  await page.dispatchEvent("#well", "drop", { dataTransfer });
}

function account(...characters) {
  return [{
    accountName: "Roster",
    characters: characters.map((character) => ({ class: "Bard", itemLevel: 1740, assignedRaids: {}, ...character })),
  }];
}

function validTokenUrl(baseUrl, extra = {}) {
  const token = makeToken({ discordId: "123", username: "Tester", lang: "en", exp: Math.floor(Date.now() / 1000) + 600, ...extra });
  return `${baseUrl}/sync/#token=${token}`;
}

test("a dropped file previews its clears, Sync sends them, and the done screen stays", async (t) => {
  const now = Date.now();
  const { harness, page, errors } = await openScenario(t, {
    roster: account({ name: "Aki" }),
    rosterAfterApply: account({
      name: "Aki",
      assignedRaids: { serca: { G1: { completedDate: now, difficulty: "hard" }, G2: { completedDate: now, difficulty: "hard" } } },
    }),
  });
  await waitForStage(page, "empty");
  await dropDatabase(page, fixtureDatabase([
    { boss: SERCA_G1, difficulty: "Hard", char: "Aki", players: "1:Aki,2:Mira" },
    { boss: SERCA_G2, difficulty: "Hard", char: "Aki" },
  ]));
  await waitForStage(page, "ready");
  assert.equal((await page.textContent("#count")).trim(), "1");

  await page.click("#sync-btn");
  await waitForStage(page, "done");
  assert.equal(harness.calls.previewJobs.length, 1);
  const job = harness.calls.previewJobs[0];
  assert.deepEqual(job.deltas.map((delta) => [delta.boss, delta.difficulty, delta.charName]).sort(), [
    [SERCA_G2, "Hard", "Aki"],
    [SERCA_G1, "Hard", "Aki"],
  ].sort());
  assert.deepEqual(job.partyDeltas.map((delta) => [delta.boss, delta.charName, delta.sourceCharName]), [[SERCA_G1, "Mira", "Aki"]]);
  assert.deepEqual(harness.calls.applies, [{ jobId: "job-1" }]);
  assert.match(await page.textContent("#done-title"), /1/);

  // The page re-reads file and roster after the apply; once that refresh has
  // fetched the roster again and gone idle, it must still be on done.
  await waitUntil(() => harness.calls.rosterFetches >= 2, "the post-apply roster read");
  await page.waitForFunction(() => document.getElementById("stage").dataset.busy === "false", null, { timeout: WAIT_MS });
  assert.equal(await page.evaluate(() => document.getElementById("stage").dataset.stage), "done");
  assert.deepEqual(errors, []);
});

test("after an applied Sync the page re-reads and offers a clear the roster still lacks", async (t) => {
  const { page, errors } = await openScenario(t, {
    roster: account({ name: "Aki" }),
    // The server recorded Serca only, as when a clear lands while the Sync runs.
    rosterAfterApply: account({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: Date.now(), difficulty: "hard" } } } }),
  });
  await waitForStage(page, "empty");
  await dropDatabase(page, fixtureDatabase([
    { boss: SERCA_G1, difficulty: "Hard", char: "Aki" },
    { boss: KAZEROS_G1, difficulty: "Hard", char: "Aki" },
  ]));
  await waitForStage(page, "ready");
  assert.equal((await page.textContent("#count")).trim(), "2");

  // Done is brief here: the re-read flips it back to ready within a frame or
  // two, so record every stage instead of polling for the transient one.
  await page.evaluate(() => {
    const stageEl = document.getElementById("stage");
    window.__stages = [];
    new MutationObserver(() => window.__stages.push(stageEl.dataset.stage))
      .observe(stageEl, { attributes: true, attributeFilter: ["data-stage"] });
  });
  await page.click("#sync-btn");
  await page.waitForFunction(() => {
    const stages = window.__stages;
    const done = stages.indexOf("done");
    return done >= 0 && stages.slice(done + 1).includes("ready");
  }, null, { timeout: WAIT_MS });
  assert.equal((await page.textContent("#count")).trim(), "1");
  assert.deepEqual(errors, []);
});

test("a clear that replaces a stored difficulty shows the conflict warning", async (t) => {
  const { page, errors } = await openScenario(t, {
    roster: account({ name: "Aki", assignedRaids: { kazeros: { G1: { completedDate: Date.now(), difficulty: "Hard" } } } }),
  });
  await waitForStage(page, "empty");
  await dropDatabase(page, fixtureDatabase([{ boss: KAZEROS_G1, difficulty: "Normal", char: "Aki" }]));
  await waitForStage(page, "ready");
  assert.equal(await page.isVisible("#warn"), true);
  assert.notEqual((await page.textContent("#warn")).trim(), "");
  assert.deepEqual(errors, []);
});

test("a retryable apply keeps the job and the second Sync reuses it", async (t) => {
  const { harness, page, errors } = await openScenario(t, {
    roster: account({ name: "Aki" }),
    rosterAfterApply: account({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: Date.now(), difficulty: "hard" } } } }),
    applyOutcomes: [
      { retryable: true, written: { raids: 0 } },
      { state: "applied", written: { raids: 1 }, rejected: 0 },
    ],
  });
  await waitForStage(page, "empty");
  await dropDatabase(page, fixtureDatabase([{ boss: SERCA_G1, difficulty: "Hard", char: "Aki" }]));
  await waitForStage(page, "ready");

  await page.click("#sync-btn");
  await waitForStage(page, "error");
  await page.click("#sync-btn");
  await waitForStage(page, "done");

  assert.equal(harness.calls.previewJobs.length, 1);
  assert.deepEqual(harness.calls.applies, [{ jobId: "job-1" }, { jobId: "job-1" }]);
  assert.deepEqual(errors, []);
});

test("the page without a token shows the blocked screen", async (t) => {
  const { page, errors } = await openScenario(t, { roster: account({ name: "Aki" }) }, { token: false });
  await waitForStage(page, "blocked");
  assert.deepEqual(errors, []);
});

test("FileBackedVFS keeps non-read methods synchronous and coalesces sequential 4 KB reads via block cache", async (t) => {
  const { page, errors } = await openScenario(t, { roster: account({ name: "Aki" }) });
  await waitForStage(page, "empty");

  const stats = await page.evaluate(async () => {
    const { FileBackedVFS } = await import("/sync/js/sync/file/file-vfs.js");
    const VFS = await import("/sync/vendor/wa-sqlite/src/VFS.js");

    const size = 128 * 1024;
    const raw = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) raw[i] = (i * 31 + 7) & 0xff;
    let sliceCalls = 0;
    const mockFile = {
      size,
      slice(start, end) {
        sliceCalls += 1;
        const view = raw.slice(start, end);
        return { async arrayBuffer() { return view.buffer; } };
      },
    };

    const vfs = new FileBackedVFS("test-vfs", null, { blockSize: 64 * 1024, maxCachedBlocks: 2 });
    vfs.setFile("encounters.db", mockFile);
    const outFlags = new DataView(new ArrayBuffer(4));
    const openRc = vfs.jOpen("encounters.db", 1, VFS.SQLITE_OPEN_READONLY, outFlags);

    // 16 sequential 4 KB page reads within block 0 must hit slice() once.
    let mismatch = 0;
    for (let pageIdx = 0; pageIdx < 16; pageIdx += 1) {
      const buf = new Uint8Array(4096);
      const rc = await vfs.jRead(1, buf, pageIdx * 4096);
      if (rc !== VFS.SQLITE_OK) mismatch += 1;
      for (let j = 0; j < 4096; j += 1) {
        if (buf[j] !== raw[pageIdx * 4096 + j]) {
          mismatch += 1;
          break;
        }
      }
    }
    const slicesAfterBlock0 = sliceCalls;

    // Cross-block read straddling 64 KB boundary triggers block 1 (2nd slice).
    const cross = new Uint8Array(8192);
    const crossRc = await vfs.jRead(1, cross, 64 * 1024 - 2048);
    let crossMatch = crossRc === VFS.SQLITE_OK;
    for (let j = 0; j < cross.length && crossMatch; j += 1) {
      if (cross[j] !== raw[64 * 1024 - 2048 + j]) crossMatch = false;
    }

    // Short read past EOF zero-pads tail and returns SQLITE_IOERR_SHORT_READ.
    const eofBuf = new Uint8Array(4096).fill(0xaa);
    const eofRc = await vfs.jRead(1, eofBuf, size - 100);
    const eofOk = eofRc === VFS.SQLITE_IOERR_SHORT_READ
      && eofBuf[0] === raw[size - 100]
      && eofBuf[99] === raw[size - 1]
      && eofBuf[100] === 0
      && eofBuf[4095] === 0;

    vfs.jClose(1);
    return {
      openRc,
      xReadAsync: vfs.hasAsyncMethod("xRead"),
      xOpenAsync: vfs.hasAsyncMethod("xOpen"),
      xLockAsync: vfs.hasAsyncMethod("xLock"),
      xFileSizeAsync: vfs.hasAsyncMethod("xFileSize"),
      xFileControlAsync: vfs.hasAsyncMethod("xFileControl"),
      slicesAfterBlock0,
      slicesTotal: sliceCalls,
      mismatch,
      crossMatch,
      eofOk,
      openEntriesAfterClose: vfs.mapIdToFile.size,
    };
  });

  assert.equal(stats.openRc, 0);
  assert.equal(stats.xReadAsync, true);
  assert.equal(stats.xOpenAsync, false);
  assert.equal(stats.xLockAsync, false);
  assert.equal(stats.xFileSizeAsync, false);
  assert.equal(stats.xFileControlAsync, false);
  assert.equal(stats.slicesAfterBlock0, 1);
  assert.equal(stats.slicesTotal, 2);
  assert.equal(stats.mismatch, 0);
  assert.equal(stats.crossMatch, true);
  assert.equal(stats.eofOk, true);
  assert.equal(stats.openEntriesAfterClose, 0);
  assert.deepEqual(errors, []);
});

test("support-buff extraction is deferred until after Sync succeeds and forwards candidates in background", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-reader-sup-"));
  const file = path.join(dir, "encounters.db");
  const db = new DatabaseSync(file);
  const now = Date.now();
  db.exec(`
    CREATE TABLE encounter_preview (
      id INTEGER PRIMARY KEY, current_boss TEXT, fight_start INTEGER, local_player TEXT,
      difficulty TEXT, cleared INTEGER, players TEXT
    );
    CREATE TABLE encounter (id INTEGER PRIMARY KEY, misc TEXT);
    CREATE TABLE entity (
      encounter_id INTEGER, name TEXT, class TEXT, spec TEXT, entity_type TEXT,
      is_dead INTEGER, dps INTEGER, damage_stats BLOB, skills BLOB
    );
  `);
  db.prepare(`INSERT INTO encounter_preview VALUES (1, ?, ?, 'Aki', 'Hard', 1, '1:Aki,2:GoodPaladin,3:D2,4:D3')`)
    .run(KAZEROS_G1, now);
  db.prepare(`INSERT INTO encounter VALUES (1, ?)`)
    .run(JSON.stringify({ partyInfo: { 0: ["GoodPaladin", "Aki", "D2", "D3"] } }));
  const gz = (obj) => zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  const insertEntity = db.prepare(`INSERT INTO entity VALUES (1, ?, ?, ?, 'PLAYER', 0, ?, ?, ?)`);
  insertEntity.run("GoodPaladin", "Paladin", "Blessed Aura", 5_000_000, gz({ damageDealt: 100 }), gz({}));
  insertEntity.run(
    "Aki", "Slayer", "Punisher", 100_000_000,
    gz({ damageDealt: 1080, hyperAwakeningDamage: 50, debuffedBySupport: 990, buffedBySupport: 980, buffedByIdentity: 720 }),
    gz({ 170000706: { id: 170000706, name: "Broadwave", totalDamage: 30, special: true, isHyperAwakening: false } }),
  );
  insertEntity.run(
    "D2", "Breaker", "Asura", 110_000_000,
    gz({ damageDealt: 1050, hyperAwakeningDamage: 50, debuffedBySupport: 980, buffedBySupport: 970, buffedByIdentity: 740 }),
    gz({}),
  );
  insertEntity.run(
    "D3", "Souleater", "Night's Edge", 105_000_000,
    gz({ damageDealt: 1000, hyperAwakeningDamage: 0, debuffedBySupport: 970, buffedBySupport: 960, buffedByIdentity: 710 }),
    gz({}),
  );
  db.close();
  const base64 = fs.readFileSync(file).toString("base64");
  fs.rmSync(dir, { recursive: true, force: true });

  const { harness, page, errors } = await openScenario(t, {
    roster: account({ name: "Aki" }),
    rosterAfterApply: account({
      name: "Aki",
      assignedRaids: { kazeros: { G1: { completedDate: now, difficulty: "hard" } } },
    }),
    supportWhitelistEnabled: true,
  });
  await waitForStage(page, "empty");
  await dropDatabase(page, base64);
  await waitForStage(page, "ready");
  assert.equal(harness.calls.supportPayloads.length, 0, "preview must not post support candidates before Sync");

  await page.click("#sync-btn");
  await waitForStage(page, "done");
  await waitUntil(() => harness.calls.supportPayloads.length === 1, "deferred support candidate upload");
  assert.equal(harness.calls.supportPayloads[0].candidates.length, 1);
  const forwarded = harness.calls.supportPayloads[0].candidates[0];
  assert.equal(forwarded.support.name, "GoodPaladin");
  // Aki: 1080 - 50 (HA) - 30 (special:true Broadwave) = 1000
  assert.deepEqual(forwarded.dpsRows[0], {
    totalDmg: 1000,
    brandDmg: 990,
    buffAtkDmg: 980,
    identityDmg: 720,
  });
  assert.deepEqual(errors, []);
});
