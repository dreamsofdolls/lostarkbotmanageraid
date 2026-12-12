"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCanvas } = require("@napi-rs/canvas");
const { JSDOM } = require("jsdom");

const {
  stitchGateBuffImages,
  createProposalEvidenceCapturer,
  hasEnoughMemoryForAutoCapture,
} = require("../bot/services/support-whitelist/evidence-capture");
const {
  resolveSupportColumnCutoff,
  captureFocusedSupportParty,
} = require("../bot/services/raid-log/support-party-crop");
const {
  createSupportWhitelistForwarder,
} = require("../bot/services/support-whitelist/forwarder");
const {
  createPublicSupportWhitelistRunner,
} = require("../bot/services/support-whitelist/public-runner");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeSolidPng(width, height, color) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer("image/png");
}

test("stitchGateBuffImages combines G1 and G2 Party Buffs PNGs vertically into one valid PNG", async () => {
  const g1 = makeSolidPng(640, 200, "#1f2937");
  const g2 = makeSolidPng(680, 220, "#111827");

  const stitched = await stitchGateBuffImages(
    [
      { gate: "G1", buffer: g1 },
      { gate: "G2", buffer: g2 },
    ],
    { raid: "Belgardin Hard", supportName: "Protectionavi" }
  );

  assert.ok(Buffer.isBuffer(stitched));
  assert.ok(stitched.subarray(0, 8).equals(PNG_SIGNATURE), "output starts with PNG signature");
  // Width and height live in IHDR bytes 16..24.
  const outWidth = stitched.readUInt32BE(16);
  const outHeight = stitched.readUInt32BE(20);
  assert.ok(outWidth >= 680, `expected width >= 680, got ${outWidth}`);
  assert.ok(outHeight > 420, `expected combined height > 420, got ${outHeight}`);
});

test("hasEnoughMemoryForAutoCapture rejects tight container headroom and allows roomy or unavailable cgroups", () => {
  const MiB = 1024 * 1024;
  assert.equal(hasEnoughMemoryForAutoCapture({ max: String(512 * MiB), current: String(380 * MiB) }), false);
  assert.equal(hasEnoughMemoryForAutoCapture({ max: String(512 * MiB), current: String(250 * MiB) }), true);
  assert.equal(hasEnoughMemoryForAutoCapture({
    max: String(512 * MiB),
    current: String(410 * MiB),
    inactiveFile: String(290 * MiB),
  }), true);
  assert.equal(hasEnoughMemoryForAutoCapture({
    max: String(512 * MiB),
    current: String(410 * MiB),
    inactiveFile: String(20 * MiB),
  }), false);
  assert.equal(hasEnoughMemoryForAutoCapture({}), true);
});

test("capturer skips cleanly without invoking Playwright when memory headroom is low", async () => {
  let captureCalled = false;
  let uploadCalled = false;
  const capturer = createProposalEvidenceCapturer({
    captureRaidLog: async () => {
      captureCalled = true;
      return { images: [{ buffer: makeSolidPng(100, 100, "#000") }] };
    },
    uploadProposalEvidence: async () => {
      uploadCalled = true;
      return { uploaded: true };
    },
    readMemory: async () => ({
      max: String(512 * 1024 * 1024),
      current: String(400 * 1024 * 1024),
    }),
    log: { log() {}, warn() {} },
  });

  const outcome = await capturer({
    requestId: "11111111-1111-4111-8111-111111111111",
    supportName: "Protectionavi",
    raid: "Belgardin Hard",
    gates: [
      { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
      { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
    ],
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "low_memory");
  assert.equal(captureCalled, false);
  assert.equal(uploadCalled, false);
});

test("capturer captures G1 and G2 Party Buffs sequentially, stitches them, and uploads PNG", async () => {
  const captureCalls = [];
  const uploads = [];
  const capturer = createProposalEvidenceCapturer({
    captureRaidLog: async (url, options) => {
      captureCalls.push({ url, options });
      return { images: [{ buffer: makeSolidPng(400, 120, "#27272a") }] };
    },
    uploadProposalEvidence: async ({ requestId, buffer }) => {
      uploads.push({ requestId, size: buffer.length, isPng: buffer.subarray(0, 8).equals(PNG_SIGNATURE) });
      return { uploaded: true, status: "attached" };
    },
    readMemory: async () => ({
      max: String(1024 * 1024 * 1024),
      current: String(300 * 1024 * 1024),
    }),
    log: { log() {}, warn() {} },
  });

  const outcome = await capturer({
    requestId: "11111111-1111-4111-8111-111111111111",
    supportName: "Protectionavi",
    raid: "Belgardin Hard",
    gates: [
      { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
      { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
    ],
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.capturedGates, 2);
  assert.deepEqual(
    captureCalls.map((call) => [call.url, call.options.view, call.options.tab, call.options.supportName, call.options.useCache]),
    [
      ["https://lostark.bible/logs/g1", "team", "party_buffs", "Protectionavi", false],
      ["https://lostark.bible/logs/g2", "team", "party_buffs", "Protectionavi", false],
    ]
  );
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].requestId, "11111111-1111-4111-8111-111111111111");
  assert.equal(uploads[0].isPng, true);
});

test("capturer forwards remaining totalBudgetMs as timeoutMs to captureRaidLog on each gate", async () => {
  let clock = 10_000;
  const timeouts = [];
  const capturer = createProposalEvidenceCapturer({
    totalBudgetMs: 60_000,
    nowFn: () => clock,
    captureRaidLog: async (_url, options) => {
      timeouts.push(options.timeoutMs);
      clock += 42_000;
      return { images: [{ buffer: makeSolidPng(300, 100, "#27272a") }] };
    },
    uploadProposalEvidence: async () => ({ uploaded: true, status: "attached" }),
    readMemory: async () => ({}),
    log: { log() {}, warn() {} },
  });

  const outcome = await capturer({
    requestId: "44444444-4444-4444-8444-444444444444",
    supportName: "BudgetSup",
    raid: "Belgardin Hard",
    gates: [
      { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
      { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
    ],
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(timeouts, [60_000, 18_000]);
});

test("capturer aborts immediately on HTTP 429 and uploads partial gate when one gate times out", async () => {
  const rateCalls = [];
  const rateCapturer = createProposalEvidenceCapturer({
    captureRaidLog: async (url) => {
      rateCalls.push(url);
      const err = new Error("rate limited");
      err.status = 429;
      throw err;
    },
    uploadProposalEvidence: async () => assert.fail("must not upload when zero gates captured"),
    readMemory: async () => ({}),
    log: { log() {}, warn() {} },
  });

  const rateOutcome = await rateCapturer({
    requestId: "22222222-2222-4222-8222-222222222222",
    supportName: "SupRate",
    raid: "Belgardin Hard",
    gates: [
      { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
      { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
    ],
  });
  assert.equal(rateOutcome.ok, false);
  assert.equal(rateOutcome.reason, "rate_limited");
  assert.deepEqual(rateCalls, ["https://lostark.bible/logs/g1"]);

  const partialUploads = [];
  const partialWarnings = [];
  const partialCapturer = createProposalEvidenceCapturer({
    captureRaidLog: async (url) => {
      if (url.endsWith("/g2")) {
        const err = new Error("Raid log: timeout");
        err.stage = "navigation";
        err.cause = new Error("page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating");
        throw err;
      }
      return { images: [{ buffer: makeSolidPng(300, 100, "#27272a") }] };
    },
    uploadProposalEvidence: async (args) => {
      partialUploads.push(args);
      return { uploaded: true, status: "attached" };
    },
    readMemory: async () => ({}),
    log: { log() {}, warn: (msg) => partialWarnings.push(msg) },
  });

  const partialOutcome = await partialCapturer({
    requestId: "33333333-3333-4333-8333-333333333333",
    supportName: "SupPartial",
    raid: "Belgardin Hard",
    gates: [
      { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
      { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
    ],
  });
  assert.equal(partialOutcome.ok, true);
  assert.equal(partialOutcome.capturedGates, 1);
  assert.equal(partialUploads.length, 1);
  assert.equal(partialWarnings.length, 1);
  assert.match(partialWarnings[0], /stage=navigation; page\.goto: Timeout 30000ms exceeded\./);
  assert.doesNotMatch(partialWarnings[0], /Call log:/);
});

test("forwarder.uploadProposalEvidence sends authenticated PNG binary body and fails soft on HTTP errors", async () => {
  const requests = [];
  const forwarder = createSupportWhitelistForwarder({
    User: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
    baseUrl: "https://loalogs.example",
    secret: "super-secret-bridge-token-123456",
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method, headers: init.headers, body: init.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, status: "attached" }),
      };
    },
    log: { log() {}, warn() {} },
  });

  const png = makeSolidPng(50, 50, "#000");
  const ok = await forwarder.uploadProposalEvidence({
    requestId: "11111111-1111-4111-8111-111111111111",
    buffer: png,
  });
  assert.equal(ok.uploaded, true);
  assert.equal(ok.status, "attached");
  assert.equal(requests[0].url, "https://loalogs.example/internal/whitelist-sup-auto/proposals/11111111-1111-4111-8111-111111111111/evidence");
  assert.equal(requests[0].headers["Content-Type"], "image/png");
  assert.equal(requests[0].headers.Authorization, "Bearer super-secret-bridge-token-123456");
});

test("public runner triggers captureProposalEvidence only when a proposed result carries evidenceCapture and stays fail-soft", async () => {
  const captureArgs = [];
  const runner = createPublicSupportWhitelistRunner({
    forwarder: {
      isConfigured: () => true,
      fetchConfigEnabled: async () => true,
      forwardCandidates: async () => ({
        forwarded: true,
        enabled: true,
        proposedCount: 1,
        skippedGuildMembers: 0,
        results: [
          {
            status: "proposed",
            requestId: "req-cap-1",
            evidenceCapture: {
              requestId: "req-cap-1",
              supportName: "Protectionavi",
              raid: "Belgardin Hard",
              gates: [
                { gate: "G1", logsUrl: "https://lostark.bible/logs/g1" },
                { gate: "G2", logsUrl: "https://lostark.bible/logs/g2" },
              ],
            },
          },
        ],
      }),
    },
    encounterClient: {
      fetchEncounterInfo: async () => ({
        ok: true,
        encounterInfo: {
          isBus: false,
          duplicate: false,
          isWeird: false,
          encounter: {
            difficulty: "Hard",
            currentBossName: "Belgardin",
            encounterDamageStats: {
              misc: {
                raidClear: true,
                partyInfo: { 0: ["DpsOne", "DpsTwo", "DpsThree", "Protectionavi"] },
              },
            },
            entityList: [
              { name: "DpsOne", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100000, hyperAwakeningDamage: 0, debuffedBySupport: 98000, buffedBySupport: 98000, buffedByIdentity: 80000 }, skills: [] },
              { name: "DpsTwo", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100000, hyperAwakeningDamage: 0, debuffedBySupport: 98000, buffedBySupport: 98000, buffedByIdentity: 80000 }, skills: [] },
              { name: "DpsThree", class: "Slayer", spec: "Predator", damageStats: { damageDealt: 100000, hyperAwakeningDamage: 0, debuffedBySupport: 98000, buffedBySupport: 98000, buffedByIdentity: 80000 }, skills: [] },
              { name: "Protectionavi", class: "Paladin", spec: "Blessed Aura", damageStats: { damageDealt: 5000, hyperAwakeningDamage: 0 } },
            ],
          },
        },
      }),
    },
    stateStore: {
      filterUnseenEncounterIds: async (ids) => ids,
      getPublicDailyBudget: async () => ({ remaining: 10, dayKey: "2026-12-10" }),
      recordPublicDailyProposals: async () => {},
      markEncounterSeen: async () => {},
    },
    resolveRaidGate: () => ({ raidKey: "belgardin", gate: "G2" }),
    captureProposalEvidence: async (job) => {
      captureArgs.push(job);
      throw new Error("simulated playwright crash");
    },
    encounterSpacingMs: 0,
    log: { log() {}, warn() {} },
  });

  const res = await runner.handleAutoManageCollected({
    discordId: "user-1",
    weekResetStart: Date.parse("2026-12-09T10:00:00Z"),
    collected: [
      {
        logs: [
          {
            id: "g2enc",
            boss: "Belgardin",
            difficulty: "Hard",
            timestamp: Date.parse("2026-12-10T10:00:00Z"),
            isBus: false,
          },
        ],
      },
    ],
  });

  assert.equal(res.ran, true);
  assert.equal(res.proposed, 1);
  assert.equal(captureArgs.length, 1);
  assert.equal(captureArgs[0].requestId, "req-cap-1");
});

test("resolveSupportColumnCutoff stops at the first non-support column and falls back safely", () => {
  assert.equal(
    resolveSupportColumnCutoff(
      [
        "Valkyrie: Release Light\nTotal: 99%",
        "Valkyrie: Sword of Justice\nTotal: 95%",
        "Valkyrie: Release Light (Identity)\nTotal: 82%",
        "Wardancer: Wind's Whisper\nTotal: 45%",
      ],
      "Valkyrie",
      15
    ),
    6
  );

  assert.equal(
    resolveSupportColumnCutoff(["Bard: Heavenly Tune", "Bard: Sound Shock"], "Bard", 5),
    5
  );

  assert.equal(resolveSupportColumnCutoff([], "", 14), 10);
  assert.equal(resolveSupportColumnCutoff(["", ""], "Paladin", 14), 10);
  assert.equal(resolveSupportColumnCutoff(["", ""], "Paladin", 7), 7);
});

test("captureFocusedSupportParty crops only the target support party, keeps damage bars, and restores DOM styles", async () => {
  const dom = new JSDOM(`<!doctype html><body>
    <table id="p1" style="width: 100%">
      <thead>
        <tr>
          <th>Party 1</th><th></th><th class="w-full" style="width: auto"></th>
          <th><img alt="atk" /></th>
          <th><img alt="brand" /></th>
          <th><img alt="id" /></th>
          <th><img alt="dps-syn" /></th>
          <th><img alt="evo" /></th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><img src="/classes/slayer.png" alt="Slayer" /></td>
          <td colspan="2"><div class="truncate">1751.66 Arteriana</div></td>
          <td>99.9%</td><td>94.6%</td><td>72.6%</td><td>45.6%</td><td>200%</td>
          <td class="damage-bar"></td>
        </tr>
        <tr>
          <td><img src="/classes/valkyrie.png" alt="Valkyrie" /></td>
          <td colspan="2"><div class="truncate">1750 A\u00fcr\u00e9li\u00e0</div></td>
          <td>99.1%</td><td>94.5%</td><td>82.6%</td><td>12%</td><td>200%</td>
          <td class="damage-bar"></td>
        </tr>
      </tbody>
    </table>
    <table id="p2" style="width: 100%">
      <thead>
        <tr>
          <th>Party 2</th><th></th><th class="w-full"></th>
          <th><img alt="atk" /></th><th><img alt="dps" /></th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><img src="/classes/bard.png" alt="Bard" /></td>
          <td colspan="2"><div class="truncate">1740 Rendaenerys</div></td>
          <td>98%</td><td>50%</td>
          <td class="damage-bar"></td>
        </tr>
      </tbody>
    </table>
    <div role="tooltip" id="tip"></div>
  </body>`);

  const { document } = dom.window;
  for (const table of document.querySelectorAll("table")) {
    table.getBoundingClientRect = () => ({ left: 20, top: 40, width: 640, height: 150 });
  }
  const tooltipByAlt = {
    atk: "Valkyrie: Release Light",
    brand: "Valkyrie: Sword of Justice",
    id: "Valkyrie: Identity",
    "dps-syn": "Slayer: Synergy",
    evo: "Evolution: 200%",
  };
  const tipEl = document.getElementById("tip");
  const prevDocument = global.document;
  global.document = document;

  try {
    let observedDuringScreenshot = null;
    const makeFakePage = ({ failScreenshot = false } = {}) => ({
      isClosed: () => false,
      mouse: { move: async () => { tipEl.textContent = ""; } },
      waitForFunction: async () => {},
      evaluate: async (fn, arg) => fn(arg),
      locator: (tableSel) => ({
        locator: (thSel) => ({
          nth: (idx) => ({
            locator: (imgSel) => ({
              first: () => ({
                count: async () => {
                  const th = document.querySelector(tableSel)?.querySelectorAll(thSel)?.[idx];
                  return th?.querySelector(imgSel) ? 1 : 0;
                },
                hover: async () => {
                  const th = document.querySelector(tableSel)?.querySelectorAll(thSel)?.[idx];
                  const alt = th?.querySelector(imgSel)?.getAttribute("alt") || "";
                  tipEl.textContent = tooltipByAlt[alt] || "";
                },
              }),
            }),
          }),
        }),
      }),
      screenshot: async ({ clip, fullPage }) => {
        const p1 = document.getElementById("p1");
        const headCells = Array.from(p1.querySelectorAll("thead th"));
        const bodyCells = Array.from(p1.querySelectorAll("tbody tr")[0].children);
        observedDuringScreenshot = {
          clip,
          fullPage,
          tableWidth: p1.style.width,
          spacerWidth: headCells[2].style.width,
          spacerClass: headCells[2].className,
          headDisplays: headCells.map((cell) => cell.style.display),
          bodyDisplays: bodyCells.map((cell) => cell.style.display),
          namePadRight: bodyCells[1].style.paddingRight,
        };
        if (failScreenshot) throw new Error("screenshot_boom");
        return makeSolidPng(clip.width, clip.height, "#09090b");
      },
    });

    // Pass NFD-decomposed support name to verify NFC normalization matches the DOM.
    const nfdName = "A\u00fcr\u00e9li\u00e0".normalize("NFD");
    const focused = await captureFocusedSupportParty(makeFakePage(), nfdName);
    assert.ok(focused);
    assert.deepEqual(focused.clip, { x: 20, y: 40, width: 640, height: 150 });
    assert.equal(observedDuringScreenshot.fullPage, true);
    assert.equal(observedDuringScreenshot.tableWidth, "max-content");
    assert.equal(observedDuringScreenshot.spacerWidth, "16px");
    assert.equal(observedDuringScreenshot.spacerClass, "");
    assert.equal(observedDuringScreenshot.namePadRight, "14px");
    // Columns 0..5 stay visible; non-support columns 6..7 are hidden.
    assert.deepEqual(observedDuringScreenshot.headDisplays, ["", "", "", "", "", "", "none", "none"]);
    // Body offset=1 (colspan=2): td[0..4] visible, td[5..6] hidden, trailing damage-bar td[7] stays visible!
    assert.deepEqual(observedDuringScreenshot.bodyDisplays, ["", "", "", "", "", "none", "none", ""]);

    // Verify all inline styles and the temporary marker were restored cleanly.
    const p1 = document.getElementById("p1");
    assert.equal(p1.hasAttribute("data-focus-crop-target"), false);
    assert.equal(p1.style.width, "100%");
    assert.equal(p1.querySelectorAll("thead th")[2].className, "w-full");
    assert.equal(p1.querySelectorAll("thead th")[6].style.display, "");
    assert.equal(p1.querySelectorAll("tbody tr")[0].children[5].style.display, "");
    assert.equal(p1.querySelectorAll("tbody tr")[0].children[1].style.paddingRight, "");

    // Verify DOM restoration even when screenshot throws.
    await assert.rejects(() => captureFocusedSupportParty(makeFakePage({ failScreenshot: true }), nfdName), /screenshot_boom/);
    assert.equal(p1.hasAttribute("data-focus-crop-target"), false);
    assert.equal(p1.style.width, "100%");
    assert.equal(p1.querySelectorAll("thead th")[6].style.display, "");

    // A restore failure must not mask the original screenshot error.
    let restoreAttempts = 0;
    const pageWithBrokenRestore = makeFakePage({ failScreenshot: true });
    const origEval = pageWithBrokenRestore.evaluate;
    pageWithBrokenRestore.evaluate = async (fn, arg) => {
      if (fn.name === "restoreSupportPartyCrop") {
        restoreAttempts += 1;
        throw new Error("restore_boom");
      }
      return origEval(fn, arg);
    };
    await assert.rejects(() => captureFocusedSupportParty(pageWithBrokenRestore, nfdName), /screenshot_boom/);
    assert.equal(restoreAttempts, 1);
    // Clean up DOM state after the simulated failed restore.
    await origEval((() => {
      const table = document.querySelector("table[data-focus-crop-target]");
      if (table) {
        table.removeAttribute("data-focus-crop-target");
        table.style.width = "100%";
        for (const el of table.querySelectorAll("th, td")) el.style.display = "";
      }
    }));

    // Missing support falls back cleanly to null without mutating the DOM.
    const missing = await captureFocusedSupportParty(makeFakePage(), "NotInThisRaid");
    assert.equal(missing, null);
  } finally {
    global.document = prevDocument;
  }
});
