"use strict";

const { randomUUID } = require("node:crypto");

const {
  BIBLE_ERROR_KIND,
  classifyBibleError,
} = require("../../bible/error-kinds");
const {
  getAutoManageEntries,
  hasSuccessfulAutoManageReport,
} = require("../../reports/utils");

const AUTO_MANAGE_DAILY_LEASE_MS = 20 * 60 * 1000;
const AUTO_MANAGE_DAILY_RETRY_DELAYS_MS = Object.freeze([
  30 * 60 * 1000,
  60 * 60 * 1000,
  2 * 60 * 60 * 1000,
]);
const AUTO_MANAGE_DAILY_MAX_ATTEMPTS =
  AUTO_MANAGE_DAILY_RETRY_DELAYS_MS.length + 1;
const AUTO_MANAGE_DAILY_RATE_LIMIT_DELAYS_MS = Object.freeze([
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
]);
const AUTO_MANAGE_DAILY_MAX_RATE_LIMIT_DEFERS =
  AUTO_MANAGE_DAILY_RATE_LIMIT_DELAYS_MS.length;

const AUTO_MANAGE_DAILY_OUTCOME = Object.freeze({
  inFlight: "in-flight",
  success: "success",
  allPrivate: "all-private",
  noActionable: "no-actionable",
  retryScheduled: "retry-scheduled",
  retryExhausted: "retry-exhausted",
  rateLimited: "rate-limited",
  disabled: "disabled",
  noRoster: "no-roster",
});

// A retry later the same day cannot turn a Public Log on or make Bible know
// a character name, so these failures settle the day.
const SETTLED_ERROR_KINDS = new Set([
  BIBLE_ERROR_KIND.publicLogOff,
  BIBLE_ERROR_KIND.notFound,
]);

/**
 * Build the shared scan/atomic-claim filter. The finished day key opens a new
 * run at the VN calendar boundary, while leases and retry deadlines survive it.
 * @param {{targetDayKey: string}} dailyContext
 * @param {number} [nowMs]
 * @returns {object} Mongo eligibility filter.
 */
function buildAutoManageDailyAvailabilityFilter(
  { targetDayKey },
  nowMs = Date.now()
) {
  return {
    lastAutoManageDailyFinishedDayKey: { $ne: targetDayKey },
    $and: [
      {
        $or: [
          { autoManageDailyLeaseUntil: { $exists: false } },
          { autoManageDailyLeaseUntil: null },
          { autoManageDailyLeaseUntil: { $lte: nowMs } },
        ],
      },
      {
        $or: [
          { autoManageDailyNextAttemptAt: { $exists: false } },
          { autoManageDailyNextAttemptAt: null },
          { autoManageDailyNextAttemptAt: { $lte: nowMs } },
        ],
      },
    ],
  };
}

/**
 * @param {object} userDoc - Persisted daily attempt state.
 * @param {string} targetDayKey - VN day whose logs are being checked.
 * @returns {number} Attempt number, bounded independently for each target day.
 */
function getNextAutoManageDailyAttemptCount(userDoc, targetDayKey) {
  if (userDoc?.lastAutoManageDailyAttemptDayKey !== targetDayKey) return 1;
  return Math.max(0, Number(userDoc?.autoManageDailyAttemptCount) || 0) + 1;
}

function buildAutoManageDailyClaimUpdate({
  targetDayKey,
  attemptCount,
  nowMs = Date.now(),
  leaseToken = randomUUID(),
}) {
  return {
    $inc: { __v: 1 },
    $set: {
      lastAutoManageDailyAttemptDayKey: targetDayKey,
      autoManageDailyAttemptCount: attemptCount,
      autoManageDailyNextAttemptAt: null,
      autoManageDailyLeaseDayKey: targetDayKey,
      autoManageDailyLeaseUntil: nowMs + AUTO_MANAGE_DAILY_LEASE_MS,
      autoManageDailyLeaseToken: leaseToken,
      lastAutoManageDailyOutcome: AUTO_MANAGE_DAILY_OUTCOME.inFlight,
    },
  };
}

/** Match the unique attempt token as well as its day/count, which can repeat after reset. */
function ownsAutoManageDailyLease(userDoc, targetDayKey, attemptCount, leaseToken = "") {
  return Boolean(
    userDoc &&
      userDoc.autoManageDailyLeaseDayKey === targetDayKey &&
      Number(userDoc.autoManageDailyAttemptCount) === Number(attemptCount) &&
      String(userDoc.autoManageDailyLeaseToken || "") === leaseToken
  );
}

function clearAutoManageDailyLease(userDoc) {
  userDoc.autoManageDailyLeaseDayKey = "";
  userDoc.autoManageDailyLeaseUntil = null;
  userDoc.autoManageDailyLeaseToken = "";
}

function clearAutoManageDailyRateLimitDefer(userDoc) {
  userDoc.autoManageDailyRateLimitDeferDayKey = "";
  userDoc.autoManageDailyRateLimitDeferCount = 0;
}

/** Reset daily backoff and settlement state, invalidating any worker from before the user's reset. */
function resetAutoManageDailyState(userDoc) {
  clearAutoManageDailyLease(userDoc);
  clearAutoManageDailyRateLimitDefer(userDoc);
  userDoc.lastAutoManageDailyAttemptDayKey = "";
  userDoc.autoManageDailyAttemptCount = 0;
  userDoc.autoManageDailyNextAttemptAt = null;
  userDoc.lastAutoManageDailyFinishedDayKey = "";
  userDoc.lastAutoManageDailyFinishedAt = null;
  userDoc.lastAutoManageDailyOutcome = "";
}

const FINISH_BUCKET_BY_OUTCOME = new Map([
  [AUTO_MANAGE_DAILY_OUTCOME.success, "synced"],
  [AUTO_MANAGE_DAILY_OUTCOME.retryExhausted, "retry-exhausted"],
  [AUTO_MANAGE_DAILY_OUTCOME.rateLimited, "retry-exhausted"],
]);

function finishAutoManageDailyAttempt(userDoc, targetDayKey, outcome, nowMs) {
  const bucket = FINISH_BUCKET_BY_OUTCOME.get(outcome) || "settled";

  userDoc.lastAutoManageDailyFinishedDayKey = targetDayKey;
  userDoc.lastAutoManageDailyFinishedAt = nowMs;
  userDoc.lastAutoManageDailyOutcome = outcome;
  userDoc.autoManageDailyNextAttemptAt = null;
  clearAutoManageDailyLease(userDoc);
  clearAutoManageDailyRateLimitDefer(userDoc);
  return {
    bucket,
    outcome,
    nextAttemptAt: null,
  };
}

function scheduleAutoManageDailyRetry({
  userDoc,
  targetDayKey,
  attemptCount,
  nowMs = Date.now(),
}) {
  if (attemptCount >= AUTO_MANAGE_DAILY_MAX_ATTEMPTS) {
    return finishAutoManageDailyAttempt(
      userDoc,
      targetDayKey,
      AUTO_MANAGE_DAILY_OUTCOME.retryExhausted,
      nowMs
    );
  }

  const retryDelay =
    AUTO_MANAGE_DAILY_RETRY_DELAYS_MS[Math.max(0, attemptCount - 1)];
  const nextAttemptAt = nowMs + retryDelay;
  userDoc.lastAutoManageDailyOutcome =
    AUTO_MANAGE_DAILY_OUTCOME.retryScheduled;
  userDoc.autoManageDailyNextAttemptAt = nextAttemptAt;
  clearAutoManageDailyLease(userDoc);
  return {
    bucket: "retry-scheduled",
    outcome: AUTO_MANAGE_DAILY_OUTCOME.retryScheduled,
    nextAttemptAt,
  };
}

function classifyAutoManageDailyReport(report) {
  const entries = getAutoManageEntries(report);
  if (entries.length === 0) {
    return AUTO_MANAGE_DAILY_OUTCOME.noActionable;
  }
  const errorKinds = entries
    .filter((entry) => entry?.error)
    .map((entry) => classifyBibleError(entry.error));
  if (errorKinds.some((kind) => !SETTLED_ERROR_KINDS.has(kind))) {
    return AUTO_MANAGE_DAILY_OUTCOME.retryScheduled;
  }
  if (hasSuccessfulAutoManageReport(report)) {
    return AUTO_MANAGE_DAILY_OUTCOME.success;
  }
  // Every character failed, each for a reason a retry cannot fix.
  return errorKinds.every((kind) => kind === BIBLE_ERROR_KIND.publicLogOff)
    ? AUTO_MANAGE_DAILY_OUTCOME.allPrivate
    : AUTO_MANAGE_DAILY_OUTCOME.noActionable;
}

/**
 * Settle the daily attempt or schedule its retry from the sync report.
 * @param {object} params
 * @param {object} params.userDoc - the document the report was applied to
 * @param {{perChar: object[]}} params.report - applyAutoManageCollected report
 * @param {string} params.targetDayKey
 * @param {number} params.attemptCount
 * @param {number} [params.nowMs]
 * @returns {{bucket: string, outcome: string, nextAttemptAt: number|null}}
 */
function applyAutoManageDailyReportState({
  userDoc,
  report,
  targetDayKey,
  attemptCount,
  nowMs = Date.now(),
}) {
  const outcome = classifyAutoManageDailyReport(report);
  if (outcome === AUTO_MANAGE_DAILY_OUTCOME.success) {
    return finishAutoManageDailyAttempt(userDoc, targetDayKey, outcome, nowMs);
  }
  if (
    outcome === AUTO_MANAGE_DAILY_OUTCOME.allPrivate ||
    outcome === AUTO_MANAGE_DAILY_OUTCOME.noActionable
  ) {
    return finishAutoManageDailyAttempt(userDoc, targetDayKey, outcome, nowMs);
  }
  return scheduleAutoManageDailyRetry({
    userDoc,
    targetDayKey,
    attemptCount,
    nowMs,
  });
}

/**
 * Hand a claimed attempt back after Bible rate limiting with escalating
 * backoff and a per-day cap. Throttling does not spend a normal retry, but
 * hitting the daily defer cap settles the day as rate-limited so one roster
 * cannot spin every tick all day or block the daily summary.
 * @param {object} userDoc - the leased document
 * @param {number} attemptCount - the attempt number the claim wrote
 * @param {{targetDayKey?: string, nowMs?: number}} [options]
 * @returns {{bucket: string, outcome: string, nextAttemptAt: number|null}}
 */
function deferAutoManageDailyAttempt(
  userDoc,
  attemptCount,
  {
    targetDayKey = userDoc?.autoManageDailyLeaseDayKey ||
      userDoc?.lastAutoManageDailyAttemptDayKey ||
      "",
    nowMs = Date.now(),
  } = {}
) {
  userDoc.autoManageDailyAttemptCount = Math.max(0, attemptCount - 1);
  const previousDefers =
    targetDayKey && userDoc.autoManageDailyRateLimitDeferDayKey === targetDayKey
      ? Math.max(0, Number(userDoc.autoManageDailyRateLimitDeferCount) || 0)
      : 0;

  if (targetDayKey && previousDefers >= AUTO_MANAGE_DAILY_MAX_RATE_LIMIT_DEFERS) {
    return finishAutoManageDailyAttempt(
      userDoc,
      targetDayKey,
      AUTO_MANAGE_DAILY_OUTCOME.rateLimited,
      nowMs
    );
  }

  const delayMs = AUTO_MANAGE_DAILY_RATE_LIMIT_DELAYS_MS[previousDefers];
  const nextAttemptAt = nowMs + delayMs;
  userDoc.autoManageDailyRateLimitDeferDayKey = targetDayKey;
  userDoc.autoManageDailyRateLimitDeferCount = previousDefers + 1;
  userDoc.lastAutoManageDailyOutcome = AUTO_MANAGE_DAILY_OUTCOME.rateLimited;
  userDoc.autoManageDailyNextAttemptAt = nextAttemptAt;
  clearAutoManageDailyLease(userDoc);
  return {
    bucket: "skipped",
    outcome: AUTO_MANAGE_DAILY_OUTCOME.rateLimited,
    nextAttemptAt,
  };
}

function releaseAutoManageDailyLeaseWithoutFinishing(
  userDoc,
  outcome = AUTO_MANAGE_DAILY_OUTCOME.disabled
) {
  userDoc.lastAutoManageDailyOutcome = outcome;
  userDoc.autoManageDailyNextAttemptAt = null;
  clearAutoManageDailyLease(userDoc);
}

module.exports = {
  AUTO_MANAGE_DAILY_LEASE_MS,
  AUTO_MANAGE_DAILY_RETRY_DELAYS_MS,
  AUTO_MANAGE_DAILY_MAX_ATTEMPTS,
  AUTO_MANAGE_DAILY_RATE_LIMIT_DELAYS_MS,
  AUTO_MANAGE_DAILY_MAX_RATE_LIMIT_DEFERS,
  AUTO_MANAGE_DAILY_OUTCOME,
  buildAutoManageDailyAvailabilityFilter,
  getNextAutoManageDailyAttemptCount,
  buildAutoManageDailyClaimUpdate,
  ownsAutoManageDailyLease,
  resetAutoManageDailyState,
  scheduleAutoManageDailyRetry,
  applyAutoManageDailyReportState,
  deferAutoManageDailyAttempt,
  releaseAutoManageDailyLeaseWithoutFinishing,
};
