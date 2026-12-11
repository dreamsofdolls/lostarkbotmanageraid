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
  const now = Date.now();
  clears.forEach((clear, index) => insert.run(clear.boss, now - index * 1000, clear.char, clear.difficulty, clear.players || ""));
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
 * @returns {Promise<{ baseUrl: string, calls: { previewJobs: Array<object>, applies: Array<object> }, stop: Function }>}
 */
async function startHarness({ roster, rosterAfterApply = roster, applyOutcomes = [{ state: "applied", written: { raids: 1 }, rejected: 0 }] }) {
  const calls = { previewJobs: [], applies: [] };
  let currentRoster = roster;
  const { server, ready, stop } = startLocalSyncHttpServer({
    port: 0,
    webDir: path.join(ROOT, "web"),
    waSqliteDir: path.join(ROOT, "node_modules", "@journeyapps", "wa-sqlite"),
    apiHandlers: {
      "GET /api/local-sync/catalog": (req, res) => sendJson(res, { catalog: buildLocalSyncCatalog(), supportWhitelistEnabled: false }),
      "GET /api/me/roster": (req, res) => sendJson(res, { accounts: currentRoster }),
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

async function waitForStage(page, stage) {
  await page.waitForFunction((want) => document.getElementById("stage")?.dataset.stage === want, stage, { timeout: WAIT_MS });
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

test("a dropped file previews its clears, Sync sends them, and the done screen stays", async () => {
  const now = Date.now();
  const harness = await startHarness({
    roster: account({ name: "Aki" }),
    rosterAfterApply: account({
      name: "Aki",
      assignedRaids: { serca: { G1: { completedDate: now, difficulty: "hard" }, G2: { completedDate: now, difficulty: "hard" } } },
    }),
  });
  const { page, errors, close } = await openPage(validTokenUrl(harness.baseUrl));
  try {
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

    // The page re-reads file and roster after the apply; it must stay on done.
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => document.getElementById("stage").dataset.stage), "done");
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await harness.stop();
  }
});

test("after an applied Sync the page re-reads and offers a clear the roster still lacks", async () => {
  const harness = await startHarness({
    roster: account({ name: "Aki" }),
    // The server recorded Serca only, as when a clear lands while the Sync runs.
    rosterAfterApply: account({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: Date.now(), difficulty: "hard" } } } }),
  });
  const { page, errors, close } = await openPage(validTokenUrl(harness.baseUrl));
  try {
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
  } finally {
    await close();
    await harness.stop();
  }
});

test("a clear that replaces a stored difficulty shows the conflict warning", async () => {
  const harness = await startHarness({
    roster: account({ name: "Aki", assignedRaids: { kazeros: { G1: { completedDate: Date.now(), difficulty: "Hard" } } } }),
  });
  const { page, errors, close } = await openPage(validTokenUrl(harness.baseUrl));
  try {
    await waitForStage(page, "empty");
    await dropDatabase(page, fixtureDatabase([{ boss: KAZEROS_G1, difficulty: "Normal", char: "Aki" }]));
    await waitForStage(page, "ready");
    assert.equal(await page.isVisible("#warn"), true);
    assert.notEqual((await page.textContent("#warn")).trim(), "");
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await harness.stop();
  }
});

test("a retryable apply keeps the job and the second Sync reuses it", async () => {
  const harness = await startHarness({
    roster: account({ name: "Aki" }),
    rosterAfterApply: account({ name: "Aki", assignedRaids: { serca: { G1: { completedDate: Date.now(), difficulty: "hard" } } } }),
    applyOutcomes: [
      { retryable: true, written: { raids: 0 } },
      { state: "applied", written: { raids: 1 }, rejected: 0 },
    ],
  });
  const { page, errors, close } = await openPage(validTokenUrl(harness.baseUrl));
  try {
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
  } finally {
    await close();
    await harness.stop();
  }
});

test("the page without a token shows the blocked screen", async () => {
  const harness = await startHarness({ roster: account({ name: "Aki" }) });
  const { page, errors, close } = await openPage(`${harness.baseUrl}/sync/`);
  try {
    await waitForStage(page, "blocked");
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await harness.stop();
  }
});
