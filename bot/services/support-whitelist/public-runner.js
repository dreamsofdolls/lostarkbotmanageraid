/**
 * services/support-whitelist/public-runner.js
 * Single-flight, rate-limit-aware Phase 2 runner that piggybacks on Auto Sync
 * (and optional /raid-log) clears to evaluate public `lostark.bible` supports.
 *
 * Enforces all Spec Section 13.5 guards:
 *   1. Cached LoaLogs `/config` enabled check (zero Bible fetches when OFF)
 *   2. Guild-wide MongoDB seen-encounter dedupe (35-day TTL, terminal only)
 *   3. Single-flight per process + max 12 encounters/pass + 1500ms spacing
 *   4. Immediate pass abort on HTTP 429 or HTTP 403/Cloudflare challenge
 *   5. Separate MongoDB-persisted global VN-day pass cap (24/day) and monthly lookback cap (2/month)
 */

"use strict";

const { createPublicEncounterClient } = require("./public-encounter-client");
const { createBibleClient } = require("../auto-manage/bible/client");
const { BIBLE_ERROR_KIND, classifyBibleError } = require("../auto-manage/bible/error-kinds");
const {
  DEFAULT_LOOKBACK_WINDOW_MS,
  selectEligiblePublicEncounterIds,
  selectHistoricalPublicEncounters,
  extractPublicSupportCandidates,
} = require("./public-support-extractor");
const { createPublicSupportStateStore } = require("./public-state-store");
const {
  createSupportWhitelistForwarder,
} = require("./forwarder");
const { createProposalEvidenceCapturer } = require("./evidence-capture");
const { sleep } = require("../../utils/async/sleep");

const DEFAULT_CONFIG_CACHE_TTL_MS = 60_000;
// Raised from 5 to an even 12 (chosen) so a daily pass scans up to 6 G1+G2 pairs without splitting gates.
const DEFAULT_MAX_ENCOUNTERS_PER_PASS = 12;
const DEFAULT_ENCOUNTER_SPACING_MS = 1_500;
const DEFAULT_MAX_EVIDENCE_CAPTURES_PER_PASS = 2;
const DEFAULT_LOOKBACK_MAX_PAGES = 5;

async function runPendingEvidenceCaptures({
  jobs,
  captureProposalEvidence,
  maxCaptures,
  log,
}) {
  if (typeof captureProposalEvidence !== "function" || jobs.length === 0) return;
  for (const job of jobs.slice(0, maxCaptures)) {
    try {
      const outcome = await captureProposalEvidence(job);
      if (outcome?.reason === "rate_limited" || outcome?.reason === "low_memory") break;
    } catch (err) {
      log?.warn?.(
        `[support-whitelist-public] evidence capture failed for ${job.requestId} (non-fatal): ${err?.message || err}`
      );
    }
  }
}

const TERMINAL_FETCH_KINDS = new Set([
  "invalid_id",
  "not_found",
  "oversized",
  "invalid_payload",
]);

const ABORT_PASS_FETCH_KINDS = new Set([
  "rate_limited",
  "blocked_or_non_json",
]);

const REQUIRED_RUNNER_DEPS = Object.freeze([
  { name: "forwarder", valid: (deps) => typeof deps.forwarder?.forwardCandidates === "function" },
  { name: "encounterClient", valid: (deps) => typeof deps.encounterClient?.fetchEncounterInfo === "function" },
  { name: "stateStore", valid: (deps) => typeof deps.stateStore?.filterUnseenEncounterIds === "function" },
  { name: "resolveRaidGate", valid: (deps) => typeof deps.resolveRaidGate === "function" },
]);

/**
 * Create the single-flight Phase 2 public support whitelist runner.
 * @param {object} deps
 * @param {object} deps.forwarder - support-whitelist-forwarder instance
 * @param {object} deps.encounterClient - public-encounter-client instance
 * @param {object} deps.stateStore - public-state-store instance
 * @param {Function} deps.resolveRaidGate - boss -> { raidKey, gate }
 * @param {number} [deps.configCacheTtlMs]
 * @param {number} [deps.maxEncountersPerPass]
 * @param {number} [deps.encounterSpacingMs]
 * @param {Function} [deps.waitFn]
 * @param {() => number} [deps.nowFn]
 * @param {Console} [deps.log]
 * @returns {object}
 */
function createPublicSupportWhitelistRunner(deps) {
  const missing = REQUIRED_RUNNER_DEPS.find((rule) => !rule.valid(deps || {}));
  if (missing) {
    throw new Error(`[public-support-runner] ${missing.name} is required`);
  }

  const {
    forwarder,
    encounterClient,
    stateStore,
    resolveRaidGate,
    configCacheTtlMs = DEFAULT_CONFIG_CACHE_TTL_MS,
    maxEncountersPerPass = DEFAULT_MAX_ENCOUNTERS_PER_PASS,
    encounterSpacingMs = DEFAULT_ENCOUNTER_SPACING_MS,
    captureProposalEvidence = null,
    maxEvidenceCapturesPerPass = DEFAULT_MAX_EVIDENCE_CAPTURES_PER_PASS,
    fetchLookbackLogs = null,
    lookbackWindowMs = DEFAULT_LOOKBACK_WINDOW_MS,
    lookbackMaxPages = DEFAULT_LOOKBACK_MAX_PAGES,
    waitFn = sleep,
    nowFn = () => Date.now(),
    log = console,
  } = deps;

  let runningPromise = null;
  let cachedEnabled = null;
  let cachedEnabledUntil = 0;

  async function isFeatureEnabled() {
    const now = nowFn();
    if (cachedEnabled !== null && now < cachedEnabledUntil) {
      return cachedEnabled;
    }
    const enabled = await forwarder.fetchConfigEnabled();
    if (enabled === null) return false;
    cachedEnabled = enabled;
    cachedEnabledUntil = now + configCacheTtlMs;
    return enabled;
  }

  function logPassSummary({
    outcome,
    eligible = 0,
    unseen = 0,
    batch = 0,
    fetched = null,
    forwarded = 0,
    proposed = 0,
    allGuildMembers = 0,
    skippedGuildMembers = 0,
    noCandidates = 0,
    fetchErrors = 0,
    forwardErrors = 0,
  }) {
    const parts = [
      `[support-whitelist-public] pass outcome=${outcome}`,
      `eligible=${eligible}`,
      `unseen=${unseen}`,
      `batch=${batch}`,
    ];
    if (fetched !== null) {
      parts.push(
        `fetched=${fetched}`,
        `forwarded=${forwarded}`,
        `proposed=${proposed}`,
        `allGuildMembers=${allGuildMembers}`,
        `skippedGuildMembers=${skippedGuildMembers}`,
        `noCandidates=${noCandidates}`
      );
      if (fetchErrors > 0) parts.push(`fetchErrors=${fetchErrors}`);
      if (forwardErrors > 0) parts.push(`forwardErrors=${forwardErrors}`);
    }
    log?.log?.(parts.join(" "));
  }

  async function processSingleEncounter(
    encounterId,
    { weekKey, discordId, clearedAtMs = null, isHistorical = false, maxHistoricalProposals = null }
  ) {
    const fetchOutcome = await encounterClient.fetchEncounterInfo(encounterId);
    if (!fetchOutcome.ok) {
      if (ABORT_PASS_FETCH_KINDS.has(fetchOutcome.kind)) {
        log?.warn?.(
          `[support-whitelist-public] aborting pass on ${fetchOutcome.kind} (${fetchOutcome.message || encounterId})`
        );
        return { outcome: "aborted", proposed: 0, skippedGuildMembers: 0, abortReason: fetchOutcome.kind };
      }
      if (TERMINAL_FETCH_KINDS.has(fetchOutcome.kind)) {
        await stateStore.markEncounterSeen(encounterId, `fetch_${fetchOutcome.kind}`);
      }
      return { outcome: "fetch_error", proposed: 0, skippedGuildMembers: 0, abortReason: "" };
    }

    const extracted = extractPublicSupportCandidates(fetchOutcome.encounterInfo, {
      encounterId,
      resolveRaidGate,
      clearedAtMs,
    });
    if (!extracted.eligible || extracted.candidates.length === 0) {
      await stateStore.markEncounterSeen(
        encounterId,
        extracted.eligible ? "no_candidates" : `ineligible_${extracted.reason || "unknown"}`
      );
      return { outcome: "no_candidates", proposed: 0, skippedGuildMembers: 0, abortReason: "" };
    }

    const budget = isHistorical ? null : await stateStore.getPublicDailyBudget();
    const forwarded = await forwarder.forwardCandidates({
      source: "public",
      weekKey,
      reportedByDiscordId: String(discordId || ""),
      candidates: extracted.candidates,
      ...(isHistorical
        ? { isHistorical: true, maxHistoricalProposals, skipLocalDailyCap: true }
        : { maxProposalsOverride: budget.remaining, skipLocalDailyCap: true }),
    });
    const skippedGuildMembers = Number(forwarded.skippedGuildMembers || 0);

    if (!forwarded.forwarded) {
      if (forwarded.reason === "all_guild_members") {
        await stateStore.markEncounterSeen(encounterId, "all_guild_members");
        return { outcome: "all_guild_members", proposed: 0, skippedGuildMembers, abortReason: "" };
      }
      // Transient LoaLogs network/5xx errors stay unseen so a later pass can retry.
      return { outcome: "forward_error", proposed: 0, skippedGuildMembers, abortReason: "" };
    }

    if (forwarded.enabled === false) {
      cachedEnabled = false;
      cachedEnabledUntil = nowFn() + configCacheTtlMs;
      return { outcome: "feature_disabled", proposed: 0, skippedGuildMembers, abortReason: "feature_disabled" };
    }

    const results = Array.isArray(forwarded.results) ? forwarded.results : [];
    const passProposed = Number.isInteger(forwarded.passProposedCount)
      ? forwarded.passProposedCount
      : Number(forwarded.proposedCount || 0);
    const totalProposed = Number.isInteger(forwarded.totalProposedCount)
      ? forwarded.totalProposedCount
      : passProposed + Number(forwarded.nearProposedCount || 0);

    let proposed = 0;
    if (!isHistorical) {
      if (passProposed > 0) {
        await stateStore.recordPublicDailyProposals(passProposed, budget.dayKey);
      }
      proposed = passProposed;
    } else {
      proposed = totalProposed;
    }

    // Leave deferred encounters unseen so a later pass can re-evaluate them once budget opens.
    const hasDeferred = results.some((entry) => entry?.status === "deferred");
    if (!hasDeferred) {
      await stateStore.markEncounterSeen(encounterId, "forwarded");
    }

    const evidenceJobs = results
      .filter((entry) => entry?.status === "proposed" && entry?.evidenceCapture?.requestId)
      .map((entry) => entry.evidenceCapture);
    return { outcome: "forwarded", proposed, skippedGuildMembers, abortReason: "", evidenceJobs };
  }

  async function runHistoricalLookbackPass({
    discordId,
    weekResetStart,
    currentWeekKey,
    pendingEvidenceJobs,
  }) {
    if (
      !discordId
      || !currentWeekKey
      || typeof fetchLookbackLogs !== "function"
      || typeof stateStore.getMonthlyLookbackBudget !== "function"
      || typeof stateStore.hasCompletedLookbackForWeek !== "function"
    ) {
      return { ran: false, proposed: 0, abortedReason: "" };
    }

    // Check monthly cap and weekly per-member cursor BEFORE any Bible paging.
    const monthly = await stateStore.getMonthlyLookbackBudget();
    if (monthly.remaining <= 0) {
      return { ran: false, reason: "monthly_budget_exhausted", proposed: 0, abortedReason: "" };
    }
    if (await stateStore.hasCompletedLookbackForWeek(discordId, currentWeekKey)) {
      return { ran: false, reason: "lookback_already_done", proposed: 0, abortedReason: "" };
    }

    const nowMs = nowFn();
    const sinceMs = nowMs - lookbackWindowMs;
    let historicalCollected;
    try {
      historicalCollected = await fetchLookbackLogs({
        discordId,
        sinceMs,
        maxPages: lookbackMaxPages,
      });
    } catch (err) {
      const kind = classifyBibleError(err);
      if (kind === BIBLE_ERROR_KIND.rateLimit || kind === BIBLE_ERROR_KIND.blocked) {
        const abortReason = kind === BIBLE_ERROR_KIND.rateLimit ? "rate_limited" : "blocked_or_non_json";
        log?.warn?.(`[support-whitelist-public] aborting lookback on ${abortReason}: ${err?.message || err}`);
        return { ran: true, proposed: 0, abortedReason: abortReason };
      }
      log?.warn?.("[support-whitelist-public] lookback fetch failed (non-fatal):", err?.message || err);
      return { ran: false, proposed: 0, abortedReason: "" };
    }
    const { encounters, encounterTimestamps } = selectHistoricalPublicEncounters(historicalCollected, {
      weekResetStartMs: weekResetStart,
      lookbackWindowMs,
      nowMs,
      resolveRaidGate,
    });

    const unseenSet = new Set(
      await stateStore.filterUnseenEncounterIds(encounters.map((entry) => entry.encounterId))
    );
    const batch = encounters.filter((entry) => unseenSet.has(entry.encounterId)).slice(0, maxEncountersPerPass);

    let monthlyRemaining = monthly.remaining;
    let proposed = 0;
    let abortedReason = "";

    for (let i = 0; i < batch.length; i += 1) {
      if (monthlyRemaining <= 0) break;
      if (i > 0 && encounterSpacingMs > 0) {
        await waitFn(encounterSpacingMs);
      }
      const step = await processSingleEncounter(batch[i].encounterId, {
        weekKey: batch[i].weekKey,
        discordId,
        clearedAtMs: encounterTimestamps?.[batch[i].encounterId] ?? null,
        isHistorical: true,
        maxHistoricalProposals: monthlyRemaining,
      });
      if (step.proposed > 0) {
        await stateStore.recordMonthlyLookbackProposals(step.proposed, monthly.monthKey);
        proposed += step.proposed;
        monthlyRemaining = Math.max(0, monthlyRemaining - step.proposed);
      }
      if (Array.isArray(step.evidenceJobs) && step.evidenceJobs.length > 0) {
        pendingEvidenceJobs.push(...step.evidenceJobs);
      }
      if (step.abortReason) {
        abortedReason = step.abortReason;
        break;
      }
    }

    if (!abortedReason) {
      await stateStore.markLookbackCompletedForWeek(discordId, currentWeekKey);
    }
    return { ran: true, proposed, abortedReason };
  }

  async function executePass({ discordId, weekResetStart, collected }) {
    const { weekKey, encounterIds, encounterTimestamps } = selectEligiblePublicEncounterIds(collected, {
      weekResetStartMs: weekResetStart,
      resolveRaidGate,
    });
    const hasLookback = typeof fetchLookbackLogs === "function";
    if (encounterIds.length === 0 && !hasLookback) {
      return { ran: false, reason: "no_eligible_logs", fetched: 0, proposed: 0 };
    }
    if (!(await isFeatureEnabled())) {
      if (encounterIds.length > 0) {
        logPassSummary({ outcome: "feature_disabled", eligible: encounterIds.length, unseen: 0, batch: 0 });
      }
      return { ran: false, reason: "feature_disabled", fetched: 0, proposed: 0 };
    }

    const unseenIds = encounterIds.length > 0
      ? await stateStore.filterUnseenEncounterIds(encounterIds)
      : [];
    const pendingEvidenceJobs = [];

    if (unseenIds.length === 0) {
      if (encounterIds.length > 0) {
        logPassSummary({ outcome: "all_seen", eligible: encounterIds.length, unseen: 0, batch: 0 });
      }
      if (!hasLookback) {
        return {
          ran: false,
          reason: encounterIds.length > 0 ? "all_seen" : "no_eligible_logs",
          fetched: 0,
          proposed: 0,
        };
      }
      const lookback = await runHistoricalLookbackPass({
        discordId,
        weekResetStart,
        currentWeekKey: weekKey,
        pendingEvidenceJobs,
      });
      if (!lookback.abortedReason) {
        await runPendingEvidenceCaptures({
          jobs: pendingEvidenceJobs,
          captureProposalEvidence,
          maxCaptures: maxEvidenceCapturesPerPass,
          log,
        });
      }
      return {
        ran: lookback.ran,
        reason: lookback.ran ? "lookback_only" : (encounterIds.length > 0 ? "all_seen" : "no_eligible_logs"),
        fetched: 0,
        proposed: lookback.proposed,
        ...(lookback.abortedReason ? { abortedReason: lookback.abortedReason } : {}),
      };
    }

    const batchIds = unseenIds.slice(0, maxEncountersPerPass);
    let fetched = 0;
    let proposed = 0;
    let skippedGuildMembers = 0;
    const outcomeCounts = {
      forwarded: 0,
      all_guild_members: 0,
      no_candidates: 0,
      fetch_error: 0,
      forward_error: 0,
    };
    let abortedReason = "";

    for (let i = 0; i < batchIds.length; i += 1) {
      if (i > 0 && encounterSpacingMs > 0) {
        await waitFn(encounterSpacingMs);
      }
      fetched += 1;
      const step = await processSingleEncounter(batchIds[i], {
        weekKey,
        discordId,
        clearedAtMs: encounterTimestamps?.[batchIds[i]] ?? null,
      });
      proposed += step.proposed;
      skippedGuildMembers += step.skippedGuildMembers || 0;
      if (Array.isArray(step.evidenceJobs) && step.evidenceJobs.length > 0) {
        pendingEvidenceJobs.push(...step.evidenceJobs);
      }
      if (Object.hasOwn(outcomeCounts, step.outcome)) {
        outcomeCounts[step.outcome] += 1;
      }
      if (step.abortReason) {
        abortedReason = step.abortReason;
        break;
      }
    }

    if (!abortedReason && hasLookback) {
      const lookback = await runHistoricalLookbackPass({
        discordId,
        weekResetStart,
        currentWeekKey: weekKey,
        pendingEvidenceJobs,
      });
      proposed += lookback.proposed;
      if (lookback.abortedReason) abortedReason = lookback.abortedReason;
    }

    if (!abortedReason) {
      await runPendingEvidenceCaptures({
        jobs: pendingEvidenceJobs,
        captureProposalEvidence,
        maxCaptures: maxEvidenceCapturesPerPass,
        log,
      });
    }

    logPassSummary({
      outcome: abortedReason ? `aborted(${abortedReason})` : "completed",
      eligible: encounterIds.length,
      unseen: unseenIds.length,
      batch: batchIds.length,
      fetched,
      forwarded: outcomeCounts.forwarded,
      proposed,
      allGuildMembers: outcomeCounts.all_guild_members,
      skippedGuildMembers,
      noCandidates: outcomeCounts.no_candidates,
      fetchErrors: outcomeCounts.fetch_error,
      forwardErrors: outcomeCounts.forward_error,
    });

    return {
      ran: true,
      eligible: encounterIds.length,
      unseen: unseenIds.length,
      batch: batchIds.length,
      fetched,
      forwarded: outcomeCounts.forwarded,
      proposed,
      allGuildMembers: outcomeCounts.all_guild_members,
      skippedGuildMembers,
      noCandidates: outcomeCounts.no_candidates,
      ...(abortedReason ? { abortedReason } : {}),
    };
  }

  /**
   * Entry point invoked after an Auto Sync commit succeeds.
   * Single-flight per process: if a pass is already running, skips immediately.
   * Never throws into the Auto Sync caller.
   * @param {{ discordId: string, weekResetStart: number, collected: object[] }} payload
   * @returns {Promise<object>}
   */
  async function handleAutoManageCollected(payload) {
    if (!forwarder.isConfigured()) {
      return { ran: false, reason: "not_configured", fetched: 0, proposed: 0 };
    }
    if (runningPromise) {
      return { ran: false, reason: "already_running", fetched: 0, proposed: 0 };
    }

    const passPromise = executePass(payload || {}).catch((err) => {
      log.warn("[support-whitelist-public] pass failed (non-fatal):", err?.message || err);
      return { ran: true, reason: "error", fetched: 0, proposed: 0 };
    });
    runningPromise = passPromise;
    try {
      return await passPromise;
    } finally {
      if (runningPromise === passPromise) {
        runningPromise = null;
      }
    }
  }

  return {
    isConfigured: () => forwarder.isConfigured(),
    handleAutoManageCollected,
    resetConfigCache: () => {
      cachedEnabled = null;
      cachedEnabledUntil = 0;
    },
  };
}

function createDefaultLookbackLogFetcher({
  User,
  bibleLimiter,
  fetchImpl = fetch,
  requestGapMs = DEFAULT_ENCOUNTER_SPACING_MS,
  waitFn = sleep,
  log = console,
}) {
  if (typeof User?.findOne !== "function" || !bibleLimiter) return null;
  const { fetchBibleLogsSince } = createBibleClient({ bibleLimiter, fetchImpl });

  return async function fetchLookbackLogs({ discordId, sinceMs, maxPages = DEFAULT_LOOKBACK_MAX_PAGES }) {
    const doc = await User.findOne({ discordId })
      .select("accounts.characters.bibleSerial accounts.characters.bibleCid accounts.characters.bibleRid accounts.characters.class accounts.characters.className")
      .lean();
    const collected = [];
    for (const account of doc?.accounts || []) {
      for (const character of account?.characters || []) {
        const serial = character?.bibleSerial;
        const cid = character?.bibleCid;
        const rid = character?.bibleRid;
        if (!serial || !cid || !rid) continue;
        try {
          const logs = await fetchBibleLogsSince({
            serial,
            cid,
            rid,
            className: character?.class || character?.className || "",
            sinceMs,
            maxPages,
            requestGapMs,
            waitFn,
          });
          if (Array.isArray(logs) && logs.length > 0) {
            collected.push({ logs });
          }
        } catch (err) {
          const kind = classifyBibleError(err);
          if (kind === BIBLE_ERROR_KIND.rateLimit || kind === BIBLE_ERROR_KIND.blocked) {
            throw err;
          }
          log?.warn?.("[support-whitelist-public] lookback log fetch failed (non-fatal):", err?.message || err);
        }
      }
    }
    return collected;
  };
}

/**
 * Production composition root for Phase 2 public support auto-whitelist.
 * Wires the real forwarder, encounter client, MongoDB state store, and
 * single-flight runner together with zero stubbed dependencies.
 * @param {object} deps
 * @returns {object}
 */
function createPublicSupportWhitelistWiring({
  User,
  bibleLimiter,
  resolveRaidGate,
  captureRaidLog = null,
  env = process.env,
  fetchImpl = fetch,
  waitFn = sleep,
  nowFn = () => Date.now(),
  log = console,
  SeenEncounterModel,
  DailyBudgetModel,
  MonthlyLookbackBudgetModel,
  LookbackCursorModel,
  fetchLookbackLogs,
  configCacheTtlMs = DEFAULT_CONFIG_CACHE_TTL_MS,
  maxEncountersPerPass = DEFAULT_MAX_ENCOUNTERS_PER_PASS,
  encounterSpacingMs = DEFAULT_ENCOUNTER_SPACING_MS,
  lookbackWindowMs = DEFAULT_LOOKBACK_WINDOW_MS,
  lookbackMaxPages = DEFAULT_LOOKBACK_MAX_PAGES,
  maxBytes,
  dailyCap,
  monthlyLookbackCap,
  seenTtlDays,
  bibleOrigin,
}) {
  const forwarder = createSupportWhitelistForwarder({
    User,
    baseUrl: env?.LOALOGS_AUTO_WHITELIST_URL || "",
    secret: env?.INTERNAL_API_SECRET || "",
    fetchImpl,
    nowFn,
    log,
  });
  const encounterClient = createPublicEncounterClient({
    bibleLimiter,
    fetchImpl,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(bibleOrigin !== undefined ? { origin: bibleOrigin } : {}),
  });
  const stateStore = createPublicSupportStateStore({
    ...(SeenEncounterModel ? { SeenEncounterModel } : {}),
    ...(DailyBudgetModel ? { DailyBudgetModel } : {}),
    ...(MonthlyLookbackBudgetModel ? { MonthlyLookbackBudgetModel } : {}),
    ...(LookbackCursorModel ? { LookbackCursorModel } : {}),
    ...(dailyCap !== undefined ? { dailyCap } : {}),
    ...(monthlyLookbackCap !== undefined ? { monthlyLookbackCap } : {}),
    ...(seenTtlDays !== undefined ? { seenTtlDays } : {}),
    nowFn,
  });
  const captureProposalEvidence = typeof captureRaidLog === "function"
    ? createProposalEvidenceCapturer({
        captureRaidLog,
        uploadProposalEvidence: forwarder.uploadProposalEvidence,
        nowFn,
        log,
      })
    : null;
  const resolvedFetchLookbackLogs = fetchLookbackLogs !== undefined
    ? fetchLookbackLogs
    : createDefaultLookbackLogFetcher({ User, bibleLimiter, fetchImpl, requestGapMs: encounterSpacingMs, waitFn, log });
  return createPublicSupportWhitelistRunner({
    forwarder,
    encounterClient,
    stateStore,
    resolveRaidGate,
    captureProposalEvidence,
    fetchLookbackLogs: resolvedFetchLookbackLogs,
    lookbackWindowMs,
    lookbackMaxPages,
    configCacheTtlMs,
    maxEncountersPerPass,
    encounterSpacingMs,
    waitFn,
    nowFn,
    log,
  });
}

module.exports = {
  createPublicSupportWhitelistRunner,
  createPublicSupportWhitelistWiring,
};
