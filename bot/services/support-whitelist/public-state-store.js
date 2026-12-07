/**
 * services/support-whitelist/public-state-store.js
 * MongoDB-backed persistence for Phase 2 guild-wide encounter deduplication
 * (14-day TTL) and global Vietnam-day public proposal budget (24/day).
 */

"use strict";

const {
  PublicSupportSeenEncounter,
  PublicSupportDailyBudget,
} = require("../../models/publicSupportWhitelistState");

const DEFAULT_SEEN_ENCOUNTER_TTL_DAYS = 14;
const DEFAULT_PUBLIC_DAILY_CAP = 24;
const DAILY_BUDGET_TTL_DAYS = 7;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Vietnam calendar date key (`YYYY-MM-DD`, UTC+7).
 * @param {number} [nowMs]
 * @returns {string}
 */
function getVietnamDayKey(nowMs = Date.now()) {
  return new Date(nowMs + VN_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Build the MongoDB store for Phase 2 seen encounters and daily public cap.
 * @param {object} [deps]
 * @param {object} [deps.SeenEncounterModel]
 * @param {object} [deps.DailyBudgetModel]
 * @param {number} [deps.seenTtlDays]
 * @param {number} [deps.dailyCap]
 * @param {() => number} [deps.nowFn]
 * @returns {object}
 */
function createPublicSupportStateStore({
  SeenEncounterModel = PublicSupportSeenEncounter,
  DailyBudgetModel = PublicSupportDailyBudget,
  seenTtlDays = DEFAULT_SEEN_ENCOUNTER_TTL_DAYS,
  dailyCap = DEFAULT_PUBLIC_DAILY_CAP,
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
    const dayKey = getVietnamDayKey(nowFn());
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
    const dayKey = String(dayKeyOverride || "").trim() || getVietnamDayKey(nowFn());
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

  return {
    filterUnseenEncounterIds,
    markEncounterSeen,
    getPublicDailyBudget,
    recordPublicDailyProposals,
  };
}

module.exports = {
  DEFAULT_SEEN_ENCOUNTER_TTL_DAYS,
  DEFAULT_PUBLIC_DAILY_CAP,
  getVietnamDayKey,
  createPublicSupportStateStore,
};
