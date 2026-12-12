"use strict";

const { createBibleHttpError } = require("../auto-manage/bible/rate-limit");
const { RaidLogError } = require("./errors");
const { BIBLE_ORIGIN, parsePublicLogUrl } = require("./source");
const { readCaptureMemory, shouldReleaseBrowser } = require("./memory");
const { tabsForPlayer } = require("./tabs");
const { createImageCache } = require("./image-cache");
const { createAssetCache } = require("./asset-cache");
const { frameCaptureImage } = require("./image-frame");
const { inspectPlayerPage, selectPlayer } = require("./detail");
const { selectCaptureTab, fitCaptureTables, waitForCharts, returnToOverview, bibleButton, waitForPartyTables } = require("./page-controls");
const { collectTeamMetrics } = require("./team-metrics");
const { captureAssetsReady } = require("./assets");
const { createRenderQueue } = require("./render-queue");
const { captureFocusedSupportParty } = require("./support-party-crop");

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CONTEXT_NAVIGATIONS = 4;
const TIMEOUT_DIAG_SNAPSHOT_MS = 2_000;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function extractTimeoutCallLog(error) {
  const raw = String(error?.cause?.message || error?.message || "");
  const lines = raw.split(/\r?\n/).slice(1)
    .map(line => line.replace(ANSI_ESCAPE_RE, "").trim())
    .filter(line => line && line !== "Call log:");
  return lines.length ? lines.join(" | ").slice(0, 320) : null;
}

/**
 * Runs in the page on a Playwright TimeoutError to summarize what Bible
 * actually rendered without exposing raw page HTML.
 * @returns {{ url: string, pageTitle: string, heading: string, readyState: string, tableCount: number, buttons: string[] }}
 */
function inspectTimeoutPage() {
  const trim = (value, max = 120) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
    .filter(el => el.getBoundingClientRect().height > 0)
    .map(el => trim(el.innerText || el.getAttribute("aria-label") || "", 40))
    .filter(Boolean)
    .slice(0, 8);
  return {
    url: trim(location.href, 160),
    pageTitle: trim(document.title, 120),
    heading: trim(document.querySelector("h1")?.innerText || document.querySelector("h2")?.innerText || "", 120),
    readyState: trim(document.readyState, 24),
    tableCount: document.querySelectorAll("table").length,
    buttons,
  };
}

/**
 * Rejects an image Discord would refuse as an attachment.
 * @param {Buffer} buffer PNG bytes of one capture image
 * @returns {void}
 */
function assertImageSize(buffer) {
  if (buffer.length > MAX_IMAGE_BYTES) throw new RaidLogError("too_large");
}

function isAllowedRequest(requestUrl, isNavigation, logUrl, resourceType) {
  try {
    const url = new URL(requestUrl);
    if (url.username || url.password) return false;
    // Bible serves battle-item icons from this CDN. Permit images only there.
    if (!isNavigation && resourceType === "image" && url.origin === "https://cdn.ags.lol") return true;
    if (url.origin !== BIBLE_ORIGIN) return false;
    // Keep page navigation on the selected log, not a sign-in page or arbitrary URL.
    return !isNavigation || url.href === logUrl || url.href === `${logUrl}/`;
  } catch {
    return false;
  }
}

/**
 * Runs in the page. Read the original UI without changing styles or data.
 * @param {{ expectedPlayers?: number, expectedParties?: number }} [options] baseline counts
 * @returns {object} capture bounds and players, or an incomplete-page error
 */
function inspectDamagePage({ expectedPlayers, expectedParties } = {}) {
  const tables = Array.from(document.querySelectorAll("table"))
    .filter(table => table.getBoundingClientRect().height > 0);
  const parties = tables.filter(table => /^Party\s+\d+/.test(table.innerText.trim()));
  const hero = document.querySelector("h1")?.closest(".max-w-7xl");
  if (!hero || !tables.length || (!parties.length && !expectedPlayers)) return { error: "incomplete" };
  const playerTables = parties.length ? parties : tables;
  let card = playerTables[0];
  while (card.parentElement && !card.innerText.includes("Total DMG:")) card = card.parentElement;
  if (!card.innerText.includes("Total DMG:") || card === document.body) return { error: "incomplete" };

  const headerRect = hero.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const lastParty = playerTables.at(-1).getBoundingClientRect();
  const cardTables = tables.filter(table => card.contains(table));
  const lastTable = cardTables.at(-1).getBoundingClientRect();
  const x = Math.floor(Math.min(headerRect.left, cardRect.left) + scrollX);
  const right = Math.ceil(Math.max(headerRect.right, cardRect.right) + scrollX);
  const clip = (top, bottom) => ({ x, y: Math.floor(top + scrollY), width: right - x,
    height: Math.ceil(bottom + scrollY) - Math.floor(top + scrollY) });
  const team = clip(cardRect.top, lastParty.bottom + 4);
  const full = clip(headerRect.top, Math.max(lastTable.bottom + 16, card.parentElement.getBoundingClientRect().bottom));
  const playerCount = playerTables.reduce((sum, table) => sum + table.querySelectorAll("tbody tr").length, 0);
  const fits = (element, region) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.scrollWidth <= element.clientWidth + 1
      && rect.left + scrollX >= region.x && rect.right + scrollX <= region.x + region.width
      && rect.top + scrollY >= region.y && rect.bottom + scrollY <= region.y + region.height;
  };
  const partyTablesFit = playerTables.every(table => fits(table, team)
    && Array.from(table.querySelectorAll("tbody tr")).every(row => fits(row, team)));
  const allTablesFit = cardTables.every(table => fits(table, full));
  const validBounds = team.x >= 0 && full.y >= 0 && full.height <= 5000
    && team.height > 0 && full.height > 0;
  if (playerCount < 1 || playerCount > 16 || (expectedPlayers && playerCount !== expectedPlayers)
    || !partyTablesFit || !allTablesFit || !validBounds) {
    return { error: "incomplete" };
  }

  // Only assets within the capture matter; unrelated lazy-loaded site images
  // must not make an otherwise complete Damage capture fail.
  const images = Array.from(document.images).filter(img => hero.contains(img) || card.contains(img));
  if (document.fonts.status !== "loaded" || images.some(img => !img.complete || !img.naturalWidth)) {
    return { error: "incomplete", pendingAssets: true };
  }
  return {
    title: document.title.replace(/\s*\|\s*lostark\.bible\s*$/i, ""),
    header: hero.innerText.split(/\s+Uploaded by\b/)[0].trim().replace(/\n{3,}/g, "\n\n"),
    summary: card.innerText.split(/Damage\s+Party Buffs|Party\s+1/)[0].trim(),
    playerCount, partyCount: parties.length || expectedParties, team, full,
    players: parties.flatMap((party, partyIndex) => [...party.querySelectorAll("tbody tr")].map((row, rowIndex) => ({
      id: `${partyIndex + 1}-${rowIndex}`, party: partyIndex + 1, row: rowIndex,
      label: (row.cells[1]?.querySelector(".truncate")?.innerText || row.cells[1]?.innerText || "").trim(),
      className: row.querySelector('img[src*="/classes/"]')?.alt || "",
    }))),
  };
}

/**
 * Takes the capture's screenshots: the support's own party crop when one is asked for
 * and found, otherwise one image per evidence region (two halves for a player detail).
 * Records the clip and memory reading in `diag` before each shot for the crash diagnostic.
 * @param {object} page Playwright page showing the selected view and tab
 * @param {{ log: object, view: string, tab: string, bracketed: boolean, player: object|null, supportName: string, focusedSupport: boolean }} request
 * @param {object} evidence page evidence: `clips` for a player detail, or the view's region
 * @param {object} diag per-call diagnostics the capture's catch reads
 * @param {{ signal: AbortSignal, readMemoryBeforeDeadline: () => Promise<object> }} run
 * @returns {Promise<{ images: object[], skipFrame: boolean }>} the images, and whether they skip framing (a support crop does)
 */
async function takeScreenshots(page, { log, view, tab, bracketed, player, supportName, focusedSupport }, evidence, diag, { signal, readMemoryBeforeDeadline }) {
  const filenameBase = `raid-log-${log.id}-${view}-${tab}-${bracketed ? "bracketed" : "normalized"}${player ? `-player-${player.id}` : ""}`;
  if (focusedSupport) {
    diag.memoryAtScreenshot = await readMemoryBeforeDeadline();
    signal.throwIfAborted();
    const focused = await captureFocusedSupportParty(page, supportName, { signal });
    signal.throwIfAborted();
    if (focused) {
      diag.clip = focused.clip;
      assertImageSize(focused.buffer);
      return { images: [{ buffer: focused.buffer, filename: `${filenameBase}-support.png`, clip: focused.clip }], skipFrame: true };
    }
  }
  const images = [];
  for (const [index, region] of (player ? evidence.clips : [evidence[view]]).entries()) {
    diag.clip = region;
    if (player) await page.requestGC();
    diag.memoryAtScreenshot = await readMemoryBeforeDeadline();
    signal.throwIfAborted();
    // inspectDamagePage and inspectPlayerPage compute document coordinates
    // (+ scrollX / + scrollY), so fullPage: true keeps team clips aligned.
    const screenshot = await page.screenshot({ clip: region, fullPage: true, type: "png", scale: "css", animations: "disabled" });
    signal.throwIfAborted();
    assertImageSize(screenshot);
    images.push({ buffer: screenshot, filename: `${filenameBase}${player ? `-${index === 0 ? "top" : "bottom"}` : ""}.png`, clip: region });
  }
  return { images, skipFrame: false };
}

/**
 * @param {object} [options] browser, queue and image-processing dependencies
 * @returns {Function} queued capture function with a close method for its idle browser and caches
 */
function createRaidLogCapture({
  bibleLimiter,
  launchBrowser = options => require("playwright").chromium.launch(options),
  timeoutMs = 60_000,
  idleMs = 0,
  maxPending = 4,
  log: logger = console,
  readMemory = readCaptureMemory,
  frameImage = frameCaptureImage,
} = {}) {
  const queue = createRenderQueue({ maxPending });
  let warm;
  let activeResource = null;
  let activeController = null;
  let activeRun = Promise.resolve();
  let closeGeneration = 0;
  let idleTimer;
  let disposing = Promise.resolve();
  const cache = createImageCache();
  const assets = createAssetCache();
  const pendingCaptures = new Map();

  function closeResource(resource) {
    if (!resource) return disposing;
    resource.closing ||= resource.browser.close().catch(error => {
      logger.warn(`[raid-log] browser cleanup: ${error.message}`);
    });
    disposing = resource.closing;
    return disposing;
  }

  /**
   * Frames each screenshot in place with the injected frameImage, checking the
   * cancel signal around each encode and the size of each result.
   * @param {{ buffer: Buffer, clip: object }[]} images screenshots, replaced in place by their framed PNGs
   * @param {AbortSignal} signal capture cancel signal
   * @returns {Promise<void>}
   */
  async function frameImages(images, signal) {
    for (const image of images) {
      signal.throwIfAborted();
      const buffer = await frameImage(image.buffer, image.clip, { signal });
      signal.throwIfAborted();
      assertImageSize(buffer);
      image.buffer = buffer;
    }
  }

  async function readTimeoutPageSnapshot(resource, expired) {
    const page = resource?.page;
    let pageUrl = null;
    try {
      if (typeof page?.url === "function") pageUrl = String(page.url() || "").slice(0, 160) || null;
    } catch {
      pageUrl = null;
    }
    const skipReason = [
      { match: expired, reason: "expired" },
      { match: !page || typeof page.evaluate !== "function", reason: "no_page" },
      { match: Boolean(resource?.crashed), reason: "crashed" },
      { match: Boolean(resource?.closing), reason: "closing" },
    ].find(entry => entry.match)?.reason;
    if (skipReason) return { snapshot: null, snapshotError: skipReason, pageUrl };
    let timer;
    try {
      const evalPromise = Promise.resolve()
        .then(() => page.evaluate(inspectTimeoutPage))
        .then(value => (
          value && typeof value === "object" && !Array.isArray(value)
            ? { snapshot: value, snapshotError: null, pageUrl }
            : { snapshot: null, snapshotError: "invalid_snapshot", pageUrl }
        ))
        .catch(err => ({
          snapshot: null,
          snapshotError: String(err?.message || err || "evaluate_failed").split(/\r?\n/)[0].slice(0, 160),
          pageUrl,
        }));
      return await Promise.race([
        evalPromise,
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ snapshot: null, snapshotError: "timeout", pageUrl }), TIMEOUT_DIAG_SNAPSHOT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Maps a capture failure to the error capturePage throws. Every result carries
   * the stage the capture stopped in; a browser crash or timeout is logged with its diagnostics.
   * @param {Error} error the failure caught in capturePage
   * @param {{ generation: number, expired: boolean, resource: object|null, request: object, diag: object, readMemoryBeforeDeadline: () => Promise<object> }} context
   * @returns {Promise<Error>} the error to throw
   */
  async function classifyCaptureError(error, { generation, expired, resource, request, diag, readMemoryBeforeDeadline }) {
    const typed = code => Object.assign(new RaidLogError(code, error), { stage: diag.stage });
    // Order is behaviour: a capture closed by shutdown may also time out or crash,
    // and it still reports unavailable.
    if (generation !== closeGeneration) return typed("unavailable");
    if (expired || error.name === "TimeoutError") {
      const { log, view, tab } = request;
      const [{ snapshot, snapshotError, pageUrl }, memory] = await Promise.all([
        readTimeoutPageSnapshot(resource, expired),
        readMemoryBeforeDeadline().catch(() => ({})),
      ]);
      const callLog = extractTimeoutCallLog(error);
      logger.warn(`[raid-log] timeout_diag ${JSON.stringify({
        id: log.id,
        view,
        tab,
        stage: diag.stage,
        substage: diag.substage || null,
        expired,
        gotoStatus: diag.gotoStatus ?? null,
        gotoMs: diag.gotoMs ?? null,
        networkIdleMs: diag.networkIdleMs ?? null,
        ...(pageUrl ? { pageUrl } : {}),
        ...(snapshot || {}),
        ...(snapshotError ? { snapshotError } : {}),
        ...(memory && Object.keys(memory).length ? { memory } : {}),
        cause: error.cause?.message?.split("\n")[0] || error.message?.split("\n")[0] || "",
        ...(callLog ? { callLog } : {}),
      })}`);
      return typed("timeout");
    }
    if ((resource?.crashed && !resource.closing) || /(?:Target|Page) crashed/i.test(`${error.message} ${error.cause?.message || ""}`)) {
      const { log, view, tab, bracketed, player, supportName } = request;
      logger.warn(`[raid-log] browser_crashed ${JSON.stringify({
        id: log.id, view, tab, bracketed, player: player?.label || supportName || "team", stage: diag.stage, clip: diag.clip, deviceScaleFactor: 1,
        browserMode: "headless-shell", memoryBefore: diag.memoryBefore, memoryAtScreenshot: diag.memoryAtScreenshot,
        memoryAfter: await readMemoryBeforeDeadline().catch(() => ({})), cause: error.cause?.message || error.message,
      })}`);
      return typed("browser_crashed");
    }
    error.stage ??= diag.stage;
    return error;
  }

  /**
   * Keeps the browser of a successful capture warm for the next one, or closes it.
   * It stays warm only while warm reuse is on, the capture neither expired nor
   * outlived a close(), and the browser has not crashed or started closing.
   * @param {object|null} resource the capture's browser resource
   * @param {{ succeeded: boolean, expired: boolean, generation: number }} outcome
   * @returns {Promise<void>|undefined} the close to await when the browser is not kept
   */
  function handOffBrowser(resource, { succeeded, expired, generation }) {
    // succeeded implies the capture opened a resource, so it is never null past that check.
    const keepWarm = succeeded && idleMs > 0 && !expired && generation === closeGeneration
      && !resource.crashed && !resource.closing;
    if (!keepWarm) return closeResource(resource);
    warm = resource;
    idleTimer = setTimeout(() => {
      warm = null;
      void closeResource(resource);
    }, idleMs);
    idleTimer.unref?.();
  }

  /**
   * Makes the capture's page ready: launches Chromium when the capture has none,
   * recycles a context that served MAX_CONTEXT_NAVIGATIONS navigations when this
   * capture navigates, and opens and sizes a fresh page when needed. A launched
   * browser is stored on `run` before any later check can throw, so the deadline
   * timer, the catch and the finally can always close it.
   * @param {{ resource: object|null, expired: boolean }} run per-call browser and expiry
   * @param {{ log: object, deadline: number, generation: number, needsNavigation: boolean, signal: AbortSignal }} context
   * @returns {Promise<void>}
   */
  async function preparePage(run, { log, deadline, generation, needsNavigation, signal }) {
    signal.throwIfAborted();
    if (!run.resource) {
      const launchBudgetMs = deadline - Date.now();
      if (launchBudgetMs <= 0) throw new RaidLogError("timeout");
      try {
        // Playwright's headless shell avoids the full Chrome process set.
        const browser = await launchBrowser({
          headless: true,
          timeout: Math.max(1, Math.min(launchBudgetMs, 15_000)),
        });
        run.resource = { browser, url: log.url, crashed: false, navigations: 0 };
        activeResource = run.resource;
      } catch (error) {
        throw new RaidLogError("browser_unavailable", error);
      }
      if (run.expired) throw new RaidLogError("timeout");
      if (generation !== closeGeneration) throw new RaidLogError("unavailable");
      const opened = run.resource;
      opened.browser.on("disconnected", () => { opened.crashed = true; });
    }
    // Playwright retains request/response bodies in the browser context.
    // Periodic recycling bounds that history while keeping Chromium warm.
    if (needsNavigation && run.resource.navigations >= MAX_CONTEXT_NAVIGATIONS) {
      await run.resource.context.close();
      run.resource.page = null;
      run.resource.navigations = 0;
    }
    if (!run.resource.page) {
      const opened = run.resource;
      const context = opened.context = await opened.browser.newContext({
        // Keep the desktop layout at one pixel per CSS pixel.
        viewport: { width: 1600, height: 1200 }, deviceScaleFactor: 1,
        locale: "en-GB", timezoneId: "Asia/Ho_Chi_Minh",
        serviceWorkers: "block", acceptDownloads: false,
      });
      await context.route("**/*", route => {
        const request = route.request();
        if (!isAllowedRequest(request.url(), request.isNavigationRequest(), opened.url, request.resourceType())) return route.abort();
        const asset = assets.get(request);
        return asset ? assets.fulfill(route, asset) : route.continue();
      });
      opened.page = await context.newPage();
      opened.page.on("crash", () => { opened.crashed = true; });
      opened.page.on("response", response => { assets.remember(response); });
    }
    signal.throwIfAborted();
    const page = run.resource.page;
    page.setDefaultTimeout(12_000);
    await page.setViewportSize({ width: 1600, height: 1200 });
    await page.evaluate(() => {
      for (const container of document.querySelectorAll(".max-w-7xl")) container.style.maxWidth = "";
    });
  }

  /**
   * Loads the public log in the capture's page: prepares the page, resets the
   * per-log state on `run`, and opens the URL, inside a Bible slot when a limiter
   * is set. A 429 becomes the shared Bible backoff error; any other failed load
   * is unavailable.
   * @param {{ resource: object|null, expired: boolean }} run per-call browser and expiry
   * @param {{ id: string, url: string }} log parsed public log
   * @param {object} diag per-call diagnostics the capture's catch reads
   * @param {{ deadline: number, generation: number, signal: AbortSignal }} context
   * @returns {Promise<void>}
   */
  async function openLog(run, log, diag, { deadline, generation, signal }) {
    const navigate = async () => {
      await preparePage(run, { log, deadline, generation, needsNavigation: true, signal });
      run.resource.url = log.url;
      run.resource.baseline = null;
      run.resource.player = null;
      run.resource.navigations++;
      diag.stage = "navigation";
      diag.substage = "goto";
      const gotoStarted = Date.now();
      const response = await run.resource.page.goto(log.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      diag.gotoMs = Date.now() - gotoStarted;
      diag.gotoStatus = response?.status?.() ?? null;
      if (!response?.ok()) {
        if (response?.status() === 429) {
          throw createBibleHttpError("LostArk Bible HTTP 429", {
            status: 429, headers: { get: name => response.headers()[name] },
          });
        }
        throw new RaidLogError("unavailable", new Error(`LostArk Bible HTTP ${response?.status() ?? "no response"}`));
      }
    };
    // Only page loading uses a Bible slot; local tabs and PNG encoding do not.
    await (bibleLimiter ? bibleLimiter.run(navigate, { signal }) : navigate());
  }

  async function capturePage(log, { view, tab, bracketed, player, supportName = "", refresh }, deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new RaidLogError("timeout");
    const generation = closeGeneration;
    clearTimeout(idleTimer);
    // The browser and the expiry live here so the deadline timer, the catch and the
    // finally see a browser the moment a launch assigns it.
    const run = { resource: warm, expired: false };
    warm = null;
    if (run.resource) activeResource = run.resource;
    let succeeded = false;
    // Written as the capture runs; the catch reads it for the error stage and the crash diagnostic.
    const diag = { stage: "launch" };
    const controller = new AbortController();
    activeController = controller;
    let rejectDeadline;
    let settleDeadline;
    const deadlineReached = new Promise((resolve, reject) => {
      settleDeadline = resolve;
      rejectDeadline = reject;
    });
    // Prevent an unhandled rejection if the deadline fires outside readMemoryBeforeDeadline.
    deadlineReached.catch(() => {});
    const timer = setTimeout(() => {
      run.expired = true;
      const error = new RaidLogError("timeout");
      controller.abort(error);
      rejectDeadline(error);
      void closeResource(run.resource);
    }, Math.max(1, deadline - Date.now()));
    timer.unref?.();
    const readMemoryBeforeDeadline = () => Promise.race([readMemory(), deadlineReached]);
    try {
      diag.memoryBefore = await readMemoryBeforeDeadline();
      await disposing;
      if (generation !== closeGeneration) throw new RaidLogError("unavailable");
      if (run.expired || Date.now() >= deadline) throw new RaidLogError("timeout");
      if (run.resource && (run.resource.crashed || shouldReleaseBrowser(diag.memoryBefore))) {
        const stale = run.resource;
        run.resource = null;
        if (activeResource === stale) activeResource = null;
        await closeResource(stale);
      }
      const focusedSupportCapture = Boolean(supportName && tab === "party_buffs" && !player);
      const needsTeamMetrics = !focusedSupportCapture;
      const needsNavigation = refresh
        || !run.resource
        || run.resource.url !== log.url
        || !run.resource.baseline
        || (needsTeamMetrics && !run.resource.hasTeamMetrics);
      if (needsNavigation) await openLog(run, log, diag, { deadline, generation, signal: controller.signal });
      else await preparePage(run, { log, deadline, generation, needsNavigation: false, signal: controller.signal });
      const page = run.resource.page;
      async function readEvidence(inspect, options) {
        let evidence = await page.evaluate(inspect, options);
        // Hydration can replace icons between asset readiness and DOM readback.
        // Resample only that transient state; invalid geometry still fails.
        while (evidence.pendingAssets) {
          controller.signal.throwIfAborted();
          await page.waitForFunction(captureAssetsReady, inspect === inspectPlayerPage);
          evidence = await page.evaluate(inspect, options);
        }
        return evidence;
      }
      if (needsNavigation) {
        // SSR controls can exist before hydration binds their events. Let
        // the initial modules and percentile requests settle before clicking.
        diag.substage = "networkidle";
        const idleStarted = Date.now();
        await page.waitForLoadState("networkidle", { timeout: 12_000 });
        diag.networkIdleMs = Date.now() - idleStarted;
        diag.substage = "damage-click";
        await bibleButton(page, "Damage").click();
        diag.substage = "party-tables";
        await waitForPartyTables(page);
        diag.substage = "assets";
        await page.waitForFunction(captureAssetsReady, false);
        diag.substage = "baseline";
        run.resource.baseline = await readEvidence(inspectDamagePage);
        if (run.resource.baseline.error) throw new RaidLogError(run.resource.baseline.error);
        if (needsTeamMetrics) {
          diag.stage = "team-metrics";
          diag.substage = null;
          run.resource.baseline.players = await collectTeamMetrics(page, run.resource.baseline.players, {
            logId: log.id, summary: run.resource.baseline.summary, log: logger, bracketed,
          });
          run.resource.hasTeamMetrics = true;
          diag.stage = "navigation";
        } else {
          run.resource.hasTeamMetrics = false;
        }
        diag.substage = null;
      }
      // Detail builds thousands of chart/skill nodes. Reclaim the previous
      // view's temporary allocations before starting another render.
      if (player || run.resource.player) {
        diag.stage = "detail-memory";
        await page.requestGC();
        controller.signal.throwIfAborted();
      }
      if ((run.resource.player?.id || null) !== (player?.id || null)) {
        diag.stage = "player";
        if (run.resource.player) await returnToOverview(page);
        if (player) {
          const current = run.resource.baseline.players.find(entry => entry.id === player.id && entry.label === player.label);
          if (!current || !await selectPlayer(page, current)) throw new RaidLogError("invalid_selection");
          player = current;
          // The detail exists now; reclaim construction garbage before tab
          // selection can trigger another render of it.
          await page.requestGC();
          controller.signal.throwIfAborted();
        }
        run.resource.player = player;
      }
      diag.stage = tab;
      try {
        await selectCaptureTab(page, { tab, bracketed, player });
        await fitCaptureTables(page);
      } catch (error) {
        throw new RaidLogError("unavailable", error);
      }
      diag.stage = "assets";
      await page.waitForFunction(captureAssetsReady, Boolean(player));
      await waitForCharts(page);
      await page.mouse.move(0, 0);
      const evidence = player
        ? await readEvidence(inspectPlayerPage, { player, playerCount: run.resource.baseline.playerCount, partyCount: run.resource.baseline.partyCount })
        : await readEvidence(inspectDamagePage, { expectedPlayers: run.resource.baseline.playerCount, expectedParties: run.resource.baseline.partyCount });
      if (evidence.error) throw new RaidLogError(evidence.error);
      diag.stage = "screenshot";
      const { images, skipFrame } = await takeScreenshots(page,
        { log, view, tab, bracketed, player, supportName, focusedSupport: focusedSupportCapture }, evidence, diag,
        { signal: controller.signal, readMemoryBeforeDeadline });
      // Capture both detail halves before disposing of the page. Reclaim
      // Chromium under pressure before streaming the PNG frames.
      const beforeFraming = await readMemoryBeforeDeadline();
      if (idleMs <= 0 || shouldReleaseBrowser(beforeFraming)) {
        if (idleMs > 0) logger.info?.(`[raid-log] releasing browser before PNG framing id=${log.id} max=${beforeFraming.max} current=${beforeFraming.current}`);
        await closeResource(run.resource);
      }
      if (!skipFrame) {
        diag.stage = "image-frame";
        await frameImages(images, controller.signal);
      }
      if (!run.resource.closing && shouldReleaseBrowser(await readMemoryBeforeDeadline())) await closeResource(run.resource);
      if (generation !== closeGeneration) throw new RaidLogError("unavailable");
      controller.signal.throwIfAborted();
      if (Date.now() >= deadline) throw new RaidLogError("timeout");
      succeeded = true;
      return { ...log, view, tab, bracketed, ...evidence, players: run.resource.baseline.players, images };
    } catch (error) {
      throw await classifyCaptureError(error, {
        generation, expired: run.expired, resource: run.resource, request: { log, view, tab, bracketed, player, supportName }, diag, readMemoryBeforeDeadline,
      });
    } finally {
      clearTimeout(timer);
      settleDeadline();
      if (activeController === controller) activeController = null;
      if (activeResource === run.resource) activeResource = null;
      await handOffBrowser(run.resource, { succeeded, expired: run.expired, generation });
    }
  }

  async function captureRaidLog(input, { view = "full", tab = "damage", bracketed = true, player = null, supportName = "", useCache = false, refresh = false, timeoutMs: requestTimeoutMs } = {}) {
    const log = parsePublicLogUrl(input);
    if (!["team", "full"].includes(view)) throw new RaidLogError("invalid_view");
    if (!Object.hasOwn(tabsForPlayer(player), tab) || typeof bracketed !== "boolean" || typeof supportName !== "string"
      || (player && (view !== "full" || !/^\d+-\d+$/.test(player.id) || typeof player.label !== "string"))) throw new RaidLogError("invalid_selection");
    const focusedSupport = supportName.trim();
    let scopeKey = "team";
    if (player) scopeKey = JSON.stringify([player.id, player.label]);
    else if (focusedSupport) scopeKey = `support:${focusedSupport.normalize("NFC").toLowerCase()}`;
    const key = `${log.id}:${view}:${tab}:${bracketed}:${scopeKey}`;
    const prefix = `${log.id}:`;
    const fromCache = () => {
      if (!useCache || refresh) return;
      // A refresh queued behind another log has not invalidated its images yet.
      for (const [pendingKey, pending] of pendingCaptures) {
        if (pending.refresh && pendingKey.startsWith(prefix)) return;
      }
      return cache.get(key);
    };
    const cached = fromCache();
    if (cached) return { ...cached, cached: true };
    const shared = (useCache || refresh) && pendingCaptures.get(key);
    if (shared && (!refresh || shared.refresh)) return { ...await shared.promise, cached: true };
    const started = Date.now();
    const effectiveTimeoutMs = Number.isFinite(requestTimeoutMs)
      ? Math.max(1, Math.min(timeoutMs, Math.floor(requestTimeoutMs)))
      : timeoutMs;
    const deadline = started + effectiveTimeoutMs;
    const pending = { refresh };
    const capture = queue.run(async () => {
      const runGeneration = closeGeneration;
      const queueMs = Date.now() - started;
      // Another queued request may already have rendered this exact view.
      const ready = fromCache();
      if (ready) return { ...ready, cached: true, queueMs };
      if (refresh) cache.invalidateLog(log.id);
      const attempt = () => {
        const run = capturePage(log, {
          view, tab, bracketed, player, supportName: focusedSupport, refresh,
        }, deadline);
        // Observe rejection on the shutdown barrier; callers await `run` directly.
        activeRun = run.catch(() => {});
        return run;
      };
      let result;
      try {
        result = await attempt();
      } catch (error) {
        if (error.code !== "browser_crashed") throw error;
        // One retry within the original budget; the failed browser is closed.
        logger.warn(`[raid-log] retrying capture once after browser crash id=${log.id} view=${view}`);
        result = await attempt();
      }
      if (useCache && runGeneration === closeGeneration) cache.set(key, result);
      return { ...result, queueMs };
    }, deadline, () => {
      // Only an accepted refresh separates new requests from older captures.
      if (refresh) {
        for (const pendingKey of pendingCaptures.keys()) if (pendingKey.startsWith(prefix)) pendingCaptures.delete(pendingKey);
      }
      if (useCache || refresh) pendingCaptures.set(key, pending);
    });
    pending.promise = capture;
    if (!useCache && !refresh) return capture;
    try { return await capture; }
    finally { if (pendingCaptures.get(key) === pending) pendingCaptures.delete(key); }
  }
  captureRaidLog.close = async () => {
    closeGeneration++;
    clearTimeout(idleTimer);
    cache.clear();
    assets.clear();
    const controller = activeController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new RaidLogError("unavailable"));
    }
    const idleResource = warm;
    warm = null;
    const inFlightResource = activeResource;
    const closings = [activeRun];
    if (idleResource) closings.push(closeResource(idleResource));
    if (inFlightResource && inFlightResource !== idleResource) {
      closings.push(closeResource(inFlightResource));
    }
    await Promise.all(closings);
    await disposing;
  };
  return captureRaidLog;
}

module.exports = { createRaidLogCapture, isAllowedRequest, inspectDamagePage, inspectTimeoutPage, MAX_IMAGE_BYTES };
