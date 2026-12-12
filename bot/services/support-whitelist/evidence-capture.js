/**
 * services/support-whitelist/evidence-capture.js
 * Opt-in, fail-soft Playwright capture of Party Buffs tables for qualifying
 * public auto-whitelist proposals (G1 + G2 stitched vertically into one PNG).
 * Shares the existing raid-log Playwright queue and enforces a strict memory
 * headroom guard so background captures never starve /raid-log or OOM Railway.
 */

"use strict";

const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { readCaptureMemory, getWorkingSetBytes, shouldReleaseBrowser } = require("../raid-log/memory");

const DEFAULT_MEMORY_RESERVE_BYTES = 192 * 1024 * 1024;
const DEFAULT_TOTAL_BUDGET_MS = 60_000;
const DEFAULT_MAX_GATES = 4;
const MAX_STITCHED_PNG_BYTES = 5 * 1024 * 1024;
const CANVAS_PADDING = 12;
const HEADER_HEIGHT = 32;
const SECTION_GAP = 12;

/**
 * Check whether container cgroup memory leaves enough headroom for an optional
 * background Playwright capture. Missing cgroup metrics (e.g. Windows dev) do
 * not block; low cgroup headroom always skips cleanly.
 * @param {{ max?: string, current?: string }} memory
 * @param {number} [reserveBytes]
 * @returns {boolean}
 */
function hasEnoughMemoryForAutoCapture(memory, reserveBytes = DEFAULT_MEMORY_RESERVE_BYTES) {
  if (!memory || typeof memory !== "object") return true;
  if (shouldReleaseBrowser(memory)) return false;
  const limit = Number(memory.max);
  const workingSet = getWorkingSetBytes(memory);
  if (!Number.isFinite(limit) || limit <= 0 || workingSet === null) {
    return true;
  }
  return limit - workingSet >= reserveBytes;
}

function isRateLimitError(error) {
  return error?.status === 429
    || error?.code === "rate_limited"
    || /\b429\b|rate.?limit/i.test(String(error?.message || ""));
}

function describeCaptureFailure(error) {
  const details = [
    error?.stage && `stage=${error.stage}`,
    error?.cause?.message && String(error.cause.message).split("\n")[0],
  ].filter(Boolean);
  return details.length ? ` (${details.join("; ")})` : "";
}

/**
 * Stack captured per-gate Party Buffs PNG buffers vertically into one dark-themed
 * PNG with a crisp gate header above each table.
 * @param {Array<{ gate: string, buffer: Buffer }>} capturedGates
 * @param {{ raid?: string, supportName?: string, loadImageFn?: Function, createCanvasFn?: Function }} [options]
 * @returns {Promise<Buffer>}
 */
async function stitchGateBuffImages(
  capturedGates,
  {
    raid = "",
    supportName = "",
    loadImageFn = loadImage,
    createCanvasFn = createCanvas,
  } = {}
) {
  if (!Array.isArray(capturedGates) || capturedGates.length === 0) {
    throw new Error("capturedGates must be a non-empty array");
  }

  const decoded = [];
  for (const item of capturedGates) {
    const img = await loadImageFn(item.buffer);
    decoded.push({
      gate: String(item.gate || "").trim(),
      img,
      width: Math.max(1, Math.round(img.width)),
      height: Math.max(1, Math.round(img.height)),
    });
  }

  const maxImgWidth = Math.max(...decoded.map((entry) => entry.width));
  const canvasWidth = maxImgWidth + CANVAS_PADDING * 2;
  const sectionsHeight = decoded.reduce(
    (sum, entry) => sum + HEADER_HEIGHT + entry.height,
    0
  );
  const gapsHeight = Math.max(0, decoded.length - 1) * SECTION_GAP;
  const canvasHeight = CANVAS_PADDING * 2 + sectionsHeight + gapsHeight;

  const canvas = createCanvasFn(canvasWidth, canvasHeight);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#09090b";
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  let y = CANVAS_PADDING;
  const raidSuffix = raid ? ` · ${raid}` : "";
  const supportSuffix = supportName ? ` · ${supportName}` : "";

  for (const entry of decoded) {
    ctx.fillStyle = "#18181b";
    ctx.fillRect(CANVAS_PADDING, y, maxImgWidth, HEADER_HEIGHT);
    ctx.fillStyle = "#27272a";
    ctx.fillRect(CANVAS_PADDING, y + HEADER_HEIGHT - 1, maxImgWidth, 1);

    ctx.fillStyle = "#f4f4f5";
    ctx.font = "bold 15px sans-serif";
    ctx.textBaseline = "middle";
    const heading = `${entry.gate || "Gate"}${raidSuffix}${supportSuffix}`;
    ctx.fillText(heading, CANVAS_PADDING + 12, y + HEADER_HEIGHT / 2);

    y += HEADER_HEIGHT;
    const x = CANVAS_PADDING + Math.floor((maxImgWidth - entry.width) / 2);
    ctx.drawImage(entry.img, x, y, entry.width, entry.height);
    y += entry.height + SECTION_GAP;
  }

  const output = canvas.toBuffer("image/png");
  if (output.length > MAX_STITCHED_PNG_BYTES) {
    throw new Error(`stitched evidence PNG exceeds ${MAX_STITCHED_PNG_BYTES} bytes (${output.length})`);
  }
  return output;
}

/**
 * Create the fail-soft post-proposal buff screenshot capturer.
 * @param {object} deps
 * @param {Function} deps.captureRaidLog - shared raid-log Playwright capture function
 * @param {Function} deps.uploadProposalEvidence - forwarder PNG upload helper
 * @param {Function} [deps.readMemory] - cgroup memory reader
 * @param {Function} [deps.stitchImages] - vertical PNG stitcher
 * @param {number} [deps.memoryReserveBytes]
 * @param {number} [deps.totalBudgetMs]
 * @param {number} [deps.maxGates]
 * @param {() => number} [deps.nowFn]
 * @param {Console} [deps.log]
 * @returns {(job: { requestId: string, supportName?: string, raid?: string, gates: Array<{ gate: string, logsUrl: string }> }) => Promise<{ ok: boolean, capturedGates: number, reason?: string }>}
 */
function createProposalEvidenceCapturer({
  captureRaidLog,
  uploadProposalEvidence,
  readMemory = readCaptureMemory,
  stitchImages = stitchGateBuffImages,
  memoryReserveBytes = DEFAULT_MEMORY_RESERVE_BYTES,
  totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
  maxGates = DEFAULT_MAX_GATES,
  nowFn = () => Date.now(),
  log = console,
}) {
  if (typeof captureRaidLog !== "function") {
    throw new Error("[support-whitelist-evidence] captureRaidLog is required");
  }
  if (typeof uploadProposalEvidence !== "function") {
    throw new Error("[support-whitelist-evidence] uploadProposalEvidence is required");
  }

  return async function captureProposalEvidence(job) {
    const requestId = String(job?.requestId || "").trim();
    const gates = Array.isArray(job?.gates)
      ? job.gates
          .filter((entry) => entry && typeof entry.logsUrl === "string" && entry.logsUrl.trim())
          .slice(0, maxGates)
      : [];
    if (!requestId || gates.length === 0) {
      return { ok: false, capturedGates: 0, reason: "no_gates" };
    }

    try {
      const mem = await Promise.resolve(readMemory()).catch(() => ({}));
      if (!hasEnoughMemoryForAutoCapture(mem, memoryReserveBytes)) {
        const workingSet = getWorkingSetBytes(mem);
        log?.warn?.(
          `[support-whitelist-evidence] skipping capture for ${requestId}: low memory headroom (workingSet=${workingSet ?? mem.current} current=${mem.current} inactiveFile=${mem.inactiveFile ?? "n/a"} max=${mem.max})`
        );
        return { ok: false, capturedGates: 0, reason: "low_memory" };
      }

      const deadline = nowFn() + totalBudgetMs;
      const captured = [];
      for (const entry of gates) {
        if (nowFn() >= deadline) {
          log?.warn?.(`[support-whitelist-evidence] capture budget exhausted before ${entry.gate} for ${requestId}`);
          break;
        }
        try {
          const remainingMs = Math.max(1, deadline - nowFn());
          const result = await captureRaidLog(entry.logsUrl.trim(), {
            view: "team",
            tab: "party_buffs",
            bracketed: true,
            supportName: job.supportName || "",
            useCache: false,
            timeoutMs: remainingMs,
          });
          const buffer = result?.images?.[0]?.buffer;
          if (Buffer.isBuffer(buffer) && buffer.length > 0) {
            captured.push({ gate: entry.gate, buffer });
          }
        } catch (err) {
          if (isRateLimitError(err)) {
            log?.warn?.(`[support-whitelist-evidence] aborting capture on rate limit for ${requestId}`);
            return { ok: false, capturedGates: captured.length, reason: "rate_limited" };
          }
          log?.warn?.(
            `[support-whitelist-evidence] gate ${entry.gate} capture failed for ${requestId} (non-fatal): ${err?.message || err}${describeCaptureFailure(err)}`
          );
        }
      }

      if (captured.length === 0) {
        return { ok: false, capturedGates: 0, reason: "capture_failed" };
      }

      const stitched = await stitchImages(captured, {
        raid: job.raid || "",
        supportName: job.supportName || "",
      });
      const upload = await uploadProposalEvidence({ requestId, buffer: stitched });
      if (!upload?.uploaded) {
        log?.warn?.(
          `[support-whitelist-evidence] upload failed for ${requestId}: ${upload?.reason || "unknown"}`
        );
        return { ok: false, capturedGates: captured.length, reason: upload?.reason || "upload_failed" };
      }

      log?.log?.(
        `[support-whitelist-evidence] uploaded ${captured.length}/${gates.length} gate(s) (${stitched.length} bytes) for ${requestId} status=${upload.status || "ok"}`
      );
      return { ok: true, capturedGates: captured.length, status: upload.status || "attached" };
    } catch (err) {
      log?.warn?.(
        `[support-whitelist-evidence] capture pipeline failed for ${requestId} (non-fatal): ${err?.message || err}`
      );
      return { ok: false, capturedGates: 0, reason: "error" };
    }
  };
}

module.exports = {
  hasEnoughMemoryForAutoCapture,
  stitchGateBuffImages,
  createProposalEvidenceCapturer,
};
