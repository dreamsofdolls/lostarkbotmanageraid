/**
 * services/support-whitelist/public-state-store.js
 * MongoDB-backed persistence for Phase 2 guild-wide encounter deduplication
 * (35-day TTL), global Vietnam-day public pass budget (24/day), monthly
 * historical lookback cap (2/month), and per-member weekly lookback cursor.
 */

"use strict";

const {
  PublicSupportSeenEncounter,
  PublicSupportDailyBudget,
  PublicSupportMonthlyLookbackBudget,
  PublicSupportLookbackCursor,
} = require("../../models/publicSupportWhitelistState");
// Vietnam calendar day, shared with Artist's clock.
const { getTargetVNDayKey } = require("../../utils/raid/schedule/artist-clock");

const DEFAULT_SEEN_ENCOUNTER_TTL_DAYS = 35;
const DEFAULT_PUBLIC_DAILY_CAP = 24;
const DEFAULT_MONTHLY_LOOKBACK_CAP = 2;
const DAILY_BUDGET_TTL_DAYS = 7;
const MONTHLY_BUDGET_TTL_DAYS = 65;
const LOOKBACK_CURSOR_TTL_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Build the MongoDB store for Phase 2 seen encounters, daily public pass cap,
 * monthly historical lookback cap, and per-member weekly lookback cursor.
 * @param {object} [deps]
 * @param {object} [deps.SeenEncounterModel]
 * @param {object} [deps.DailyBudgetModel]
 * @param {object} [deps.MonthlyLookbackBudgetModel]
 * @param {object} [deps.LookbackCursorModel]
 * @param {number} [deps.seenTtlDays]
 * @param {number} [deps.dailyCap]
 * @param {number} [deps.monthlyLookbackCap]
 * @param {() => number} [deps.nowFn]
 * @returns {object}
 */
function createPublicSupportStateStore({
  SeenEncounterModel = PublicSupportSeenEncounter,
  DailyBudgetModel = PublicSupportDailyBudget,
  MonthlyLookbackBudgetModel = PublicSupportMonthlyLookbackBudget,
  LookbackCursorModel = PublicSupportLookbackCursor,
  seenTtlDays = DEFAULT_SEEN_ENCOUNTER_TTL_DAYS,
  dailyCap = DEFAULT_PUBLIC_DAILY_CAP,
  monthlyLookbackCap = DEFAULT_MONTHLY_LOOKBACK_CAP,
  nowFn = () => Date.now(),
} = {}) {
  /**
   * Filter a list of encounter IDs down to those not yet recorded as seen.
   * @param {string[]} encounterIds
   * @returns {Promise<string[]>}
   */
  async function filterUnseenEncounterIds(encounterIds) {
    const cleanIds = [...new Set((encounterIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (cleanIds.length === 0) return [];
    const now = new Date(nowFn());
    const rows = await SeenEncounterModel.find({
      encounterId: { $in: cleanIds },
      expiresAt: { $gt: now },
    })
      .select("encounterId")
      .lean();
    const seenSet = new Set((rows || []).map((row) => String(row?.encounterId || "")));
    return cleanIds.filter((id) => !seenSet.has(id));
  }

  /**
   * Mark an encounter ID as terminally processed (never called for transient
   * 429 / 403 / network failures).
   * @param {string} encounterId
   * @param {string} outcome
   * @returns {Promise<void>}
   */
  async function markEncounterSeen(encounterId, outcome) {
    const id = String(encounterId || "").trim();
    if (!id) return;
    const expiresAt = new Date(nowFn() + seenTtlDays * DAY_MS);
    await SeenEncounterModel.updateOne(
      { encounterId: id },
      {
        $set: {
          outcome: String(outcome || "processed"),
          expiresAt,
        },
        $setOnInsert: { encounterId: id },
      },
      { upsert: true }
    );
  }

  /**
   * Remaining global public proposal budget for today (VN time).
   * @returns {Promise<{ dayKey: string, used: number, remaining: number, cap: number }>}
   */
  async function getPublicDailyBudget() {
    const dayKey = getTargetVNDayKey(new Date(nowFn()));
    const doc = await DailyBudgetModel.findOne({ dayKey })
      .select("proposedCount")
      .lean();
    const used = Math.max(0, Number(doc?.proposedCount) || 0);
    const remaining = Math.max(0, dailyCap - used);
    return { dayKey, used, remaining, cap: dailyCap };
  }

  /**
   * Atomically increment today's persisted global public proposal count.
   * @param {number} count
   * @param {string} [dayKeyOverride]
   * @returns {Promise<{ dayKey: string, used: number, remaining: number, cap: number }>}
   */
  async function recordPublicDailyProposals(count, dayKeyOverride = "") {
    const delta = Math.max(0, Math.trunc(Number(count) || 0));
    const dayKey = String(dayKeyOverride || "").trim() || getTargetVNDayKey(new Date(nowFn()));
    if (delta === 0) {
      return getPublicDailyBudget();
    }
    const expiresAt = new Date(nowFn() + DAILY_BUDGET_TTL_DAYS * DAY_MS);
    const updated = await DailyBudgetModel.findOneAndUpdate(
      { dayKey },
      {
        $inc: { proposedCount: delta },
        $set: { expiresAt },
        $setOnInsert: { dayKey },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();
    const used = Math.max(0, Number(updated?.proposedCount) || 0);
    return { dayKey, used, remaining: Math.max(0, dailyCap - used), cap: dailyCap };
  }

  /**
   * Remaining global out-of-week historical proposal budget for this VN month.
   * @returns {Promise<{ monthKey: string, used: number, remaining: number, cap: number }>}
   */
  async function getMonthlyLookbackBudget() {
    const monthKey = getTargetVNDayKey(new Date(nowFn())).slice(0, 7);
    const doc = await MonthlyLookbackBudgetModel.findOne({ monthKey })
      .select("proposedCount")
      .lean();
    const used = Math.max(0, Number(doc?.proposedCount) || 0);
    const remaining = Math.max(0, monthlyLookbackCap - used);
    return { monthKey, used, remaining, cap: monthlyLookbackCap };
  }

  /**
   * Atomically increment this month's out-of-week proposal count (pass + near combined).
   * @param {number} count
   * @param {string} [monthKeyOverride]
   * @returns {Promise<{ monthKey: string, used: number, remaining: number, cap: number }>}
   */
  async function recordMonthlyLookbackProposals(count, monthKeyOverride = "") {
    const delta = Math.max(0, Math.trunc(Number(count) || 0));
    const monthKey = String(monthKeyOverride || "").trim()
      || getTargetVNDayKey(new Date(nowFn())).slice(0, 7);
    if (delta === 0) {
      return getMonthlyLookbackBudget();
    }
    const expiresAt = new Date(nowFn() + MONTHLY_BUDGET_TTL_DAYS * DAY_MS);
    const updated = await MonthlyLookbackBudgetModel.findOneAndUpdate(
      { monthKey },
      {
        $inc: { proposedCount: delta },
        $set: { expiresAt },
        $setOnInsert: { monthKey },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();
    const used = Math.max(0, Number(updated?.proposedCount) || 0);
    return { monthKey, used, remaining: Math.max(0, monthlyLookbackCap - used), cap: monthlyLookbackCap };
  }

  /**
   * Check whether a member already completed the 30-day lookback pass during `weekKey`.
   * @param {string} discordId
   * @param {string} weekKey
   * @returns {Promise<boolean>}
   */
  async function hasCompletedLookbackForWeek(discordId, weekKey) {
    const id = String(discordId || "").trim();
    const wk = String(weekKey || "").trim();
    if (!id || !wk) return true;
    const doc = await LookbackCursorModel.findOne({ discordId: id })
      .select("lastPublicLookbackWeekKey")
      .lean();
    return String(doc?.lastPublicLookbackWeekKey || "") === wk;
  }

  /**
   * Record that a member completed their once-per-week 30-day lookback pass.
   * @param {string} discordId
   * @param {string} weekKey
   * @returns {Promise<void>}
   */
  async function markLookbackCompletedForWeek(discordId, weekKey) {
    const id = String(discordId || "").trim();
    const wk = String(weekKey || "").trim();
    if (!id || !wk) return;
    const expiresAt = new Date(nowFn() + LOOKBACK_CURSOR_TTL_DAYS * DAY_MS);
    await LookbackCursorModel.updateOne(
      { discordId: id },
      {
        $set: { lastPublicLookbackWeekKey: wk, expiresAt },
        $setOnInsert: { discordId: id },
      },
      { upsert: true }
    );
  }

  return {
    filterUnseenEncounterIds,
    markEncounterSeen,
    getPublicDailyBudget,
    recordPublicDailyProposals,
    getMonthlyLookbackBudget,
    recordMonthlyLookbackProposals,
    hasCompletedLookbackForWeek,
    markLookbackCompletedForWeek,
  };
}

module.exports = {
  DEFAULT_SEEN_ENCOUNTER_TTL_DAYS,
  DEFAULT_MONTHLY_LOOKBACK_CAP,
  createPublicSupportStateStore,
};
