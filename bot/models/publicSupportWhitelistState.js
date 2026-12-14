/**
 * models/publicSupportWhitelistState.js
 * Persistent state for Phase 2 public Bible support auto-whitelist:
 *   - PublicSupportSeenEncounter: guild-wide per-encounter dedupe (35-day TTL)
 *   - PublicSupportDailyBudget: global VN-day pass proposal counter (survives restarts)
 *   - PublicSupportMonthlyLookbackBudget: global VN-month out-of-week cap (2/month)
 *   - PublicSupportLookbackCursor: per-member once-per-raid-week lookback cursor
 */

"use strict";

const mongoose = require("mongoose");

const seenEncounterSchema = new mongoose.Schema(
  {
    encounterId: { type: String, required: true, unique: true, index: true },
    outcome: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    collection: "publicsupportseenencounters",
  }
);

seenEncounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const dailyBudgetSchema = new mongoose.Schema(
  {
    dayKey: { type: String, required: true, unique: true, index: true },
    proposedCount: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    collection: "publicsupportdailybudgets",
  }
);

dailyBudgetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const monthlyLookbackBudgetSchema = new mongoose.Schema(
  {
    monthKey: { type: String, required: true, unique: true, index: true },
    proposedCount: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    collection: "publicsupportmonthlylookbackbudgets",
  }
);

monthlyLookbackBudgetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const lookbackCursorSchema = new mongoose.Schema(
  {
    discordId: { type: String, required: true, unique: true, index: true },
    lastPublicLookbackWeekKey: { type: String, default: "" },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    collection: "publicsupportlookbackcursors",
  }
);

lookbackCursorSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const PublicSupportSeenEncounter =
  mongoose.models.PublicSupportSeenEncounter ||
  mongoose.model("PublicSupportSeenEncounter", seenEncounterSchema);

const PublicSupportDailyBudget =
  mongoose.models.PublicSupportDailyBudget ||
  mongoose.model("PublicSupportDailyBudget", dailyBudgetSchema);

const PublicSupportMonthlyLookbackBudget =
  mongoose.models.PublicSupportMonthlyLookbackBudget ||
  mongoose.model("PublicSupportMonthlyLookbackBudget", monthlyLookbackBudgetSchema);

const PublicSupportLookbackCursor =
  mongoose.models.PublicSupportLookbackCursor ||
  mongoose.model("PublicSupportLookbackCursor", lookbackCursorSchema);

module.exports = {
  PublicSupportSeenEncounter,
  PublicSupportDailyBudget,
  PublicSupportMonthlyLookbackBudget,
  PublicSupportLookbackCursor,
};
