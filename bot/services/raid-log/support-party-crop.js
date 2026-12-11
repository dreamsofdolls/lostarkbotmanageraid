/**
 * services/raid-log/support-party-crop.js
 * Crops a lostark.bible Party Buffs view down to the single party containing
 * one target support and only that support's own buff columns (preserving
 * class damage bars and restoring inline DOM styles on exit).
 */

"use strict";

const { normalizeName } = require("../../utils/raid/common/shared");

const TOOLTIP_SELECTOR = '[role="tooltip"], .tippy-box, [data-bits-tooltip-content], [data-floating-ui-portal]';
const TOOLTIP_WAIT_MS = 600;
const HOVER_TIMEOUT_MS = 2000;
const FIRST_BUFF_TH_INDEX = 3;
const FALLBACK_MAX_TH_INDEX = 10;

async function waitForTooltipEmpty(page) {
  try {
    await page.waitForFunction(
      (selector) => Array.from(document.querySelectorAll(selector)).every((el) => !(el.innerText ?? el.textContent ?? "").trim()),
      TOOLTIP_SELECTOR,
      { timeout: TOOLTIP_WAIT_MS }
    );
  } catch (err) {
    if (err?.name !== "TimeoutError") throw err;
  }
}

async function waitForTooltipText(page) {
  try {
    await page.waitForFunction(
      (selector) => Array.from(document.querySelectorAll(selector)).some((el) => (el.innerText ?? el.textContent ?? "").trim().length > 0),
      TOOLTIP_SELECTOR,
      { timeout: TOOLTIP_WAIT_MS }
    );
  } catch (err) {
    if (err?.name !== "TimeoutError") throw err;
  }
  return page.evaluate(
    (selector) => Array.from(document.querySelectorAll(selector))
      .map((el) => (el.innerText ?? el.textContent ?? "").trim())
      .filter(Boolean)
      .join("\n"),
    TOOLTIP_SELECTOR
  );
}

/**
 * Determine the first non-support header index from per-column tooltip lines.
 * Pure helper exported for unit tests.
 * @param {string[]} columnTooltips - tooltip texts for th indices 3, 4, ...
 * @param {string} className - support class name (e.g. "Valkyrie", "Bard")
 * @param {number} thCount - total th count on the party table
 * @returns {number} exclusive cutoff th index
 */
function resolveSupportColumnCutoff(columnTooltips, className, thCount) {
  const prefix = `${String(className || "").trim().toLowerCase()}:`;
  if (!prefix || prefix === ":") return Math.min(thCount, FALLBACK_MAX_TH_INDEX);
  let cutoff = thCount;
  for (let offset = 0; offset < columnTooltips.length; offset += 1) {
    const tip = String(columnTooltips[offset] || "");
    const lines = tip.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
    const belongsToSupport = lines.some((line) => line.startsWith(prefix));
    if (!belongsToSupport) {
      cutoff = FIRST_BUFF_TH_INDEX + offset;
      break;
    }
  }
  return cutoff <= FIRST_BUFF_TH_INDEX ? Math.min(thCount, FALLBACK_MAX_TH_INDEX) : Math.min(thCount, cutoff);
}

/**
 * Runs in the page. Marks the visible Party table containing `targetKey` and
 * returns its support class alt text and header column count.
 * @param {string} targetKey - NFC-normalized lowercase support name
 * @returns {{ className: string, thCount: number } | null}
 */
function markSupportPartyTable(targetKey) {
  for (const stale of document.querySelectorAll('table[data-focus-crop-target="1"]')) {
    stale.removeAttribute("data-focus-crop-target");
  }
  const tables = Array.from(document.querySelectorAll("table"))
    .filter((t) => t.getBoundingClientRect().height > 0 && /^Party\s+\d+/.test((t.innerText ?? t.textContent ?? "").trim()));
  for (const table of tables) {
    for (const row of Array.from(table.querySelectorAll("tbody tr"))) {
      const nameEl = row.cells[1]?.querySelector(".truncate") || row.cells[1];
      const rawLabel = (nameEl?.innerText ?? nameEl?.textContent ?? "").trim();
      const stripped = rawLabel.replace(/^\d+(?:\.\d+)?\s+/, "").normalize("NFC").trim().toLowerCase();
      if (stripped === targetKey) {
        table.setAttribute("data-focus-crop-target", "1");
        const className = row.querySelector('img[src*="/classes/"]')?.alt || "";
        const thCount = table.querySelectorAll("thead th").length;
        return { className, thCount };
      }
    }
  }
  return null;
}

/**
 * Runs in the page. Collapses non-support columns and the flexible spacer on
 * the marked Party table while keeping row damage-bar cells visible.
 * @param {number} cutoff - exclusive thead th index to hide from
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
function applySupportPartyCrop(cutoff) {
  const table = document.querySelector('table[data-focus-crop-target="1"]');
  if (!table) return null;

  table.dataset.origWidth = table.style.width;
  table.style.width = "max-content";

  const headRow = table.querySelector("thead tr");
  const headCells = Array.from(headRow?.children || []);
  const firstBodyRow = table.querySelector("tbody tr");
  const bodyOffset = (firstBodyRow?.cells?.[1]?.colSpan || 1) - 1;

  if (headCells[2]) {
    headCells[2].dataset.origClass = headCells[2].className;
    headCells[2].dataset.origStyleWidth = headCells[2].style.width;
    headCells[2].className = "";
    headCells[2].style.width = "16px";
  }
  for (let c = cutoff; c < headCells.length; c += 1) {
    headCells[c].dataset.origDisplay = headCells[c].style.display;
    headCells[c].style.display = "none";
  }

  const expectedDataCols = headCells.length - bodyOffset;
  const bodyCutoff = cutoff - bodyOffset;
  for (const row of Array.from(table.querySelectorAll("tbody tr"))) {
    const cells = Array.from(row.children);
    if (cells[1]) {
      cells[1].dataset.origPadRight = cells[1].style.paddingRight;
      cells[1].style.paddingRight = "14px";
    }
    const hasTrailingBar = cells.length > expectedDataCols;
    const hideLimit = hasTrailingBar ? cells.length - 1 : cells.length;
    for (let c = bodyCutoff; c < hideLimit; c += 1) {
      cells[c].dataset.origDisplay = cells[c].style.display;
      cells[c].style.display = "none";
    }
  }

  const rect = table.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const offsetX = typeof scrollX === "number" ? scrollX : 0;
  const offsetY = typeof scrollY === "number" ? scrollY : 0;
  return {
    x: Math.max(0, Math.floor(rect.left + offsetX)),
    y: Math.max(0, Math.floor(rect.top + offsetY)),
    width: Math.ceil(rect.width),
    height: Math.ceil(rect.height),
  };
}

/**
 * Runs in the page. Restores every inline style mutated by `applySupportPartyCrop`
 * and removes the temporary target attribute so warm pages remain pristine.
 */
function restoreSupportPartyCrop() {
  const table = document.querySelector('table[data-focus-crop-target="1"]');
  if (!table) return;
  if ("origWidth" in table.dataset) {
    table.style.width = table.dataset.origWidth;
    delete table.dataset.origWidth;
  }
  for (const el of table.querySelectorAll("th, td")) {
    if ("origClass" in el.dataset) {
      el.className = el.dataset.origClass;
      el.style.width = el.dataset.origStyleWidth || "";
      delete el.dataset.origClass;
      delete el.dataset.origStyleWidth;
    }
    if ("origDisplay" in el.dataset) {
      el.style.display = el.dataset.origDisplay;
      delete el.dataset.origDisplay;
    }
    if ("origPadRight" in el.dataset) {
      el.style.paddingRight = el.dataset.origPadRight;
      delete el.dataset.origPadRight;
    }
  }
  table.removeAttribute("data-focus-crop-target");
}

async function collectSupportTooltips(page, { thCount, className, signal }) {
  if (!className) return [];
  const partyTable = page.locator('table[data-focus-crop-target="1"]');
  const ths = partyTable.locator("thead th");
  const prefix = `${className.toLowerCase()}:`;
  const tooltips = [];

  for (let thIdx = FIRST_BUFF_TH_INDEX; thIdx < thCount; thIdx += 1) {
    signal?.throwIfAborted();
    const firstImg = ths.nth(thIdx).locator("img").first();
    if ((await firstImg.count()) === 0) {
      tooltips.push("");
      break;
    }
    await page.mouse.move(0, 0);
    await waitForTooltipEmpty(page);
    try {
      await firstImg.hover({ timeout: HOVER_TIMEOUT_MS });
    } catch (err) {
      if (err?.name !== "TimeoutError") throw err;
      tooltips.push("");
      break;
    }
    const tipText = await waitForTooltipText(page);
    tooltips.push(tipText);
    const lines = tipText.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
    if (!lines.some((line) => line.startsWith(prefix))) break;
  }

  await page.mouse.move(0, 0);
  await waitForTooltipEmpty(page);
  return tooltips;
}

/**
 * Capture a tightly cropped PNG of the single party containing `supportName`,
 * hiding non-support buff columns and collapsing the flexible spacer while
 * preserving row damage bars. Returns null when the support is not located so
 * callers can fall back to the full team view cleanly.
 * @param {import("playwright").Page} page
 * @param {string} supportName
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ buffer: Buffer, clip: { x: number, y: number, width: number, height: number } } | null>}
 */
async function captureFocusedSupportParty(page, supportName, { signal } = {}) {
  const targetKey = normalizeName(supportName).normalize("NFC");
  if (!targetKey) return null;

  const found = await page.evaluate(markSupportPartyTable, targetKey);
  if (!found) return null;

  let tryFailed = false;
  try {
    const { className, thCount } = found;
    if (thCount <= FIRST_BUFF_TH_INDEX) return null;

    const tooltips = await collectSupportTooltips(page, { thCount, className, signal });
    const stopThIndex = resolveSupportColumnCutoff(tooltips, className, thCount);
    const clip = await page.evaluate(applySupportPartyCrop, stopThIndex);
    if (!clip) return null;

    signal?.throwIfAborted();
    // applySupportPartyCrop returns document coordinates (+ scrollX / + scrollY),
    // so fullPage: true is required to avoid viewport-relative clipping.
    const buffer = await page.screenshot({
      clip,
      fullPage: true,
      type: "png",
      scale: "css",
      animations: "disabled",
    });
    return { buffer, clip };
  } catch (err) {
    tryFailed = true;
    throw err;
  } finally {
    const closed = typeof page.isClosed === "function" && page.isClosed();
    if (!closed && !signal?.aborted) {
      try {
        await page.evaluate(restoreSupportPartyCrop);
      } catch (err) {
        const closedAfter = typeof page.isClosed === "function" && page.isClosed();
        if (!closedAfter && !tryFailed) throw err;
      }
    }
  }
}

module.exports = {
  resolveSupportColumnCutoff,
  captureFocusedSupportParty,
};
