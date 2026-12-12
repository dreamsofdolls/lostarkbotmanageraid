/**
 * web/js/page/view.js
 * Local Reader page rendering: stage, Sync button, drop prompt, clear count,
 * status line, file line and mode-conflict warning. Reads the shared page
 * state from app.js and sends no requests.
 */

import { t, getRaidLabel, getRaidSpecificModeLabel } from "../core/i18n.js";

const COUNT_UP_MS = 650;
const COUNT_STAGES = new Set(["ready", "syncing", "error"]);
const INTERACTIVE_WELL_STAGES = new Set(["empty", "restore", "problem"]);
const SYNC_ENABLED_STAGES = new Set(["ready", "error"]);
const SYNC_LABEL_RULES = Object.freeze([
  { matches: (stageName) => stageName === "syncing", key: "sync.syncing" },
  { matches: (stageName, page) => stageName === "error" && Boolean(page.pendingJobId), key: "sync.retry" },
]);
// The file time follows the page language, not the browser's, so it matches
// the copy around it. "jp" is not a BCP 47 tag.
const TIME_LOCALES = { vi: "vi-VN", jp: "ja-JP", en: "en-US" };

/**
 * Build the page's rendering functions over its DOM and shared state.
 * @param {object} page - shared page state from app.js
 * @param {object} dom - stage, well, promptFace, promptTitle, promptHint, countEl, syncBtn, statusEl, fileLine, fileMeta, warnEl
 * @param {{ isPreviewIdle: () => boolean }} deps - whether no preview refresh is running
 * @returns {object} updateSyncButton, setStage, syncOwnsStage, setBusy, renderPromptText, showPrompt, showCount, setStatus, clearStatus, renderFileLine, renderConflictWarning, showEmpty, showProblem
 */
export function createPageView(page, dom, { isPreviewIdle }) {
  const { stage, well, promptFace, promptTitle, promptHint, countEl, syncBtn, statusEl, fileLine, fileMeta, warnEl } = dom;

  function reducedMotion() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function updateSyncButton() {
    const current = stage.dataset.stage;
    const labelKey = SYNC_LABEL_RULES.find((rule) => rule.matches(current, page))?.key || "sync.btn";
    syncBtn.textContent = t(labelKey);
    syncBtn.disabled = !SYNC_ENABLED_STAGES.has(current)
      || page.sendInFlight
      || !isPreviewIdle()
      || page.lastRenderedRevision?.writeVersion === 2
      || (!page.pendingJobId && !(page.lastDeltas?.length > 0));
  }

  function setStage(next) {
    if (!COUNT_STAGES.has(stage.dataset.stage) && COUNT_STAGES.has(next)) resetCount();
    stage.dataset.stage = next;
    well.disabled = !INTERACTIVE_WELL_STAGES.has(next);
    updateSyncButton();
  }

  // A Sync click, or a job waiting for its retry, owns the stage. A refresh
  // meanwhile only updates the preview data; the retry applies the stored job
  // and the re-read after it shows anything newer.
  function syncOwnsStage() {
    return page.sendInFlight || page.pendingJobId !== null;
  }

  function setBusy(busy) {
    stage.dataset.busy = busy ? "true" : "false";
  }

  function renderPromptText(titleKey, hintKey) {
    promptTitle.textContent = t(titleKey);
    promptHint.textContent = hintKey ? t(hintKey) : "";
    // Restart the text fade so a swapped prompt reads as a new line.
    promptFace.classList.remove("swap");
    void promptFace.offsetWidth;
    promptFace.classList.add("swap");
  }

  function showPrompt(titleKey, hintKey) {
    page.currentPrompt = { titleKey, hintKey };
    renderPromptText(titleKey, hintKey);
  }

  function resetCount() {
    cancelAnimationFrame(page.countFrame);
    page.shownCount = 0;
    countEl.textContent = "0";
  }

  function showCount(target) {
    cancelAnimationFrame(page.countFrame);
    const from = page.shownCount;
    page.shownCount = target;
    if (from === target || reducedMotion()) {
      countEl.textContent = String(target);
      return;
    }
    const startedAt = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - startedAt) / COUNT_UP_MS);
      const eased = progress === 1 ? 1 : 1 - 2 ** (-10 * progress);
      countEl.textContent = String(Math.round(from + (target - from) * eased));
      if (progress < 1) page.countFrame = requestAnimationFrame(step);
    };
    page.countFrame = requestAnimationFrame(step);
  }

  function setStatus(tone, key, vars) {
    statusEl.hidden = false;
    statusEl.dataset.tone = tone;
    statusEl.textContent = t(key, vars);
  }

  function clearStatus() {
    statusEl.hidden = true;
    statusEl.textContent = "";
    delete statusEl.dataset.tone;
  }

  function renderFileLine(file, live) {
    const time = new Date(file.lastModified)
      .toLocaleTimeString(TIME_LOCALES[window.__artistLang], { hour: "2-digit", minute: "2-digit" });
    fileMeta.textContent = t("file.updated", { time });
    fileLine.dataset.live = live ? "live" : "static";
  }

  function renderConflictWarning(conflicts) {
    if (conflicts.length === 0) {
      warnEl.hidden = true;
      warnEl.textContent = "";
      return;
    }
    const [first] = conflicts;
    let text = t("sync.conflict", {
      char: first.charName,
      raid: getRaidLabel(first.raidKey),
      to: getRaidSpecificModeLabel(first.raidKey, first.modeKey),
      from: getRaidSpecificModeLabel(first.raidKey, first.replacedModeKey),
    });
    if (conflicts.length > 1) text += ` ${t("sync.conflictMore", { n: conflicts.length - 1 })}`;
    warnEl.textContent = text;
    warnEl.hidden = false;
  }

  function showEmpty() {
    setStage("empty");
    showPrompt("well.drop", "well.dropHint");
  }

  function showProblem(problemKey) {
    setStage("problem");
    showPrompt(problemKey, `${problemKey}Hint`);
  }

  return {
    updateSyncButton,
    setStage,
    syncOwnsStage,
    setBusy,
    renderPromptText,
    showPrompt,
    showCount,
    setStatus,
    clearStatus,
    renderFileLine,
    renderConflictWarning,
    showEmpty,
    showProblem,
  };
}
