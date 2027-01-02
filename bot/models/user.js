const mongoose = require("mongoose");
const { ALL_RAID_KEYS } = require("../domain/raid-catalog");
const { sleep } = require("../utils/async/sleep");

const assignedRaidSchema = new mongoose.Schema(
  {},
  { _id: false, strict: false }
);

const characterTaskSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    completions: { type: Number, default: 0 },
    completionDate: { type: Number, default: null },
  },
  { _id: false }
);

// User-defined "side tasks" attached to a character. Distinct from `tasks`
// above which tracks raid-clear completions ported from LoaLogs. Side tasks
// are arbitrary daily/weekly chores the player wants to track (Una dailies,
// Chaos runs, Guardian, GvG, anything). Auto-resets on the existing
// scheduler tick using `lastResetAt` vs the cycle boundary so the player
// doesn't have to clear flags manually. Field intentionally separate from
// any /raid-check select projection - this data must never leak into
// Manager-side views.
const sideTaskSchema = new mongoose.Schema(
  {
    taskId: { type: String, required: true },
    name: { type: String, required: true, maxlength: 60 },
    reset: { type: String, enum: ["daily", "weekly"], required: true },
    completed: { type: Boolean, default: false },
    lastResetAt: { type: Number, default: 0 },
    createdAt: { type: Number, default: () => Date.now() },
  },
  { _id: false }
);

// Account-level checklist items that are not tied to a specific character:
// event shops and custom roster chores.
// Retain retired "chaos_gate", "field_boss" presets and "scheduled" reset in
// the schema enums so existing user documents with legacy rows can still save
// unrelated changes without Mongoose validation errors. Those rows are hidden
// at read boundaries and refused for new adds.
const sharedTaskSchema = new mongoose.Schema(
  {
    taskId: { type: String, required: true },
    preset: {
      type: String,
      enum: ["custom", "event_shop", "chaos_gate", "field_boss"],
      default: "custom",
    },
    name: { type: String, required: true, maxlength: 60 },
    reset: {
      type: String,
      enum: ["daily", "weekly", "scheduled"],
      required: true,
    },
    completed: { type: Boolean, default: false },
    completedAt: { type: Number, default: null },
    completedForKey: { type: String, default: "" },
    lastResetAt: { type: Number, default: 0 },
    createdAt: { type: Number, default: () => Date.now() },
    expiresAt: { type: Number, default: null },
    archivedAt: { type: Number, default: null },
    timezone: { type: String, default: "America/Los_Angeles" },
  },
  { _id: false }
);

const characterSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    class: { type: String, required: true },
    itemLevel: { type: Number, required: true, min: 0 },
    combatScore: { type: String, default: "" },
    // Default true: chars added via /raid-add-roster opt INTO the gold rollup
    // by default. The 6-gold-earner-per-account-per-week LA cap is enforced
    // by the Gold earners page of /raid-status and countedGoldEarners, not here
    // at the schema; the schema just decides what a freshly-saved char should
    // look like when no explicit value was supplied. Existing docs saved before
    // this default flip retain whatever value they had stored (Mongoose
    // default only kicks in for missing fields at write time).
    isGoldEarner: { type: Boolean, default: true },
    // lostark.bible identifiers cached after the first fetch of the
    // character's logs page - avoids re-scraping the SSR HTML on every
    // subsequent /raid-auto-manage sync. `sn` = characterSerial in
    // bible's API payload, `cid` = bible's character id, `rid` = roster id.
    // Null until the first sync populates them; the roster refresh also
    // fills `cid` from the roster page and follows a rename by it, since
    // bible keeps both `sn` and `cid` through a rename.
    bibleSerial: { type: String, default: null },
    bibleCid: { type: Number, default: null },
    bibleRid: { type: Number, default: null },
    // The name this character had before a rename in game was followed, and
    // when. The roster card notes it for a week so anyone reading knows why
    // the name changed.
    renamedFrom: { type: String, default: "" },
    renamedAt: { type: Number, default: null },
    // Set true when the most recent auto-manage sync for this character
    // returned "Logs not enabled" from lostark.bible (public logs OFF for
    // that player), cleared to false when a subsequent
    // sync fetches logs successfully. Bible sync cannot reach such a
    // character, so its owner records progress through /raid-set, the
    // text monitor or Local Sync.
    publicLogDisabled: { type: Boolean, default: false },
    // Stamp of the last bible 403 "Logs not enabled" hit for this char.
    // Gathers skip re-probing a flagged char until ~24h have elapsed so a
    // one-time public-log-off does not consume API budget every sync cycle.
    // Cleared when publicLogDisabled flips back to false on a successful
    // sync (gather sees public log is ON again).
    publicLogDisabledAt: { type: Date, default: null },
    // One entry per catalog raid (retired included): the strict schema strips
    // any raid it does not list, which would drop stored progress on save.
    assignedRaids: Object.fromEntries(
      ALL_RAID_KEYS.map((raidKey) => [
        raidKey,
        { type: assignedRaidSchema, default: () => ({}) },
      ])
    ),
    // Legacy raid-clear counters from the LoaLogs port; nothing reads them.
    // Kept because roster saves $set the whole characters array, so dropping
    // the path would silently erase entries still stored on older users.
    tasks: { type: [characterTaskSchema], default: [] },
    // Per-character side tasks (daily/weekly chores). Cap is enforced at
    // the command layer (/raid-task add) because Mongoose subdoc validators
    // run against the whole array on every save and would reject legitimate
    // toggle-complete flows on a character that previously had >cap entries.
    sideTasks: { type: [sideTaskSchema], default: [] },
  },
  { _id: false }
);

const accountSchema = new mongoose.Schema(
  {
    accountName: { type: String, required: true },
    characters: { type: [characterSchema], default: [] },
    // Unix ms timestamp of the last successful lostark.bible fetch for this
    // account. Used by /raid-status lazy-refresh to skip API calls when the
    // cached data is still within the upstream Bible cadence (~2 hours).
    lastRefreshedAt: { type: Number, default: null },
    // Unix ms timestamp of the last refresh ATTEMPT (success or all-seeds-
    // failed). Used by /raid-status lazy-refresh to apply a shorter
    // failure-cooldown so repeated /raid-status calls don't re-queue the
    // full seed list against bible after every invocation when a roster is
    // unresolvable (wrong accountName + stale char names → every seed fails
    // or returns zero-overlap).
    lastRefreshAttemptAt: { type: Number, default: null },
    sharedTasks: { type: [sharedTaskSchema], default: [] },
    // Discord id of the user who ran /raid-add-roster for this account when
    // acting on behalf of someone else (Manager onboarding flow). Null
    // when the owner self-added. Used by /raid-set to authorize the
    // helper Manager to keep maintaining raid progress on the registered
    // user's roster without re-checking the live Manager role - the act
    // of registering (which already gated through isManagerId) is the
    // authorization. Cleared only by /raid-remove-roster + /raid-add-roster cycle.
    registeredBy: { type: String, default: null },
    // Bible character ids this roster has shown. A Bible roster also lists
    // characters the player chose not to save, so only an id missing from
    // this list counts as a new character at a later refresh.
    knownBibleCids: { type: [Number], default: [] },
    // Characters that appeared on the roster since; the card notes them for
    // a week.
    newRosterChars: {
      type: [
        new mongoose.Schema(
          {
            name: { type: String, required: true },
            seenAt: { type: Number, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    discordId: { type: String, required: true, unique: true, index: true },
    // Cached Discord identity for operators/admins browsing MongoDB. The
    // authoritative key remains discordId; these fields are best-effort
    // display labels refreshed when the user runs a slash command.
    discordUsername: { type: String, default: "" },
    discordGlobalName: { type: String, default: "" },
    discordDisplayName: { type: String, default: "" },
    weeklyResetKey: { type: String, default: "" },
    accounts: { type: [accountSchema], default: [] },
    // Opt-in flag for /raid-auto-manage - when true, the bot is
    // allowed to pull lostark.bible clear logs for this user's
    // characters and reconcile raid progress automatically. Off by
    // default so no passive syncing happens without explicit consent.
    autoManageEnabled: { type: Boolean, default: false },
    // Unix ms timestamp of the last auto-manage sync ATTEMPT for this
    // user (success or total failure). Always stamped so status can
    // surface "last tried at" even when every char errored.
    lastAutoManageAttemptAt: { type: Number, default: null },
    // Unix ms timestamp of the last auto-manage sync where AT LEAST ONE
    // character fetched and reconciled without throwing. Kept separate from
    // the attempt stamp so repeated Cloudflare 403 responses do not mark
    // cached data as fresh. The daily run is stricter and stamps it only on a
    // fully successful report, so a partial attempt remains visible as such.
    lastAutoManageSyncAt: { type: Number, default: null },
    // VN calendar day (YYYY-MM-DD) when this user most recently opened a
    // usable /raid-status session. This is activity telemetry only; daily
    // background eligibility is outcome-driven so a failed view piggyback
    // never suppresses the autonomous retry path.
    lastRaidStatusOpenedDayKey: { type: String, default: "" },
    // Fair rotation for the daily roster refresh, independent of Bible opt-in.
    lastDailyRosterAttemptAt: { type: Number, default: null },
    // Daily background state. Attempts use a short DB lease to deduplicate
    // workers. A target day is only finished after success, an all-private /
    // no-actionable terminal result, or bounded transient retry exhaustion.
    lastAutoManageDailyAttemptDayKey: { type: String, default: "" },
    autoManageDailyAttemptCount: { type: Number, default: 0 },
    autoManageDailyRateLimitDeferDayKey: { type: String, default: "" },
    autoManageDailyRateLimitDeferCount: { type: Number, default: 0 },
    autoManageDailyNextAttemptAt: { type: Number, default: null },
    autoManageDailyLeaseDayKey: { type: String, default: "" },
    autoManageDailyLeaseUntil: { type: Number, default: null },
    autoManageDailyLeaseToken: { type: String, default: "" },
    lastAutoManageDailyFinishedDayKey: { type: String, default: "" },
    // Completion timestamp for the target VN calendar day, including failures.
    lastAutoManageDailyFinishedAt: { type: Number, default: null },
    lastAutoManageDailyOutcome: { type: String, default: "" },
    // Local-sync mode opt-in. MUTUALLY EXCLUSIVE with autoManageEnabled -
    // a user can have at most one active sync source at a time. Local-sync
    // pulls raid clears from the user's local LOA Logs encounters.db via a
    // browser-companion (File System Access API + wa-sqlite); enable flow
    // lives in bot/services/local-sync/state.js so the mutex is enforced
    // at the data layer regardless of which UI surface flips the flag.
    localSyncEnabled: { type: Boolean, default: false },
    // Unix ms timestamp of the last successful web-companion POST. This
    // covers both full Local Sync and the Solo-only companion available to
    // Bible Auto-sync users. Distinct from lastAutoManageSyncAt so status
    // surfaces can show remote and local evidence separately.
    lastLocalSyncAt: { type: Number, default: null },
    // Unix ms timestamp of the first time the user opted into local-sync
    // (set on the local-on action, cleared on local-off). Used by the
    // onboarding embed to show "Local sync linked X days ago".
    localSyncLinkedAt: { type: Number, default: null },
    // Most recently-minted web-companion token + its UTC seconds expiry.
    // Its signed scope distinguishes full Local Sync from Auto-sync's
    // Solo-only companion. Rotation revokes the previous URL; disabling
    // the owning sync mode clears the stored capability.
    lastLocalSyncToken: { type: String, default: null },
    lastLocalSyncTokenExpAt: { type: Number, default: null },
    // Preferred display locale for public responses. Drives every
    // user-facing string via bot/services/i18n.js. Default "vi" so
    // pre-existing users see no behavior change after the i18n rollout;
    // they have to opt in via /raid-language to switch (e.g. "jp").
    language: { type: String, default: "vi" },
    // Dealer score mode the next /raid-log card opens in: Bracketed, or
    // Normalized when false. Written by the card's switch button.
    raidLogBracketed: { type: Boolean, default: true },
  },
  {
    timestamps: true,
    optimisticConcurrency: true,
  }
);

// Weekly reset wakes every 30 minutes and needs to find users whose cursor
// lags the current target week. The query still uses `$ne`, but an index on
// the cursor prevents repeated full scans as the user
// collection grows.
userSchema.index({ weeklyResetKey: 1 });

// The background auto-manage tick filters to opted-in users, narrows by
// stale `lastAutoManageSyncAt`, then sorts by `lastAutoManageAttemptAt` for
// fair rotation. Kept for older deployments/query plans; the day-key scan
// index below is the current scheduler path.
userSchema.index(
  {
    autoManageEnabled: 1,
    lastAutoManageSyncAt: 1,
    lastAutoManageAttemptAt: 1,
  },
  {
    name: "auto_manage_daily_scan",
    partialFilterExpression: { autoManageEnabled: true },
  }
);

// Legacy opt-in scan index retained for older deployed workers.
userSchema.index(
  {
    autoManageEnabled: 1,
    lastAutoManageDailyFinishedDayKey: 1,
    autoManageDailyNextAttemptAt: 1,
    autoManageDailyLeaseUntil: 1,
    lastAutoManageAttemptAt: 1,
  },
  {
    name: "auto_manage_daily_outcome_scan",
    partialFilterExpression: { autoManageEnabled: true },
  }
);

// All registered rosters participate in midnight refresh, including Local Sync.
userSchema.index(
  {
    lastAutoManageDailyFinishedDayKey: 1,
    autoManageDailyNextAttemptAt: 1,
    autoManageDailyLeaseUntil: 1,
    lastDailyRosterAttemptAt: 1,
  },
  { name: "daily_roster_outcome_scan" }
);

// /raid-set autocomplete needs to look up every account whose registeredBy
// equals the executor's discordId, across the whole user collection (not
// just the executor's own doc). Multikey index keeps the cross-user scan
// O(matched-accounts) instead of full-collection. Partial filter trims the
// index to just the helper-Manager rows since the vast majority of accounts
// have registeredBy null (self-added).
userSchema.index(
  { "accounts.registeredBy": 1 },
  {
    name: "registered_by_scan",
    partialFilterExpression: { "accounts.registeredBy": { $type: "string" } },
  }
);

// Full Local Sync can propagate a cleared party gate to registered roster
// characters named in the same encounter. Case-insensitive collation mirrors
// the write path's character-name matching without scanning every user.
userSchema.index(
  { "accounts.characters.name": 1 },
  {
    name: "sync_party_character_lookup",
    collation: { locale: "en", strength: 2 },
  }
);

// Daily midnight roster refresh selects users with at least one account and
// orders by lastDailyRosterAttemptAt. A scalar partial index keeps the sort
// off in-memory blocking stages without indexing embedded account objects.
userSchema.index(
  { lastDailyRosterAttemptAt: 1 },
  {
    name: "daily_roster_attempt_order_scan",
    partialFilterExpression: { "accounts.0": { $exists: true } },
  }
);

// Side-task and shared-task resets tick every 30 minutes across daily/weekly
// boundaries. Sparse compound multikey indexes skip users without tasks while
// matching the $elemMatch reset + lastResetAt predicates on the same array path.
userSchema.index(
  {
    "accounts.characters.sideTasks.reset": 1,
    "accounts.characters.sideTasks.lastResetAt": 1,
  },
  {
    name: "side_tasks_reset_scan",
    sparse: true,
  }
);
userSchema.index(
  {
    "accounts.sharedTasks.reset": 1,
    "accounts.sharedTasks.lastResetAt": 1,
  },
  {
    name: "shared_tasks_reset_scan",
    sparse: true,
  }
);

const User = mongoose.model("User", userSchema);

/**
 * Execute an operation that reads a User document, mutates it, and saves,
 * retrying on VersionError (concurrent save) or E11000 (duplicate key on
 * first-time upsert race). The operation receives nothing and must perform
 * its own findOne + mutation + save each attempt because the document must
 * be re-fetched fresh on retry to avoid re-writing stale state.
 */
async function saveWithRetry(operation, maxAttempts = 5) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const isVersion = error?.name === "VersionError";
      const isDupKey = error?.code === 11000;
      if (!isVersion && !isDupKey) throw error;
      if (attempt === maxAttempts) throw error;
      await sleep(40 * attempt);
    }
  }
  throw lastError;
}

module.exports = User;
module.exports.saveWithRetry = saveWithRetry;
