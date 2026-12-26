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
const { sleep } = require("../../utils/async/sleep");

const DEFAULT_CONFIG_CACHE_TTL_MS = 60_000;
// Even count lets a daily pass scan up to 6 G1+G2 pairs without splitting gates.
const DEFAULT_MAX_ENCOUNTERS_PER_PASS = 12;
const DEFAULT_ENCOUNTER_SPACING_MS = 1_500;
const DEFAULT_LOOKBACK_MAX_PAGES = 5;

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

// LoaLogs results that failed to produce a card, and those a later pass can still turn into one.
const FAILED_RESULT_STATUSES = new Set(["error", "delivery_failed"]);
const RETRYABLE_RESULT_STATUSES = new Set([...FAILED_RESULT_STATUSES, "deferred"]);

const REQUIRED_RUNNER_DEPS = Object.freeze([
  { name: "forwarder", valid: (deps) => typeof deps.forwarder?.forwardCandidates === "function" },
  { name: "encounterClient", valid: (deps) => typeof deps.encounterClient?.fetchEncounterInfo === "function" },
  { name: "stateStore", valid: (deps) => typeof deps.stateStore?.filterUnseenEncounterIds === "function" },
  { name: "resolveRaidGate", valid: (deps) => typeof deps.resolveRaidGate === "function" },
]);

const LOOKBACK_OUTCOME_RULES = Object.freeze([
  { matches: (ctx) => Boolean(ctx.abortedReason), resolve: (ctx) => `aborted(${ctx.abortedReason})` },
  { matches: (ctx) => ctx.allTransientErrors, resolve: () => "all_transient_errors" },
  { matches: (ctx) => ctx.batchLength === 0 && ctx.eligibleCount > 0, resolve: () => "all_seen" },
  { matches: (ctx) => ctx.batchLength === 0, resolve: () => "no_eligible_logs" },
]);

function createOutcomeCounts() {
  return {
    forwarded: 0,
    all_guild_members: 0,
    no_candidates: 0,
    fetch_error: 0,
    forward_error: 0,
  };
}

function resolveLookbackOutcome(ctx) {
  const rule = LOOKBACK_OUTCOME_RULES.find((entry) => entry.matches(ctx));
  return rule ? rule.resolve(ctx) : "completed";
}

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
    fetchLookbackLogs = null,
    lookbackWindowMs = DEFAULT_LOOKBACK_WINDOW_MS,
    lookbackMaxPages = DEFAULT_LOOKBACK_MAX_PAGES,
    waitFn = sleep,
    nowFn = () => Date.now(),
    log = console,
  } = deps;

  let runningPromise = null;
  let cachedConfig = null;
  let cachedConfigUntil = 0;
  let lastMonthlyExhaustedLogKey = "";

  async function getFeatureConfig() {
    const now = nowFn();
    if (cachedConfig !== null && now < cachedConfigUntil) {
      return cachedConfig;
    }
    const status = await forwarder.fetchConfigStatus();
    if (status === null) {
      return { enabled: false, whitelistEnabled: false, blacklistEnabled: false };
    }
    cachedConfig = status;
    cachedConfigUntil = now + configCacheTtlMs;
    return status;
  }

  function logRunnerSummary(
    kind,
    {
      outcome,
      weekKey = "",
      monthKey = "",
      eligible = null,
      unseen = 0,
      batch = 0,
      fetched = null,
      forwarded = 0,
      proposed = 0,
      blacklistProposed = null,
      allGuildMembers = 0,
      skippedGuildMembers = 0,
      noCandidates = 0,
      fetchErrors = 0,
      forwardErrors = 0,
    }
  ) {
    const parts = [`[support-whitelist-public] ${kind} outcome=${outcome}`];
    if (weekKey) parts.push(`week=${weekKey}`);
    if (monthKey) parts.push(`month=${monthKey}`);
    if (eligible !== null) {
      parts.push(`eligible=${eligible}`, `unseen=${unseen}`, `batch=${batch}`);
    }
    if (fetched !== null) {
      parts.push(
        `fetched=${fetched}`,
        `forwarded=${forwarded}`,
        `proposed=${proposed}`
      );
      if (blacklistProposed !== null) parts.push(`blacklistProposed=${blacklistProposed}`);
      parts.push(
        `allGuildMembers=${allGuildMembers}`,
        `skippedGuildMembers=${skippedGuildMembers}`,
        `noCandidates=${noCandidates}`
      );
      if (fetchErrors > 0) parts.push(`fetchErrors=${fetchErrors}`);
      if (forwardErrors > 0) parts.push(`forwardErrors=${forwardErrors}`);
    }
    log?.log?.(parts.join(" "));
  }

  const logPassSummary = (summary) => logRunnerSummary("pass", { eligible: 0, ...summary });
  const logLookbackSummary = (summary) => logRunnerSummary("lookback", summary);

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
      cachedConfig = { enabled: false, whitelistEnabled: false, blacklistEnabled: false };
      cachedConfigUntil = nowFn() + configCacheTtlMs;
      return { outcome: "feature_disabled", proposed: 0, skippedGuildMembers, abortReason: "feature_disabled" };
    }

    const results = Array.isArray(forwarded.results) ? forwarded.results : [];
    const passProposed = Number.isInteger(forwarded.passProposedCount)
      ? forwarded.passProposedCount
      : Number(forwarded.proposedCount || 0);
    const totalProposed = Number.isInteger(forwarded.totalProposedCount)
      ? forwarded.totalProposedCount
      : passProposed + Number(forwarded.nearProposedCount || 0);
    const blacklistProposed = !isHistorical && Number.isInteger(forwarded.blacklistProposedCount)
      ? forwarded.blacklistProposedCount
      : 0;

    let proposed = 0;
    if (!isHistorical) {
      if (passProposed > 0) {
        await stateStore.recordPublicDailyProposals(passProposed, budget.dayKey);
      }
      proposed = passProposed;
    } else {
      proposed = totalProposed;
    }

    // Leave the encounter unseen while any of its results can still be retried.
    if (!results.some((entry) => RETRYABLE_RESULT_STATUSES.has(entry?.status))) {
      await stateStore.markEncounterSeen(encounterId, "forwarded");
    }

    if (
      proposed === 0
      && blacklistProposed === 0
      && results.length > 0
      && results.every((entry) => FAILED_RESULT_STATUSES.has(entry?.status))
    ) {
      return { outcome: "forward_error", proposed: 0, blacklistProposed: 0, skippedGuildMembers, abortReason: "" };
    }

    return { outcome: "forwarded", proposed, blacklistProposed, skippedGuildMembers, abortReason: "" };
  }

  async function runHistoricalLookbackPass({
    discordId,
    weekResetStart,
    currentWeekKey,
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
      const vnDayKey = new Date(nowFn() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const exhaustedLogKey = `${monthly.monthKey}:${currentWeekKey}:${vnDayKey}`;
      if (lastMonthlyExhaustedLogKey !== exhaustedLogKey) {
        lastMonthlyExhaustedLogKey = exhaustedLogKey;
        logLookbackSummary({
          outcome: "monthly_budget_exhausted",
          weekKey: currentWeekKey,
          monthKey: monthly.monthKey,
        });
      }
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
    let fetched = 0;
    let proposed = 0;
    let skippedGuildMembers = 0;
    let abortedReason = "";
    const outcomeCounts = createOutcomeCounts();

    for (let i = 0; i < batch.length; i += 1) {
      if (monthlyRemaining <= 0) break;
      if (i > 0 && encounterSpacingMs > 0) {
        await waitFn(encounterSpacingMs);
      }
      fetched += 1;
      const step = await processSingleEncounter(batch[i].encounterId, {
        weekKey: batch[i].weekKey,
        discordId,
        clearedAtMs: encounterTimestamps?.[batch[i].encounterId] ?? null,
        isHistorical: true,
        maxHistoricalProposals: monthlyRemaining,
      });
      skippedGuildMembers += step.skippedGuildMembers || 0;
      if (Object.hasOwn(outcomeCounts, step.outcome)) {
        outcomeCounts[step.outcome] += 1;
      }
      if (step.proposed > 0) {
        await stateStore.recordMonthlyLookbackProposals(step.proposed, monthly.monthKey);
        proposed += step.proposed;
        monthlyRemaining = Math.max(0, monthlyRemaining - step.proposed);
      }
      if (step.abortReason) {
        abortedReason = step.abortReason;
        break;
      }
    }

    const transientErrors = outcomeCounts.fetch_error + outcomeCounts.forward_error;
    const processedCount = outcomeCounts.forwarded
      + outcomeCounts.all_guild_members
      + outcomeCounts.no_candidates;
    const allTransientErrors = batch.length > 0 && transientErrors > 0 && processedCount === 0;
    if (!abortedReason && !allTransientErrors) {
      await stateStore.markLookbackCompletedForWeek(discordId, currentWeekKey);
    }

    const lookbackOutcome = resolveLookbackOutcome({
      abortedReason,
      allTransientErrors,
      batchLength: batch.length,
      eligibleCount: encounters.length,
    });

    logLookbackSummary({
      outcome: lookbackOutcome,
      weekKey: currentWeekKey,
      eligible: encounters.length,
      unseen: unseenSet.size,
      batch: batch.length,
      fetched: batch.length > 0 ? fetched : null,
      forwarded: outcomeCounts.forwarded,
      proposed,
      allGuildMembers: outcomeCounts.all_guild_members,
      skippedGuildMembers,
      noCandidates: outcomeCounts.no_candidates,
      fetchErrors: outcomeCounts.fetch_error,
      forwardErrors: outcomeCounts.forward_error,
    });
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
    const featureConfig = await getFeatureConfig();
    if (!featureConfig.enabled) {
      if (encounterIds.length > 0) {
        logPassSummary({ outcome: "feature_disabled", eligible: encounterIds.length, unseen: 0, batch: 0 });
      }
      return { ran: false, reason: "feature_disabled", fetched: 0, proposed: 0 };
    }
    // The 30-day look-back belongs to auto-whitelist only; skip it when only blacklist is on.
    const shouldRunLookback = hasLookback && featureConfig.whitelistEnabled;
    if (encounterIds.length === 0 && !shouldRunLookback) {
      return { ran: false, reason: "no_eligible_logs", fetched: 0, proposed: 0 };
    }

    const unseenIds = encounterIds.length > 0
      ? await stateStore.filterUnseenEncounterIds(encounterIds)
      : [];

    if (unseenIds.length === 0) {
      const emptyReason = encounterIds.length > 0 ? "all_seen" : "no_eligible_logs";
      if (encounterIds.length > 0) {
        logPassSummary({ outcome: "all_seen", eligible: encounterIds.length, unseen: 0, batch: 0 });
      }
      if (!shouldRunLookback) {
        return {
          ran: false,
          reason: emptyReason,
          fetched: 0,
          proposed: 0,
        };
      }
      const lookback = await runHistoricalLookbackPass({
        discordId,
        weekResetStart,
        currentWeekKey: weekKey,
      });
      return {
        ran: lookback.ran,
        reason: lookback.ran ? "lookback_only" : emptyReason,
        fetched: 0,
        proposed: lookback.proposed,
        ...(lookback.abortedReason ? { abortedReason: lookback.abortedReason } : {}),
      };
    }

    const batchIds = unseenIds.slice(0, maxEncountersPerPass);
    let fetched = 0;
    let proposed = 0;
    let blacklistProposed = 0;
    let skippedGuildMembers = 0;
    const outcomeCounts = createOutcomeCounts();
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
      blacklistProposed += step.blacklistProposed || 0;
      skippedGuildMembers += step.skippedGuildMembers || 0;
      if (Object.hasOwn(outcomeCounts, step.outcome)) {
        outcomeCounts[step.outcome] += 1;
      }
      if (step.abortReason) {
        abortedReason = step.abortReason;
        break;
      }
    }

    if (!abortedReason && shouldRunLookback) {
      const lookback = await runHistoricalLookbackPass({
        discordId,
        weekResetStart,
        currentWeekKey: weekKey,
      });
      proposed += lookback.proposed;
      if (lookback.abortedReason) abortedReason = lookback.abortedReason;
    }

    const passSummary = {
      eligible: encounterIds.length,
      unseen: unseenIds.length,
      batch: batchIds.length,
      fetched,
      forwarded: outcomeCounts.forwarded,
      proposed,
      blacklistProposed,
      allGuildMembers: outcomeCounts.all_guild_members,
      skippedGuildMembers,
      noCandidates: outcomeCounts.no_candidates,
    };

    logPassSummary({
      outcome: abortedReason ? `aborted(${abortedReason})` : "completed",
      ...passSummary,
      fetchErrors: outcomeCounts.fetch_error,
      forwardErrors: outcomeCounts.forward_error,
    });

    return {
      ran: true,
      ...passSummary,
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
    handleAutoManageCollected,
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
      .select("accounts.characters.bibleSerial accounts.characters.bibleCid accounts.characters.bibleRid accounts.characters.class accounts.characters.className accounts.characters.publicLogDisabled")
      .lean();
    const collected = [];
    let fetchedCharacters = 0;
    for (const account of doc?.accounts || []) {
      for (const character of account?.characters || []) {
        if (character?.publicLogDisabled === true) continue;
        const serial = character?.bibleSerial;
        const cid = character?.bibleCid;
        const rid = character?.bibleRid;
        if (!serial || !cid || !rid) continue;
        if (fetchedCharacters > 0 && requestGapMs > 0) {
          await waitFn(requestGapMs);
        }
        fetchedCharacters += 1;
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
  const resolvedFetchLookbackLogs = fetchLookbackLogs !== undefined
    ? fetchLookbackLogs
    : createDefaultLookbackLogFetcher({ User, bibleLimiter, fetchImpl, requestGapMs: encounterSpacingMs, waitFn, log });
  return createPublicSupportWhitelistRunner({
    forwarder,
    encounterClient,
    stateStore,
    resolveRaidGate,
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
