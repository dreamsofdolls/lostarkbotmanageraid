"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { JSDOM } = require("jsdom");
const { EmbedBuilder, AttachmentBuilder, MessageFlags } = require("discord.js");
const { createRaidLogCapture, isAllowedRequest, inspectDamagePage, inspectTimeoutPage, MAX_IMAGE_BYTES } = require("../bot/services/raid-log/capture");
const { readPartyMetrics } = require("../bot/services/raid-log/metrics");
const { parsePublicLogUrl } = require("../bot/services/raid-log/source");
const { RaidLogError } = require("../bot/services/raid-log/errors");
const { createRaidLogCommand } = require("../bot/handlers/raid/log");
const { createRaidLogCommandDefinition } = require("../bot/handlers/commands/public-log");
const { BibleRequestLimiter } = require("../bot/services/auto-manage/bible/rate-limit");
const { silentLog } = require("./helpers/silent-log");
const { captureAssetsReady } = require("../bot/services/raid-log/assets");
const { inspectPlayerPage } = require("../bot/services/raid-log/detail");
const { noticeText } = require("./helpers/raid-log-fixture");
const URL = "https://lostark.bible/logs/S9NbBTM";

test("public URLs are canonicalized and unsafe/non-log destinations are rejected", () => {
  assert.deepEqual(parsePublicLogUrl(` ${URL}/ `), { id: "S9NbBTM", url: URL });
  for (const input of [null, "", "http://lostark.bible/logs/a", "https://evil.test/logs/a",
    "https://lostark.bible.evil.test/logs/a", "https://lostark.bible@evil.test/logs/a",
    "https://user:pass@lostark.bible/logs/a", "https://lostark.bible:8443/logs/a",
    "https://lostark.bible/character/NA/a", `${URL}?url=http://127.0.0.1`, `${URL}#damage`,
    "https://lostark.bible/logs/../admin", "https://lostark.bible/logs/%2e%2e",
    "https://lostark.bible/logs/" + "a".repeat(65)]) {
    assert.throws(() => parsePublicLogUrl(input), { code: "invalid_url" });
  }
});

test("browser requests cannot leave Bible or navigate away from the public log", () => {
  assert.equal(isAllowedRequest(URL, true, URL), true);
  assert.equal(isAllowedRequest(`${URL}/`, true, URL), true);
  assert.equal(isAllowedRequest("https://lostark.bible/assets/class.png", false, URL), true);
  assert.equal(isAllowedRequest("https://cdn.ags.lol/icon/item.png", false, URL, "image"), true);
  assert.equal(isAllowedRequest("https://cdn.ags.lol/script.js", false, URL, "script"), false);
  assert.equal(isAllowedRequest("https://cdn.ags.lol/icon/item.png", true, URL, "image"), false);
  for (const address of ["http://127.0.0.1/", "http://169.254.169.254/", "file:///etc/passwd",
    "https://other.test/a", "https://u:p@lostark.bible/assets/a", "invalid"]) {
    assert.equal(isAllowedRequest(address, false, URL), false);
  }
  assert.equal(isAllowedRequest("https://lostark.bible/login", true, URL), false);
});

test("command opens a guild-only experiment without slash options", () => {
  const data = createRaidLogCommandDefinition().toJSON();
  assert.equal(data.name, "raid-log");
  assert.equal(data.dm_permission, false);
  assert.match(data.description, /TEST/);
  assert.deepEqual(data.options, []);
});

function fakeBrowser({ status = 200, screenshotError, holdNavigation = false, onScreenshot, onNavigate, onClick, overviewCount = 0, hasNormalized = true,
  closeError, players = [], metrics = [] } = {}) {
  let rejectNavigation;
  let normalized = false;
  const state = { closed: 0, launches: 0, navigations: 0, contexts: 0, contextsClosed: 0, routes: [], garbageCollections: 0, loadWaits: 0 };
  const page = Object.assign(new EventEmitter(), {
    setDefaultTimeout() {},
    setViewportSize: async () => {},
    requestGC: async () => { state.garbageCollections++; },
    keyboard: { press: async () => {} },
    goto: async () => {
      state.navigations++;
      onNavigate?.();
      return holdNavigation ? new Promise((resolve, reject) => { rejectNavigation = reject; })
        : ({ ok: () => status === 200, status: () => status, headers: () => ({ "retry-after": "60" }) });
    },
    getByRole: (role, options) => ({
      click: async () => {
        await onClick?.(options.name, page);
        if (!["Settings", "Given"].includes(options.name)) state.tab = options.name;
      },
      isChecked: async () => { assert.ok(hasNormalized); return normalized; },
      count: async () => (role === "switch" ? Number(hasNormalized) : options.name === "Return to Overview" ? overviewCount : 0),
      filter: () => ({ locator: () => ({ isChecked: async () => true, click: async () => {} }) }),
    }),
    locator: () => ({ filter: () => ({ waitFor: async () => {}, click: async () => { normalized = !normalized; } }) }),
    waitForFunction: async () => {},
    waitForLoadState: async stateName => { assert.equal(stateName, "networkidle"); state.loadWaits++; },
    evaluate: async fn => fn === inspectDamagePage ? {
      title: "Kazeros G2", header: "Hard\nKazeros\n09:15", playerCount: 8, partyCount: 2,
      team: { x: 0, y: 0, width: 1280, height: 400 }, full: { x: 0, y: 0, width: 1280, height: 800 },
      players,
    } : fn === readPartyMetrics ? metrics : 96,
    mouse: { move: async () => {} },
    screenshot: async options => {
      state.clip = options.clip;
      state.fullPage = options.fullPage;
      state.scale = options.scale;
      state.normalized = normalized;
      await onScreenshot?.(page);
      if (screenshotError) throw screenshotError;
      return Buffer.from("png");
    },
  });
  const browser = Object.assign(new EventEmitter(), {
    newContext: async options => {
      state.contexts++;
      state.context = options;
      return { route: async (pattern, fn) => state.routes.push(fn), newPage: async () => page,
        close: async () => { state.contextsClosed++; } };
    },
    close: async () => {
      state.closed++;
      rejectNavigation?.(new Error("Browser closed"));
      browser.emit("disconnected");
      if (closeError) throw closeError;
    },
  });
  return { state, page, log: silentLog, readMemory: async () => ({ max: "max" }),
    launchBrowser: async options => { state.launches++; state.launchOptions = options; return browser; } };
}

test("warm capture switches tabs/modes without navigation, caches variants and resets on another log", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 60_000 });
  try {
    const initial = await capture(URL, { useCache: true });
    assert.equal(initial.images[0].filename, "raid-log-S9NbBTM-full-damage-bracketed.png");
    assert.equal(fake.state.clip.height, 800);
    assert.equal(fake.state.normalized, false);
    assert.equal(fake.state.closed, 0);
    await capture(URL, { tab: "self_buffs", bracketed: false, useCache: true });
    assert.equal(fake.state.tab, "Self Buffs");
    assert.equal(fake.state.normalized, true);
    assert.equal(fake.state.launches, 1);
    assert.equal(fake.state.navigations, 1);
    const cached = await capture(URL, { useCache: true });
    assert.equal(cached.cached, true);
    await capture("https://lostark.bible/logs/other", { tab: "tanked", bracketed: true });
    assert.equal(fake.state.navigations, 2);
    assert.equal(fake.state.tab, "Tanked");
    assert.equal(fake.state.normalized, false);
    await assert.rejects(capture(URL, { tab: "Settings" }), { code: "invalid_selection" });
    await assert.rejects(capture(URL, { bracketed: "true" }), { code: "invalid_selection" });
  } finally { await capture.close(); }
  assert.equal(fake.state.closed, 1);
});

test("warm browser closes when idle and a renderer that crashes while idle is replaced", async t => {
  const failed = fakeBrowser();
  const healthy = fakeBrowser();
  let launches = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const capture = createRaidLogCapture({ idleMs: 45_000, log: silentLog, launchBrowser: () => {
    return ++launches === 1 ? failed.launchBrowser() : healthy.launchBrowser();
  } });
  try {
    await capture(URL);
    failed.page.emit("crash");
    await capture(URL, { tab: "shields" });
    assert.equal(launches, 2);
    assert.equal(failed.state.closed, 1);
    t.mock.timers.tick(45_000);
    assert.equal(healthy.state.closed, 1);
  } finally { await capture.close(); }
});

test("a new log's baseline carries team figures into every capture, cached ones included", async () => {
  const players = [{ id: "1-0", party: 1, row: 0, label: "1760 Qiylyn", className: "Aeromancer" }];
  const metrics = [{ id: "1-0", label: "1760 Qiylyn", className: "Aeromancer", badges: [99],
    dps: 1.06e9, ndps: 385.7e6, contribution: 63.6, damageShare: 24.6, stagger: 3500, counters: 3 }];
  const fake = fakeBrowser({ players, metrics });
  const capture = createRaidLogCapture({ ...fake, idleMs: 60_000 });
  try {
    const first = await capture(URL, { useCache: true });
    assert.equal(first.players[0].damageShare, 24.6);
    assert.deepEqual(first.players[0].badges, { bracketed: [99], normalized: [99] });
    const cached = await capture(URL, { useCache: true });
    assert.equal(cached.cached, true);
    assert.equal(cached.players[0].counters, 3);
  } finally { await capture.close(); }
});

test("refresh forces navigation and invalidates other cached variants for that log", async () => {
  const fake = fakeBrowser(); const capture = createRaidLogCapture({ ...fake, idleMs: 60_000 });
  try {
    await capture(URL, { useCache: true });
    await capture(URL, { tab: "tanked", useCache: true });
    assert.equal((await capture(URL, { useCache: true })).cached, true);
    assert.equal((await capture(URL, { useCache: true, refresh: true })).cached, undefined);
    assert.equal(fake.state.navigations, 2);
    assert.equal((await capture(URL, { tab: "tanked", useCache: true })).cached, undefined);
    assert.equal(fake.state.navigations, 2);
  } finally { await capture.close(); }
});

test("capture returns selected region and closes the browser after success or screenshot failure", async () => {
  for (const view of ["team", "full"]) {
    const fake = fakeBrowser();
    const result = await createRaidLogCapture(fake)(URL, { view });
    assert.equal(result.images[0].filename, `raid-log-S9NbBTM-${view}-damage-bracketed.png`);
    assert.equal(result.buffer, undefined);
    assert.equal(result.filename, undefined);
    assert.equal(fake.state.clip.height, view === "team" ? 400 : 800);
    assert.equal(fake.state.closed, 1);
    assert.equal(fake.state.context.serviceWorkers, "block");
    assert.equal(fake.state.context.deviceScaleFactor, 1);
    assert.equal(fake.state.scale, "css");
    assert.equal(fake.state.launchOptions.headless, true);
    assert.equal(fake.state.launchOptions.channel, undefined, "use headless shell, not the full Chromium channel");
    assert.equal(fake.state.garbageCollections, 0, "team-only captures avoid explicit GC overhead");
  }
  const fake = fakeBrowser({ screenshotError: new Error("Screenshot failed") });
  await assert.rejects(createRaidLogCapture(fake)(URL), /Screenshot failed/);
  assert.equal(fake.state.closed, 1);
});

test("tall screenshots are framed before publishing and cached without another screenshot", async () => {
  const { createCanvas } = require("@napi-rs/canvas");
  const png = await createCanvas(1280, 1214).encode("png");
  const fake = fakeBrowser();
  const evaluate = fake.page.evaluate;
  fake.page.evaluate = async fn => {
    const result = await evaluate(fn);
    if (fn === inspectDamagePage) result.full.height = 1214;
    return result;
  };
  const screenshot = fake.page.screenshot;
  let screenshots = 0;
  fake.page.screenshot = async options => { screenshots++; await screenshot(options); return png; };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  try {
    const first = await capture(URL, { useCache: true });
    const cached = await capture(URL, { useCache: true });
    const image = first.images[0];
    assert.equal(image.buffer.readUInt32BE(16), 1619);
    assert.equal(image.buffer.readUInt32BE(20), 1214);
    assert.equal(image.clip.width, 1280, "source geometry remains separate from the padded PNG");
    assert.equal(cached.images[0].buffer, image.buffer);
    assert.equal(cached.cached, true);
    assert.equal(screenshots, 1);
  } finally { await capture.close(); }
});

test("low memory closes the browser before framing, preserves cached images and opens fresh on a cache miss", async () => {
  const instances = [];
  let frameCalls = 0;
  const capture = createRaidLogCapture({ idleMs: 45_000, log: silentLog,
    readMemory: async () => ({ max: "512000000", current: "410000000" }),
    launchBrowser: () => { const fake = fakeBrowser(); instances.push(fake); return fake.launchBrowser(); },
    frameImage: async buffer => {
      frameCalls++;
      assert.equal(instances.at(-1).state.closed, 1, "Chromium has exited before PNG framing");
      return buffer;
    },
  });
  try {
    const first = await capture(URL, { useCache: true });
    assert.equal(first.images.length, 1);
    assert.equal((await capture(URL, { useCache: true })).cached, true);
    assert.equal(frameCalls, 1);
    await capture(URL, { tab: "self_buffs" });
    assert.equal(instances.length, 2);
    assert.equal(instances[1].state.closed, 1);
  } finally { await capture.close(); }
});

test("memory pressure after encoding or before warm reuse closes the retained browser", async () => {
  for (const pressureAfterFrame of [true, false]) {
    let high = false;
    const instances = [];
    const capture = createRaidLogCapture({ idleMs: 45_000, log: silentLog,
      readMemory: async () => ({ max: "512000000", current: high ? "410000000" : "200000000" }),
      launchBrowser: () => { const fake = fakeBrowser(); instances.push(fake); return fake.launchBrowser(); },
      frameImage: async buffer => { high = pressureAfterFrame; return buffer; },
    });
    try {
      await capture(URL);
      assert.equal(instances[0].state.closed, pressureAfterFrame ? 1 : 0);
      high = true;
      await capture(URL, { tab: "self_buffs" });
      assert.equal(instances[0].state.closed, 1);
      assert.equal(instances.length, 2);
    } finally { await capture.close(); }
  }
});

test("memory reads respect the capture deadline without retaining the render queue", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const fake = fakeBrowser();
  let blocked = true;
  const capture = createRaidLogCapture({ ...fake, timeoutMs: 25,
    readMemory: () => blocked ? new Promise(() => {}) : Promise.resolve({ max: "max" }),
  });
  try {
    const pending = capture(URL);
    await Promise.resolve();
    t.mock.timers.tick(25);
    await assert.rejects(pending, { code: "timeout" });
    assert.equal(fake.state.launches, 0);
    blocked = false;
    assert.equal((await capture(URL)).images.length, 1);
  } finally {
    blocked = false;
    await capture.close();
  }
});

test("a failed memory read still closes a warm browser", async () => {
  const fake = fakeBrowser();
  let fail = false;
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000,
    readMemory: async () => {
      if (fail) throw new Error("Memory stats unavailable");
      return { max: "max" };
    },
  });
  try {
    await capture(URL);
    assert.equal(fake.state.closed, 0);
    fail = true;
    await assert.rejects(capture(URL, { tab: "tanked" }), /Memory stats unavailable/);
    assert.equal(fake.state.closed, 1);
  } finally { await capture.close(); }
});

test("both player screenshots finish before a memory-driven close and sequential framing", async () => {
  const player = { id: "1-0", party: 1, row: 0, label: "1760 Qiylyn", className: "Aeromancer" };
  const fake = fakeBrowser({ players: [player] });
  const calls = [];
  fake.page.requestGC = async () => { calls.push("gc"); };
  const evaluate = fake.page.evaluate;
  fake.page.evaluate = async fn => fn === inspectPlayerPage ? { player, clips: [
    { x: 0, y: 0, width: 1280, height: 900 }, { x: 0, y: 884, width: 1280, height: 900 },
  ] } : evaluate(fn);
  const locator = { nth: () => locator, locator: () => locator, filter: () => locator,
    first: () => locator, innerText: async () => player.label, dispatchEvent: async () => { calls.push("select"); }, waitFor: async () => {}, click: async () => {} };
  fake.page.locator = () => locator;
  const getByRole = fake.page.getByRole;
  fake.page.getByRole = (...args) => ({ ...getByRole(...args), waitFor: async () => {} });
  fake.page.screenshot = async ({ clip }) => {
    assert.equal(fake.state.closed, 0);
    calls.push(`shot:${clip.y}`);
    return Buffer.from(`png:${clip.y}`);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000,
    readMemory: async () => ({ max: "512000000", current: "410000000" }),
    frameImage: async buffer => { assert.equal(fake.state.closed, 1); calls.push(buffer.toString()); return buffer; },
  });
  try {
    const result = await capture(URL, { player });
    assert.deepEqual(calls, ["gc", "select", "gc", "gc", "shot:0", "gc", "shot:884", "png:0", "png:884"]);
    assert.deepEqual(result.images.map(image => image.filename.split("-").at(-1)), ["top.png", "bottom.png"]);
    assert.equal(fake.state.closed, 1);
  } finally { await capture.close(); }
});

test("detail garbage collection failure releases the browser without starting a screenshot", async () => {
  const player = { id: "1-0", party: 1, row: 0, label: "1754.16 Zywang", className: "Machinist" };
  const fake = fakeBrowser({ players: [player], onScreenshot: () => assert.fail("must not capture") });
  fake.page.requestGC = async () => { throw new Error("GC connection failed"); };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  await assert.rejects(capture(URL, { player }), /GC connection failed/);
  assert.equal(fake.state.closed, 1);
  assert.equal(fake.state.launches, 1);
});

test("a capture expiring during detail GC never continues into player selection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const player = { id: "1-0", party: 1, row: 0, label: "1754.16 Zywang", className: "Machinist" };
  const fake = fakeBrowser({ players: [player], onScreenshot: () => assert.fail("must not capture") });
  fake.page.requestGC = async () => { t.mock.timers.tick(60_001); };
  await assert.rejects(createRaidLogCapture(fake)(URL, { player }), { code: "timeout" });
  assert.equal(fake.state.closed, 1);
});

test("a framing failure after intentional browser close is not retried as a browser crash", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, frameImage: async () => { throw new Error("PNG encode failed"); } });
  await assert.rejects(capture(URL), /PNG encode failed/);
  assert.equal(fake.state.launches, 1);
  assert.equal(fake.state.closed, 1);
});

test("expiry during PNG framing does not publish/cache late results or retain a browser", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = fakeBrowser();
  let expire = true;
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000, frameImage: async buffer => {
    if (expire) t.mock.timers.tick(60_001);
    return buffer;
  } });
  try {
    await assert.rejects(capture(URL, { useCache: true }), { code: "timeout" });
    assert.equal(fake.state.closed, 1);
    expire = false;
    assert.equal((await capture(URL, { useCache: true })).cached, undefined);
    assert.equal(fake.state.launches, 2);
  } finally { await capture.close(); }
});

test("synchronous image work crossing the deadline cannot bypass a delayed timeout callback", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000,
    frameImage: async buffer => { now = 60_001; return buffer; } });
  await assert.rejects(capture(URL, { useCache: true }), { code: "timeout" });
  assert.equal(fake.state.closed, 1);
});

test("a crashed renderer is closed before one retry, holding the busy slot throughout recovery", async () => {
  const warnings = [];
  let capture;
  const failed = fakeBrowser({
    onScreenshot: async page => { page.emit("crash"); throw new Error("page.screenshot: Target crashed"); },
    closeError: new Error("Already disconnected"),
  });
  const healthy = fakeBrowser();
  let launches = 0;
  capture = createRaidLogCapture({
    maxPending: 0,
    log: { warn: message => warnings.push(message) },
    launchBrowser: async () => {
      if (++launches === 1) return failed.launchBrowser();
      assert.equal(failed.state.closed, 1);
      await assert.rejects(capture(URL), { code: "busy" });
      return healthy.launchBrowser();
    },
  });
  assert.equal((await capture(URL)).playerCount, 8);
  assert.equal(launches, 2);
  assert.equal(healthy.state.closed, 1);
  const diagnostic = warnings.find(message => message.startsWith("[raid-log] browser_crashed "));
  assert.match(diagnostic, /"stage":"screenshot"/);
  assert.match(diagnostic, /"memoryBefore":/);
  assert.match(diagnostic, /"memoryAfter":/);
  assert.match(diagnostic, /"memoryAtScreenshot":/);
  assert.match(diagnostic, /"browserMode":"headless-shell"/);
});

test("repeated crashes stop after two attempts and release the slot for the next call", async () => {
  const fake = fakeBrowser({ screenshotError: new Error("page.screenshot: Target crashed") });
  const capture = createRaidLogCapture(fake);
  await assert.rejects(capture(URL), { code: "browser_crashed" });
  assert.equal(fake.state.launches, 2);
  assert.equal(fake.state.closed, 2);
  await assert.rejects(capture(URL), { code: "browser_crashed" });
  assert.equal(fake.state.launches, 4);
  assert.equal(fake.state.closed, 4);
});

test("crash recovery respects Bible backoff opened during the first attempt", async () => {
  const { createBibleHttpError } = require("../bot/services/auto-manage/bible/rate-limit");
  const bibleLimiter = new BibleRequestLimiter(2, { log: {} });
  const fake = fakeBrowser({ onScreenshot: async () => {
    await assert.rejects(bibleLimiter.run(() => { throw createBibleHttpError("HTTP 429", { status: 429 }); }));
    throw new Error("page.screenshot: Target crashed");
  } });
  await assert.rejects(createRaidLogCapture({ ...fake, bibleLimiter })(URL), { status: 429, isBibleBackoff: true });
  assert.equal(fake.state.launches, 1);
  assert.equal(fake.state.closed, 1);
});

test("recovery uses the remaining budget and never launches after the original deadline", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const elapsed of [55_000, 60_001]) {
    now = 0;
    const failed = fakeBrowser({ onScreenshot: async () => {
      now = elapsed;
      throw new Error("Target crashed");
    } });
    const healthy = fakeBrowser();
    const timeouts = [];
    const capture = createRaidLogCapture({ log: silentLog, launchBrowser: options => {
      timeouts.push(options.timeout);
      return timeouts.length === 1 ? failed.launchBrowser() : healthy.launchBrowser();
    } });
    if (elapsed < 60_000) {
      await capture(URL);
      assert.deepEqual(timeouts, [15_000, 5_000]);
      assert.equal(healthy.state.closed, 1);
    } else {
      await assert.rejects(capture(URL), { code: "timeout" });
      assert.deepEqual(timeouts, [15_000]);
    }
    assert.equal(failed.state.closed, 1);
  }
});

test("capture rejects overlap before launching and releases its slot after timeout", async t => {
  // Advance only after navigation starts; real 25ms deadlines race disk IO
  // when the full suite is running and can expire before a browser launches.
  t.mock.method(Date, "now", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let entered;
  const fake = fakeBrowser({ holdNavigation: true, onNavigate: () => entered() });
  const capture = createRaidLogCapture({ ...fake, timeoutMs: 25, maxPending: 0 });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const navigating = new Promise(resolve => { entered = resolve; });
    const pending = capture(URL);
    await assert.rejects(capture(URL), { code: "busy" });
    await navigating;
    t.mock.timers.tick(25);
    await assert.rejects(pending, { code: "timeout" });
    assert.equal(fake.state.closed, attempt);
  }
});

test("HTTP 429 opens the shared Bible backoff and missing logs close their browser", async () => {
  const fake = fakeBrowser({ status: 429 });
  const bibleLimiter = new BibleRequestLimiter(2, { log: {} });
  const capture = createRaidLogCapture({ ...fake, bibleLimiter });
  await assert.rejects(capture(URL), { status: 429, retryAfterMs: 60_000 });
  await assert.rejects(capture(URL), { status: 429, isBibleBackoff: true });
  assert.equal(fake.state.launches, 1);
  assert.equal(fake.state.closed, 1);
  const missing = fakeBrowser({ status: 404 });
  await assert.rejects(createRaidLogCapture(missing)(URL), { code: "unavailable" });
  assert.equal(missing.state.closed, 1);
});

test("invalid input never launches a browser and unavailable browser has a typed error", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture(fake);
  await assert.rejects(capture("https://localhost/"), { code: "invalid_url" });
  await assert.rejects(capture(URL, { view: "unknown" }), { code: "invalid_view" });
  assert.equal(fake.state.launches, 0);
  await assert.rejects(createRaidLogCapture({ launchBrowser: async () => { throw new Error("Missing executable"); } })(URL),
    { code: "browser_unavailable" });
});

test("capture failures carry the stage they stopped in, and a failed page load its HTTP status", async () => {
  const notFound = await createRaidLogCapture(fakeBrowser({ status: 404 }))(URL).catch(error => error);
  assert.equal(notFound.code, "unavailable");
  assert.equal(notFound.stage, "navigation");
  assert.match(notFound.cause.message, /HTTP 404/);
  const noBrowser = await createRaidLogCapture({ launchBrowser: async () => { throw new Error("Missing executable"); } })(URL)
    .catch(error => error);
  assert.equal(noBrowser.code, "browser_unavailable");
  assert.equal(noBrowser.stage, "launch");
});

test("capture deadline cancels a queued Bible request before a slot opens or a browser launches", async t => {
  t.mock.method(Date, "now", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const limiter = new BibleRequestLimiter(1, { log: silentLog });
  let release;
  const held = limiter.run(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  let entered;
  const queued = new Promise(resolve => { entered = resolve; });
  const run = limiter.run.bind(limiter);
  t.mock.method(limiter, "run", (...args) => { const result = run(...args); entered(); return result; });
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, bibleLimiter: limiter, timeoutMs: 25 });
  try {
    const rejected = assert.rejects(capture(URL), { code: "timeout" });
    await queued;
    t.mock.timers.tick(25);
    await rejected;
    assert.equal(limiter.queue.length, 0);
    assert.equal(limiter.active, 1);
    assert.equal(fake.state.launches, 0);
  } finally { release(); await held; }
  await capture(URL);
  assert.equal(fake.state.launches, 1);
});

test("local screenshot leaves both shared Bible slots available", async () => {
  const limiter = new BibleRequestLimiter(2, { log: silentLog });
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  const fake = fakeBrowser({ onScreenshot: async () => { enter(); await held; } });
  const capture = createRaidLogCapture({ ...fake, bibleLimiter: limiter });
  const rendering = capture(URL);
  await entered;
  let started = 0, release;
  const http = new Promise(resolve => { release = resolve; });
  const requests = [1, 2].map(() => limiter.run(() => { started++; return http; }));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, 2);
    assert.equal(limiter.queue.length, 0);
  } finally { finish(); release(); await rendering; await Promise.all(requests); await capture.close(); }
});

test("concurrent requests for the same image reuse the first result without a second render", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser({ onScreenshot: async () => { screenshots++; enter(); await held; } });
  const capture = createRaidLogCapture({ ...fake, idleMs: 45000 });
  const first = capture(URL, { useCache: true });
  await entered;
  const second = capture(URL, { useCache: true });
  finish();
  try {
    await first;
    assert.equal((await second).cached, true);
    assert.equal(screenshots, 1);
    assert.equal(fake.state.launches, 1);
  } finally { await capture.close(); }
});

test("repeated navigation recycles response history while retaining the browser and same-log tabs", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  try {
    await capture(URL);
    for (let index = 0; index < 3; index++) await capture(URL, { refresh: true });
    await capture(URL, { tab: "tanked" });
    assert.equal(fake.state.contexts, 1);
    assert.equal(fake.state.contextsClosed, 0);
    await capture(URL, { refresh: true });
    assert.equal(fake.state.contexts, 2);
    assert.equal(fake.state.contextsClosed, 1);
    assert.equal(fake.state.launches, 1);
    assert.equal(fake.state.closed, 0);
  } finally { await capture.close(); }
});

test("closing the capture service releases cached PNGs before a subsequent capture", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  try {
    await capture(URL, { useCache: true });
    assert.equal((await capture(URL, { useCache: true })).cached, true);
    await capture.close();
    assert.equal((await capture(URL, { useCache: true })).cached, undefined);
    assert.equal(fake.state.launches, 2);
  } finally { await capture.close(); }
});

test("team view captures pass fullPage: true for document-coordinate clips", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 0 });
  try {
    await capture(URL, { view: "team" });
    assert.equal(fake.state.fullPage, true);
  } finally { await capture.close(); }
});

test("focused support-buff captures skip team-metrics collection, and a later /raid-log capture collects them", async () => {
  const players = [{ id: "1-0", party: 1, row: 0, label: "1750 Aurelia", className: "Paladin" }];
  const fake = fakeBrowser({
    players,
    metrics: [{ ...players[0], dps: 1234, badges: ["sup"] }],
  });
  let metricReads = 0;
  const origEvaluate = fake.page.evaluate;
  fake.page.evaluate = async (fn, ...args) => {
    if (fn === readPartyMetrics) metricReads += 1;
    if (fn?.name === "markSupportPartyTable") return null;
    return origEvaluate(fn, ...args);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  try {
    await capture(URL, { view: "team", tab: "party_buffs", supportName: "Aurelia" });
    assert.equal(metricReads, 0);
    assert.equal(fake.state.navigations, 1);

    // A regular /raid-log capture on the same warm URL must collect team metrics.
    const regular = await capture(URL, { view: "full", tab: "damage" });
    assert.ok(metricReads > 0);
    assert.equal(regular.players[0].dps, 1234);
    assert.equal(fake.state.navigations, 2);
  } finally { await capture.close(); }
});

test("a focused support capture keeps its own crop: one -support image, no framing, and too_large over 8 MiB", async () => {
  const supportClip = { x: 20, y: 40, width: 640, height: 150 };
  const run = async buffer => {
    const fake = fakeBrowser();
    const origEvaluate = fake.page.evaluate;
    // className "" makes the crop skip tooltip hovering and keep every header column.
    fake.page.evaluate = async (fn, ...args) => {
      if (fn?.name === "markSupportPartyTable") return { className: "", thCount: 5 };
      if (fn?.name === "applySupportPartyCrop") return supportClip;
      if (fn?.name === "restoreSupportPartyCrop") return undefined;
      return origEvaluate(fn, ...args);
    };
    const shots = [];
    fake.page.screenshot = async options => { shots.push(options.clip); return buffer; };
    let framed = 0;
    const capture = createRaidLogCapture({ ...fake, frameImage: async image => { framed++; return image; } });
    try {
      return { result: await capture(URL, { view: "team", tab: "party_buffs", supportName: "Aurelia" }), shots, framed };
    } finally { await capture.close(); }
  };

  const { result, shots, framed } = await run(Buffer.from("support-png"));
  assert.deepEqual(result.images.map(image => image.filename), ["raid-log-S9NbBTM-team-party_buffs-bracketed-support.png"]);
  assert.equal(result.images[0].buffer.toString(), "support-png");
  assert.deepEqual(shots, [supportClip]);
  assert.equal(framed, 0);

  await assert.rejects(run(Buffer.alloc(MAX_IMAGE_BYTES + 1)), { code: "too_large" });
});

test("an ordinary screenshot over 8 MiB is rejected as too_large", async () => {
  const fake = fakeBrowser();
  fake.page.screenshot = async () => Buffer.alloc(MAX_IMAGE_BYTES + 1);
  // Framing returns a small image, so only the check on the raw screenshot can reject it.
  const capture = createRaidLogCapture({ ...fake, frameImage: async () => Buffer.from("framed") });
  try {
    await assert.rejects(capture(URL), { code: "too_large" });
  } finally { await capture.close(); }
});

test("a framed image over 8 MiB is rejected as too_large", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, frameImage: async () => Buffer.alloc(MAX_IMAGE_BYTES + 1) });
  try {
    await assert.rejects(capture(URL), { code: "too_large" });
  } finally { await capture.close(); }
});

test("closing capture during an active render closes the browser and does not leave it warm", async () => {
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const fake = fakeBrowser({
    onScreenshot: async () => {
      enter();
      await held;
    },
  });
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  const inFlight = capture(URL);
  await entered;
  const closing = capture.close();
  release();
  await Promise.allSettled([inFlight, closing]);
  assert.equal(fake.state.closed, 1);
});

test("a capture closed mid-render reports unavailable even when its failure is a timeout", async () => {
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const fake = fakeBrowser({
    onScreenshot: async () => {
      enter();
      await held;
      throw Object.assign(new Error("page.screenshot: Timeout 12000ms exceeded"), { name: "TimeoutError" });
    },
  });
  const capture = createRaidLogCapture(fake);
  const inFlight = capture(URL);
  await entered;
  const closing = capture.close();
  release();
  // A closed capture outranks the timeout: the bot is shutting down, not the page being slow.
  await assert.rejects(inFlight, { code: "unavailable" });
  await closing;
});

test("a renderer that crashes while its images are framed is closed at once instead of kept warm", async () => {
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000, frameImage: async buffer => { fake.page.emit("crash"); return buffer; } });
  try {
    await capture(URL);
    assert.equal(fake.state.closed, 1);
  } finally { await capture.close(); }
});

test("logs without a percentile switch still capture their original tables in either requested mode", async () => {
  const players = [{ id: "1-0", party: 1, row: 0, label: "1760 Qiylyn", className: "Aeromancer" }];
  const fake = fakeBrowser({ hasNormalized: false, players, metrics: [{ ...players[0], dps: 123, badges: [] }] });
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  try {
    for (const bracketed of [true, false]) {
      const result = await capture(URL, { bracketed });
      assert.equal(result.players[0].dps, 123);
      assert.deepEqual(result.players[0].badges, { bracketed: [], normalized: [] });
      assert.equal(result.images.length, 1);
    }
    assert.equal(fake.state.navigations, 1);
  } finally { await capture.close(); }
});

test("icons replaced after asset readiness are awaited and re-inspected without reloading the log", async t => {
  for (const pendingAt of [1, 2]) {
    const fake = fakeBrowser();
    const evaluate = fake.page.evaluate;
    let inspections = 0;
    t.mock.method(fake.page, "evaluate", async (...args) => {
      if (args[0] === inspectDamagePage && ++inspections === pendingAt) return { error: "incomplete", pendingAssets: true };
      return evaluate(...args);
    });
    const capture = createRaidLogCapture(fake);
    const result = await capture(URL);
    assert.equal(result.images.length, 1);
    assert.equal(inspections, 3);
    assert.equal(fake.state.navigations, 1);
  }
});

test("identical pending images share a render without occupying the bounded queue", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser({ onScreenshot: async () => { screenshots++; enter(); await held; } });
  const capture = createRaidLogCapture({ ...fake, idleMs: 45000, maxPending: 1 });
  const first = capture(URL, { useCache: true });
  await entered;
  const shared = Promise.all(Array.from({ length: 6 }, () => capture(URL, { useCache: true })));
  const distinct = capture(URL, { useCache: true, tab: "tanked" });
  try {
    await assert.rejects(capture(URL, { tab: "shields" }), { code: "busy" });
    finish();
    const initial = await first;
    for (const result of await shared) {
      assert.equal(result.cached, true);
      assert.equal(result.images[0].buffer, initial.images[0].buffer);
    }
    assert.equal((await distinct).tab, "tanked");
    assert.equal(screenshots, 2);
    assert.equal(fake.state.launches, 1);
  } finally {
    finish();
    await Promise.allSettled([first, shared, distinct]);
    await capture.close();
  }
});

test("shared render failures release the pending key so a later request can retry", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser({ onScreenshot: async () => {
    if (++screenshots === 1) { enter(); await held; throw new Error("Screenshot failed"); }
  } });
  const capture = createRaidLogCapture({ ...fake, maxPending: 0 });
  const first = capture(URL, { useCache: true });
  const failed = assert.rejects(first, /Screenshot failed/);
  await entered;
  const sameFailure = assert.rejects(capture(URL, { useCache: true }), /Screenshot failed/);
  finish();
  try {
    await Promise.all([failed, sameFailure]);
    assert.equal((await capture(URL, { useCache: true })).cached, undefined);
    assert.equal(screenshots, 2);
  } finally { await capture.close(); }
});

test("a refresh separates new image requests from an older in-flight capture", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser();
  fake.page.screenshot = async () => {
    const shot = ++screenshots;
    if (shot === 1) { enter(); await held; }
    return Buffer.from(`png-${shot}`);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45000 });
  const first = capture(URL, { useCache: true });
  await entered;
  const refreshed = capture(URL, { useCache: true, refresh: true });
  const following = capture(URL, { useCache: true });
  finish();
  try {
    assert.equal((await first).images[0].buffer.toString(), "png-1");
    const fresh = await refreshed;
    assert.equal(fresh.images[0].buffer.toString(), "png-2");
    assert.equal((await following).images[0].buffer, fresh.images[0].buffer);
    assert.equal(screenshots, 2);
    assert.equal(fake.state.navigations, 2);
    assert.equal(fake.state.loadWaits, 2);
  } finally {
    finish();
    await Promise.allSettled([first, refreshed, following]);
    await capture.close();
  }
});

test("parallel refreshes share one fresh render without filling the capture queue", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser();
  fake.page.screenshot = async () => {
    const shot = ++screenshots;
    enter();
    await held;
    return Buffer.from(`png-${shot}`);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000, maxPending: 1 });
  const first = capture(URL, { useCache: true, refresh: true });
  await entered;
  const shared = Array.from({ length: 8 }, () => capture(URL, { useCache: true, refresh: true }));
  const following = capture(URL, { useCache: true });
  const results = Promise.allSettled([first, ...shared, following]);
  finish();
  try {
    const settled = await results;
    assert.ok(settled.every(result => result.status === "fulfilled"), "shared refreshes must not consume extra queue slots");
    assert.equal(screenshots, 1);
    assert.equal(fake.state.navigations, 1);
    for (const result of settled) assert.equal(result.value.images[0].buffer, settled[0].value.images[0].buffer);
  } finally { await capture.close(); }
});

test("a queued refresh prevents a later request from returning the old cached image", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser();
  fake.page.screenshot = async () => {
    const shot = ++screenshots;
    if (shot === 2) { enter(); await held; }
    return Buffer.from(`png-${shot}`);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000 });
  await capture(URL, { useCache: true });
  const blocking = capture("https://lostark.bible/logs/another");
  await entered;
  const refreshing = capture(URL, { useCache: true, refresh: true });
  const following = capture(URL, { useCache: true });
  finish();
  try {
    await blocking;
    const fresh = await refreshing;
    assert.equal(fresh.images[0].buffer.toString(), "png-3");
    assert.equal((await following).images[0].buffer, fresh.images[0].buffer);
    assert.equal(screenshots, 3);
  } finally {
    finish();
    await Promise.allSettled([blocking, refreshing, following]);
    await capture.close();
  }
});

test("a rejected refresh preserves sharing of an image already being captured", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser({ onScreenshot: async () => { screenshots++; enter(); await held; } });
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000, maxPending: 0 });
  const first = capture(URL, { useCache: true });
  await entered;
  let following;
  try {
    await assert.rejects(capture(URL, { useCache: true, refresh: true }), { code: "busy" });
    following = Promise.allSettled(Array.from({ length: 6 }, () => capture(URL, { useCache: true })));
    finish();
    const initial = await first;
    const results = await following;
    assert.ok(results.every(result => result.status === "fulfilled"), "a rejected refresh must preserve the active shared render");
    for (const result of results) assert.equal(result.value.images[0].buffer, initial.images[0].buffer);
    assert.equal(screenshots, 1);
  } finally {
    finish();
    await Promise.allSettled([first, following]);
    await capture.close();
  }
});

test("a rejected refresh of another tab preserves an accepted refresh's cache barrier", async () => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  let screenshots = 0;
  const fake = fakeBrowser();
  fake.page.screenshot = async () => {
    const shot = ++screenshots;
    if (shot === 2) { enter(); await held; }
    return Buffer.from(`png-${shot}`);
  };
  const capture = createRaidLogCapture({ ...fake, idleMs: 45_000, maxPending: 1 });
  await capture(URL, { useCache: true });
  const blocking = capture("https://lostark.bible/logs/another");
  await entered;
  const refreshing = capture(URL, { useCache: true, refresh: true });
  let following;
  try {
    await assert.rejects(capture(URL, { useCache: true, refresh: true, tab: "tanked" }), { code: "busy" });
    following = capture(URL, { useCache: true });
    finish();
    await blocking;
    const fresh = await refreshing;
    assert.equal(fresh.images[0].buffer.toString(), "png-3");
    assert.equal((await following).images[0].buffer, fresh.images[0].buffer);
    assert.equal(screenshots, 3);
  } finally {
    finish();
    await Promise.allSettled([blocking, refreshing, following]);
    await capture.close();
  }
});

test("capture passes its deadline abort signal into PNG framing", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = fakeBrowser();
  const capture = createRaidLogCapture({ ...fake, frameImage: async (buffer, clip, { signal }) => {
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(60001);
    signal.throwIfAborted();
    return buffer;
  } });
  await assert.rejects(capture(URL, { useCache: true }), { code: "timeout" });
  assert.equal(fake.state.closed, 1);
});

test("streamed tall-image framing retains a warm browser with enough renderer headroom", async () => {
  const fake = fakeBrowser();
  const evaluate = fake.page.evaluate;
  fake.page.evaluate = async fn => {
    const result = await evaluate(fn);
    if (fn === inspectDamagePage) result.full.height = 4500;
    return result;
  };
  const limit = 512 * 1024 * 1024;
  const capture = createRaidLogCapture({ ...fake, idleMs: 45000,
    readMemory: async () => ({ max: String(limit), current: String(limit - 160 * 1024 * 1024) }),
    frameImage: async buffer => { assert.equal(fake.state.closed, 0); return buffer; },
  });
  try {
    await capture(URL);
    await capture(URL, { tab: "tanked" });
    assert.equal(fake.state.launches, 1);
    assert.equal(fake.state.navigations, 1);
  } finally { await capture.close(); }
});

function damageFixture(players = 8) {
  const dom = new JSDOM('<title>Kazeros G2 | lostark.bible</title><div class="max-w-7xl"><h1>Kazeros G2</h1></div><section>Total DMG: 99b</section>', { runScripts: "outside-only" });
  const { window } = dom;
  const { document } = window;
  Object.defineProperty(window.HTMLElement.prototype, "innerText", { get() { return this.textContent; } });
  Object.defineProperty(document, "fonts", { value: { status: "loaded" } });
  function bounds(element, left, top, width, height) {
    element.getBoundingClientRect = () => ({ left, top, right: left + width, bottom: top + height, width, height });
    Object.defineProperty(element, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(element, "scrollWidth", { value: width, configurable: true });
  }
  const card = document.querySelector("section");
  bounds(document.querySelector(".max-w-7xl"), 160, 60, 1280, 200);
  bounds(card, 176, 292, 1248, 600);
  for (let i = 0; i < players / 4; i++) {
    const table = document.createElement("table");
    table.innerHTML = `<thead><tr><th>Party ${i + 1}</th></tr></thead><tbody>${"<tr><td>1</td><td>Wardancer #3</td></tr>".repeat(4)}</tbody>`;
    card.appendChild(table);
    bounds(table, 184, 340 + i * 200, 1232, 180);
    table.querySelectorAll("tbody tr").forEach((row, j) => bounds(row, 184, 360 + i * 200 + j * 35, 1232, 35));
  }
  const summary = document.createElement("table");
  card.appendChild(summary);
  bounds(summary, 184, 340 + players / 4 * 200, 1232, 100);
  return { dom, document, inspect: () => window.eval(`(${inspectDamagePage.toString()})()`) };
}

test("real DOM inspection includes every party row for 4/8 players and rejects clipping or missing assets", () => {
  for (const players of [4, 8]) {
    const fixture = damageFixture(players);
    try {
      const result = fixture.inspect();
      assert.equal(result.playerCount, players);
      assert.equal(result.partyCount, players / 4);
      assert.equal(result.title, "Kazeros G2");
      assert.ok(result.full.height > result.team.height);
      assert.equal(result.team.y + result.team.height, 340 + (players / 4 - 1) * 200 + 180 + 4);
      const table = fixture.document.querySelector("table");
      Object.defineProperty(table, "scrollWidth", { value: 1400, configurable: true });
      assert.equal(fixture.inspect().error, "incomplete");
      Object.defineProperty(table, "scrollWidth", { value: 1232, configurable: true });
      fixture.document.querySelector("section").appendChild(fixture.document.createElement("img"));
      assert.equal(fixture.inspect().error, "incomplete");
    } finally { fixture.dom.window.close(); }
  }
});

test("capture waits only for its own images and eagerly loads its below-viewport images", async () => {
  const { dom, document } = damageFixture();
  try {
    dom.window.requestAnimationFrame = callback => callback();
    const outside = document.body.appendChild(document.createElement("img"));
    Object.defineProperty(outside, "complete", { value: false });
    outside.decode = () => assert.fail("unrelated image was decoded");
    const ready = () => dom.window.eval(`(${captureAssetsReady.toString()})()`);
    assert.equal(await ready(), true);
    const inside = document.querySelector("section").appendChild(document.createElement("img"));
    inside.loading = "lazy";
    Object.defineProperty(inside, "complete", { value: false, configurable: true });
    assert.equal(await ready(), false);
    assert.equal(inside.loading, "eager");
    Object.defineProperty(inside, "complete", { value: true });
    Object.defineProperty(inside, "naturalWidth", { value: 32 });
    let decoded = false;
    inside.decode = async () => { decoded = true; };
    assert.equal(await ready(), true);
    assert.equal(decoded, true);
  } finally { dom.window.close(); }
});

test("asset readiness rechecks icons added or reloaded while the page hydrates", async () => {
  const { dom, document } = damageFixture();
  try {
    const inside = document.createElement("img");
    Object.defineProperty(inside, "complete", { value: true, configurable: true });
    Object.defineProperty(inside, "naturalWidth", { value: 32 });
    inside.decode = async () => {};
    let mutate = () => document.querySelector("section").appendChild(inside);
    dom.window.requestAnimationFrame = callback => { const change = mutate; mutate = null; change?.(); callback(); };
    const ready = () => dom.window.eval(`(${captureAssetsReady.toString()})()`);
    assert.equal(await ready(), false, "an added icon was not part of the decoded set");
    assert.equal(await ready(), true);
    mutate = () => { inside.src = "/new-class.png"; Object.defineProperty(inside, "complete", { value: false, configurable: true }); };
    assert.equal(await ready(), false, "a reused img element can start loading another icon");
    Object.defineProperty(inside, "complete", { value: true });
    assert.equal(await ready(), true);
  } finally { dom.window.close(); }
});

test("a completed but broken image is never accepted as capture-ready", async () => {
  const { dom, document } = damageFixture();
  try {
    dom.window.requestAnimationFrame = callback => callback();
    const image = document.querySelector("section").appendChild(document.createElement("img"));
    Object.defineProperty(image, "complete", { value: true });
    Object.defineProperty(image, "naturalWidth", { value: 0 });
    image.decode = async () => { throw new Error("Image not found"); };
    assert.equal(await dom.window.eval(`(${captureAssetsReady.toString()})()`), false);
  } finally { dom.window.close(); }
});

function handlerFixture({ character = "Saturnxd", error, lookupError, rosterError, userDoc = null, lang = "vi", attachmentSizeLimit, log = silentLog } = {}) {
  const calls = [];
  let payload;
  let modal;
  const interaction = {
    user: { id: "caller" }, guildId: "guild", channelId: "channel", attachmentSizeLimit,
    deferReply: async options => calls.push(["defer", options]),
    editReply: async next => { payload = { ...payload, ...next }; calls.push([next.files ? "edit" : next.embeds ? "picker" : "content", next]); return { id: "message" }; },
  };
  const handler = createRaidLogCommand({
    EmbedBuilder, AttachmentBuilder, MessageFlags, UI: { colors: { progress: 0xfee75c, neutral: 0x5865f2 } }, log,
    loadCaller: async () => { calls.push(["roster"]); if (rosterError) throw rosterError; return userDoc; },
    resolveStoredLanguage: async (id, snapshot) => { calls.push(["language", snapshot]); return lang; },
    logCatalog: { open: async name => {
      calls.push(["lookup", name]);
      if (lookupError) throw lookupError;
      return { profile: { name: "Saturnxd" }, logs: [{ id: "S9NbBTM", url: URL, character: "Saturnxd", raidKey: "kazeros", raidLabel: "Kazeros",
        gate: "G2", difficulty: "Hard", timestamp: Date.UTC(2026, 8, 24, 16, 40), duration: 447637 }] };
    } },
    captureRaidLog: async (url, options) => {
      calls.push(["capture", url, options]);
      if (error) throw error;
      return { url: URL, title: "Kazeros G2", header: "Hard\nKazeros G2\n09:15",
        summary: "Duration:\n7:27\n+0:39\n·\nTotal DMG:\n1,928,393,107,867\n·\nTotal DPS:\n4,314,078,107\nDamage",
        playerCount: 8, partyCount: 2, players: [], images: [{ filename: "log.png", buffer: Buffer.from("png") }] };
    },
  });
  return { calls, interaction, handler, run: async () => {
    await handler.handleRaidLogCommand(interaction);
    const base = { ...interaction, message: { id: "message" },
      reply: async reply => calls.push(["error", reply]), followUp: async reply => calls.push(["error", reply]) };
    await handler.handleRaidLogComponent({ ...base,
      customId: payload.components[0].toJSON().components[0].custom_id, isButton: () => true,
      showModal: async value => { modal = value.toJSON(); },
    });
    const submit = { ...base, customId: modal.custom_id, isModalSubmit: () => true,
      fields: { getTextInputValue: () => character },
      update: async next => { calls.push(["ack-update", next]); submit.replied = true; },
    };
    await handler.handleRaidLogComponent(submit);
  } };
}

test("handler acknowledges first, attaches a public image with source link in all locales", async () => {
  for (const lang of ["vi", "en", "jp"]) {
    const fixture = handlerFixture({ lang });
    await fixture.run();
    assert.deepEqual(fixture.calls.map(call => call[0]), ["defer", "roster", "language", "picker", "ack-update", "lookup", "capture", "edit"]);
    assert.deepEqual(fixture.calls[0][1], {});
    assert.equal(fixture.calls[6][2].view, "full");
    assert.equal(fixture.calls[6][2].bracketed, true);
    const payload = fixture.calls.at(-1)[1];
    const embed = payload.embeds[0].toJSON();
    assert.equal(embed.url, URL);
    assert.equal(embed.title, { vi: "📜 Kazeros · nhật ký của Saturnxd", en: "📜 Kazeros · Saturnxd's log book",
      jp: "📜 Kazeros · Saturnxd のログ帳" }[lang]);
    assert.equal(embed.footer, undefined);
    assert.equal(embed.description, undefined);
    assert.ok(embed.fields.slice(0, 6).every(field => field.inline));
    assert.equal(embed.image.url, "attachment://log.png");
    assert.equal(payload.files[0].name, "log.png");
    assert.doesNotMatch(JSON.stringify(embed), /raid-log\./);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  }
});

test("a failed roster lookup gives the language lookup no snapshot, a read one passes the document", async () => {
  const failed = handlerFixture({ rosterError: new Error("mongo down") });
  await failed.handler.handleRaidLogCommand(failed.interaction);
  const failedLanguage = failed.calls.find(call => call[0] === "language");
  assert.equal(failedLanguage[1], undefined);
  const userDoc = { accounts: [], language: "en" };
  const loaded = handlerFixture({ userDoc });
  await loaded.handler.handleRaidLogCommand(loaded.interaction);
  assert.equal(loaded.calls.find(call => call[0] === "language")[1], userDoc);
});

test("handler warning names the failed stage and the first line of its cause", async () => {
  const warnings = [];
  const error = Object.assign(new RaidLogError("unavailable", new Error("LostArk Bible HTTP 404\n    at goto")), { stage: "navigation" });
  const fixture = handlerFixture({ error, log: { ...silentLog, warn: message => warnings.push(message) } });
  await fixture.run();
  assert.ok(warnings.includes("[raid-log] unavailable: Raid log: unavailable (stage=navigation; LostArk Bible HTTP 404)"), warnings.join("\n"));
});

test("handler keeps invalid names private, avoids capture and returns localized errors without attachments", async () => {
  const invalid = handlerFixture({ character: "https://localhost/" });
  await invalid.run();
  assert.equal(invalid.calls.at(-1)[1].flags, MessageFlags.Ephemeral);
  assert.ok(!invalid.calls.some(call => call[0] === "capture"));
  for (const error of [new RaidLogError("busy"), new RaidLogError("timeout"), new RaidLogError("browser_crashed"),
    Object.assign(new Error("HTTP 429"), { status: 429 }), new Error("SECRET INTERNAL PATH")]) {
    const fixture = handlerFixture({ error });
    await fixture.run();
    const payload = fixture.calls.at(-1)[1];
    const [notice] = payload.embeds.map(embed => embed.toJSON());
    assert.ok(notice.title && notice.description);
    assert.doesNotMatch(JSON.stringify(notice), /raid-log\.|SECRET INTERNAL PATH/);
    assert.equal(payload.flags, MessageFlags.Ephemeral);
    assert.equal(payload.files, undefined);
  }
  const small = handlerFixture({ attachmentSizeLimit: 1 });
  await small.run();
  assert.match(noticeText(small.calls.at(-1)[1]), /giới hạn đính kèm/);
});

test("character lookup defaults to latest log, acknowledges first and labels the selected character", async () => {
  for (const lang of ["vi", "en", "jp"]) {
    const fixture = handlerFixture({ character: "saturnxd", lang });
    await fixture.run();
    assert.deepEqual(fixture.calls.map(call => call[0]), ["defer", "roster", "language", "picker", "ack-update", "lookup", "capture", "edit"]);
    assert.equal(fixture.calls[5][1], "saturnxd");
    assert.equal(fixture.calls[6][1], URL);
    assert.equal(fixture.calls[6][2].view, "full");
    const embed = fixture.calls.at(-1)[1].embeds[0].toJSON();
    assert.match(embed.title, /Saturnxd/);
    assert.doesNotMatch(JSON.stringify(embed), /raid-log\./);
  }
});

test("missing/invalid names reject privately before lookup and private characters never reach capture", async () => {
  for (const character of [null, "", " ", "Not A Name"]) {
    const fixture = handlerFixture({ character });
    await fixture.run();
    assert.equal(fixture.calls.at(-1)[1].flags, MessageFlags.Ephemeral);
    assert.deepEqual(fixture.calls.map(call => call[0]), ["defer", "roster", "language", "picker", "ack-update", "content", "error"]);
    assert.doesNotMatch(noticeText(fixture.calls.at(-1)[1]), /`(?:url|view):/);
  }
  for (const code of ["character_not_found", "character_mismatch", "logs_private", "no_logs"]) {
    const fixture = handlerFixture({ lookupError: new RaidLogError(code) });
    await fixture.run();
    assert.ok(!fixture.calls.some(call => call[0] === "capture"));
    assert.doesNotMatch(noticeText(fixture.calls.at(-1)[1]), /raid-log\./);
  }
});

test("closing capture during image framing aborts framing and never repopulates the cleared cache", async () => {
  const fake = fakeBrowser();
  let frameSignal;
  let releaseFrame;
  let enteredFrame;
  let frameCalls = 0;
  const framingStarted = new Promise(resolve => { enteredFrame = resolve; });
  const capture = createRaidLogCapture({
    ...fake,
    idleMs: 0,
    frameImage: async (buffer, _clip, { signal }) => {
      frameSignal = signal;
      if (++frameCalls === 1) {
        enteredFrame();
        await new Promise(resolve => { releaseFrame = resolve; });
      }
      return buffer;
    },
  });
  const first = capture(URL, { useCache: true });
  await framingStarted;
  const closing = capture.close();
  assert.equal(frameSignal.aborted, true, "close() must abort active framing signal");
  releaseFrame();
  await assert.rejects(first, { code: "unavailable" });
  await closing;
  // A follow-up capture must not receive a stale cached entry written after close().
  const after = await capture(URL, { useCache: true });
  assert.equal(after.cached, undefined);
  assert.equal(fake.state.navigations, 2);
  await capture.close();
});

test("closing capture waits for an in-flight browser launch to finish and close Chromium", async () => {
  const fake = fakeBrowser();
  let launchStarted;
  let releaseLaunch;
  const launched = new Promise(resolve => { launchStarted = resolve; });
  const capture = createRaidLogCapture({
    ...fake,
    idleMs: 45_000,
    launchBrowser: async options => {
      launchStarted();
      await new Promise(resolve => { releaseLaunch = resolve; });
      return fake.launchBrowser(options);
    },
  });
  const pending = capture(URL);
  await launched;
  let closeResolved = false;
  const closing = capture.close().then(() => { closeResolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeResolved, false, "close() must not resolve before an in-flight launch settles");
  releaseLaunch();
  await assert.rejects(pending, { code: "unavailable" });
  await closing;
  assert.equal(fake.state.closed, 1, "browser launched during close() must be closed before close() resolves");
});

test("a readMemory error inside the browser crash handler still classifies and retries browser_crashed", async () => {
  let attempts = 0;
  let memoryCalls = 0;
  const instances = [];
  const capture = createRaidLogCapture({
    idleMs: 0,
    log: silentLog,
    readMemory: async () => {
      memoryCalls++;
      // Succeed on initial pre-check and screenshot check, fail on catch memoryAfter read.
      if (memoryCalls === 3) throw new Error("cgroup read failed");
      return { max: "max" };
    },
    launchBrowser: async options => {
      attempts++;
      const fake = fakeBrowser({
        screenshotError: attempts === 1 ? new Error("Page crashed") : null,
      });
      instances.push(fake);
      return fake.launchBrowser(options);
    },
  });
  const result = await capture(URL);
  assert.equal(attempts, 2, "must still retry once on browser_crashed even if memoryAfter read fails");
  assert.equal(result.images.length, 1);
  assert.equal(instances[0].state.closed, 1);
  assert.equal(instances[1].state.closed, 1);
});

test("per-request timeoutMs caps capture deadline without exceeding the service default", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let enteredNav;
  const navStarted = new Promise(resolve => { enteredNav = resolve; });
  const fake = fakeBrowser({ holdNavigation: true, onNavigate: enteredNav });
  const capture = createRaidLogCapture({ ...fake, timeoutMs: 60_000 });
  let settled = false;
  const rejected = assert.rejects(capture(URL, { timeoutMs: 25 }), { code: "timeout" })
    .then(() => { settled = true; });
  await navStarted;
  t.mock.timers.tick(25);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true, "capture must time out at the per-request 25ms cap, not 60s");
  await rejected;
  assert.equal(fake.state.closed, 1);
  await capture.close();
});

test("a deadline that passes while the browser launches still closes the browser that launch returns", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const fake = fakeBrowser();
  let launchStarted;
  let releaseLaunch;
  const started = new Promise(resolve => { launchStarted = resolve; });
  const capture = createRaidLogCapture({ ...fake, launchBrowser: async options => {
    launchStarted();
    await new Promise(resolve => { releaseLaunch = resolve; });
    return fake.launchBrowser(options);
  } });
  const rejected = assert.rejects(capture(URL, { timeoutMs: 25 }), { code: "timeout" });
  await started;
  // The deadline timer fires before the launch returns, so it has no browser to close yet.
  t.mock.timers.tick(25);
  releaseLaunch();
  await rejected;
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.state.launches, 1);
  assert.equal(fake.state.closed, 1, "the browser launched across the deadline must be closed, not left running");
  await capture.close();
});

test("navigation TimeoutError logs timeout_diag with substage, timings, and visible page snapshot", async () => {
  const warnings = [];
  const base = fakeBrowser({
    onClick: async (name) => {
      if (name === "Damage") {
        throw Object.assign(new Error("locator.click: Timeout 12000ms exceeded."), { name: "TimeoutError" });
      }
    },
  });
  const launchBrowser = async (options) => {
    const browser = await base.launchBrowser(options);
    const origNewContext = browser.newContext.bind(browser);
    browser.newContext = async (ctxOpts) => {
      const ctx = await origNewContext(ctxOpts);
      const origNewPage = ctx.newPage.bind(ctx);
      ctx.newPage = async () => {
        const page = await origNewPage();
        const origEval = page.evaluate.bind(page);
        page.evaluate = async (fn, ...args) => (
          fn === inspectTimeoutPage
            ? {
                url: URL,
                pageTitle: "Just a moment...",
                heading: "Checking your browser",
                readyState: "complete",
                tableCount: 0,
                buttons: ["Verify"],
              }
            : origEval(fn, ...args)
        );
        return page;
      };
      return ctx;
    };
    return browser;
  };
  const capture = createRaidLogCapture({
    launchBrowser,
    log: { warn: msg => warnings.push(msg), info() {} },
  });

  await assert.rejects(capture(URL), err => err.code === "timeout" && err.stage === "navigation");
  const line = warnings.find(msg => msg.startsWith("[raid-log] timeout_diag "));
  assert.ok(line, `expected timeout_diag log, got: ${warnings.join("\n")}`);
  const payload = JSON.parse(line.slice("[raid-log] timeout_diag ".length));
  assert.equal(payload.id, "S9NbBTM");
  assert.equal(payload.stage, "navigation");
  assert.equal(payload.substage, "damage-click");
  assert.equal(payload.expired, false);
  assert.equal(payload.gotoStatus, 200);
  assert.equal(typeof payload.gotoMs, "number");
  assert.equal(typeof payload.networkIdleMs, "number");
  assert.equal(payload.pageTitle, "Just a moment...");
  assert.equal(payload.heading, "Checking your browser");
  assert.deepEqual(payload.buttons, ["Verify"]);
  assert.match(payload.cause, /Timeout 12000ms exceeded/);
  await capture.close();
});

test("navigation TimeoutError preserves Playwright Call log and records snapshotError when snapshot evaluation fails", async () => {
  const warnings = [];
  const base = fakeBrowser({
    onClick: async (name) => {
      if (name === "Damage") {
        throw Object.assign(
          new Error("locator.click: Timeout 12000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Damage', exact: true })\n  - locator resolved to <button>Damage</button>\n  - <div class=\"overlay\"> intercepts pointer events"),
          { name: "TimeoutError" }
        );
      }
    },
  });
  const launchBrowser = async (options) => {
    const browser = await base.launchBrowser(options);
    const origNewContext = browser.newContext.bind(browser);
    browser.newContext = async (ctxOpts) => {
      const ctx = await origNewContext(ctxOpts);
      const origNewPage = ctx.newPage.bind(ctx);
      ctx.newPage = async () => {
        const page = await origNewPage();
        page.url = () => URL;
        const origEval = page.evaluate.bind(page);
        page.evaluate = async (fn, ...args) => {
          if (fn === inspectTimeoutPage) throw new Error("Execution context was destroyed");
          return origEval(fn, ...args);
        };
        return page;
      };
      return ctx;
    };
    return browser;
  };
  const capture = createRaidLogCapture({
    launchBrowser,
    readMemory: async () => ({ max: "512000000", current: "220000000", inactiveFile: "100000000" }),
    log: { warn: msg => warnings.push(msg), info() {} },
  });

  await assert.rejects(capture(URL), err => err.code === "timeout" && err.stage === "navigation");
  const line = warnings.find(msg => msg.startsWith("[raid-log] timeout_diag "));
  assert.ok(line, `expected timeout_diag log, got: ${warnings.join("\n")}`);
  const payload = JSON.parse(line.slice("[raid-log] timeout_diag ".length));
  assert.equal(payload.pageUrl, URL);
  assert.match(payload.snapshotError, /Execution context was destroyed/);
  assert.match(payload.callLog, /waiting for getByRole\('button', \{ name: 'Damage', exact: true \}\)/);
  assert.match(payload.callLog, /intercepts pointer events/);
  assert.equal(payload.memory?.current, "220000000");
  await capture.close();
});
