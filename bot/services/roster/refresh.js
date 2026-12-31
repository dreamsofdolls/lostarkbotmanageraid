/**
 * services/roster/refresh.js
 * Stale-roster refresh service: pulls fresh iLvl/CP/class data from
 * lostark.bible for every account whose lastRefreshedAt is past the
 * cooldown window. Used by /raid-status piggyback, /raid-check pre-
 * render, and the /raid-share viewer-scoped paths.
 *
 * Invariants: refresh attempts NEVER block the user-facing render ·
 * stale data is rendered while a background refresh runs. HTTP 429
 * aborts the per-account seed loop immediately so a single rate-
 * limit window doesn't fan out to ~N more bible requests.
 */

const { findAccountByName, hasRosterAccounts } = require("../../utils/user-doc");
const { resolveCombatScore } = require("../../utils/raid/common/text");
const { BIBLE_ERROR_KIND } = require("../auto-manage/bible/error-kinds");
const {
  isBibleRateLimitError,
} = require("../auto-manage/bible/rate-limit");

const ROSTER_REFRESH_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const ROSTER_REFRESH_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const REFRESH_SEED_FAILURE_DETAIL_LIMIT = 3;
// How long the roster card notes a rename or a new character: long enough to
// cross one weekly reset for anyone reading it.
const ROSTER_NOTE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function getErrorMessage(err) {
  return err?.message || String(err || "unknown error");
}

/**
 * Logs why the seeds of one roster gave no refresh: seeds whose roster shared
 * no saved character, an abort on a Bible 429, and the first seed failures.
 * @param {object} outcome
 * @param {string} outcome.accountName - roster name; may be empty
 * @param {number} outcome.zeroOverlapCount - seeds whose roster shared no saved character
 * @param {Array<{seed: string, message: string}>} outcome.seedFailures
 * @param {boolean} outcome.rateLimitedAbort - the seed loop stopped on a 429
 * @param {boolean} outcome.rateLimitedAbortSuppressed - the 429 was a backoff
 *   rejection the Bible limiter already logged
 * @returns {void}
 */
function warnRefreshSeedOutcome({
  accountName,
  zeroOverlapCount,
  seedFailures,
  rateLimitedAbort,
  rateLimitedAbortSuppressed,
}) {
  const roster = `account "${accountName || "(unnamed roster)"}"`;
  if (zeroOverlapCount > 0) {
    console.warn(`[refresh] ${roster} skipped ${zeroOverlapCount} seed(s) with zero overlap - refresh not applied.`);
  }
  if (rateLimitedAbort && !rateLimitedAbortSuppressed) {
    console.warn(`[refresh] ${roster} aborted on first LostArk Bible HTTP 429 - retry after the failure cooldown.`);
  }
  const otherFailures = seedFailures.filter((entry) => !isBibleRateLimitError(entry.message));
  for (const entry of otherFailures.slice(0, REFRESH_SEED_FAILURE_DETAIL_LIMIT)) {
    console.warn(`[refresh] seed "${entry.seed}" failed: ${entry.message}`);
  }
  if (otherFailures.length > REFRESH_SEED_FAILURE_DETAIL_LIMIT) {
    console.warn(
      `[refresh] ${roster} ${otherFailures.length - REFRESH_SEED_FAILURE_DETAIL_LIMIT} additional seed failure(s) suppressed.`
    );
  }
}

/**
 * Build the roster-refresh service. Returns predicates for staleness
 * (`isAccountRefreshStale`, `hasStaleAccountRefreshes`), the cooldown-
 * remaining formatter, and the gather/apply pair callers wrap around
 * their own saveWithRetry loop.
 *
 * @param {object} deps - injected helpers
 * @param {Function} deps.normalizeName - lowercase + trim name normalizer
 * @param {Function} deps.foldName - NFKD diacritic-strip + lowercase
 * @param {Function} deps.getCharacterName - per-char name accessor
 *   (handles legacy `name` vs `charName` field divergence)
 * @param {Function} deps.formatNextCooldownRemaining - "Nm remaining"
 *   formatter shared with /raid-auto-manage cooldown UX
 * @param {Function} deps.buildFetchedRosterIndexes - index builder for
 *   the parsed bible roster (used by the apply phase); its `byCid` map
 *   follows a character renamed in game by its bible character id
 * @param {Function} deps.findFetchedRosterMatchForCharacter - resolves a
 *   saved character against the fresh bible parse by exact or
 *   accent-folded name
 * @param {Function} deps.fetchRosterCharacters - bible HTTP fetcher
 *   (wrapped in the global bibleLimiter at the compose root)
 * @returns {{
 *   isAccountRefreshStale: Function,
 *   hasStaleAccountRefreshes: Function,
 *   formatRosterRefreshCooldownRemaining: Function,
 *   collectStaleAccountRefreshes: Function,
 *   collectAccountRefresh: Function,
 *   applyStaleAccountRefreshes: Function,
 * }}
 */
function createRosterRefreshService(deps) {
  const {
    normalizeName,
    foldName,
    getCharacterName,
    formatNextCooldownRemaining,
    buildFetchedRosterIndexes,
    findFetchedRosterMatchForCharacter,
    fetchRosterCharacters,
    // discordId -> spacing between one roster's automatic refreshes (10
    // minutes for managers, 2 hours otherwise). Without it every roster
    // waits the regular 2 hours.
    getRosterRefreshCooldownMs = null,
  } = deps;
  const staleAccountRefreshInFlight = new Map();
  const cooldownFor = (userDoc) =>
    (typeof getRosterRefreshCooldownMs === "function" && userDoc?.discordId
      ? getRosterRefreshCooldownMs(userDoc.discordId)
      : ROSTER_REFRESH_COOLDOWN_MS);

  // One normalized count map replaces repeated cross-account scans. The apply
  // phase mutates the same representation after each accepted rename so later
  // collision decisions still observe the current roster state.
  function buildAccountNameCounts(accounts) {
    const counts = new Map();
    for (const account of accounts || []) {
      const name = normalizeName(account?.accountName);
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
  }

  function hasOtherAccountWithName(accountNameCounts, account, normalizedName) {
    if (!normalizedName) return false;
    const ownContribution = normalizeName(account?.accountName) === normalizedName ? 1 : 0;
    return (accountNameCounts.get(normalizedName) || 0) > ownContribution;
  }

  function moveAccountNameCount(accountNameCounts, previousName, nextName) {
    if (previousName === nextName) return;
    if (previousName) {
      const previousCount = accountNameCounts.get(previousName) || 0;
      if (previousCount <= 1) accountNameCounts.delete(previousName);
      else accountNameCounts.set(previousName, previousCount - 1);
    }
    if (nextName) {
      accountNameCounts.set(nextName, (accountNameCounts.get(nextName) || 0) + 1);
    }
  }

  // cooldownMs is parameterized so callers with a manager discordId can
  // pass `getRosterRefreshCooldownMs(discordId)` (10m for managers, 2h
  // for regulars). Default keeps the conservative 2h spacing for
  // ambient calls that don't have a viewer in scope.
  function isAccountRefreshStale(account, now = Date.now(), cooldownMs = ROSTER_REFRESH_COOLDOWN_MS) {
    const chars = Array.isArray(account?.characters) ? account.characters : [];
    if (chars.length === 0) return false;

    const lastSuccess = Number(account?.lastRefreshedAt) || 0;
    if ((now - lastSuccess) <= cooldownMs) return false;

    const lastAttempt = Number(account?.lastRefreshAttemptAt) || 0;
    if (lastAttempt > lastSuccess && (now - lastAttempt) < ROSTER_REFRESH_FAILURE_COOLDOWN_MS) {
      return false;
    }

    return true;
  }

  function hasStaleAccountRefreshes(userDoc, now = Date.now(), cooldownMs = cooldownFor(userDoc)) {
    const accounts = Array.isArray(userDoc?.accounts) ? userDoc.accounts : [];
    return accounts.some((account) => isAccountRefreshStale(account, now, cooldownMs));
  }

  function formatRosterRefreshCooldownRemaining(account, cooldownMs = ROSTER_REFRESH_COOLDOWN_MS) {
    const lastSuccess = Number(account?.lastRefreshedAt) || 0;
    const lastAttempt = Number(account?.lastRefreshAttemptAt) || 0;
    if (lastAttempt > lastSuccess) {
      const failureRemain = formatNextCooldownRemaining(
        lastAttempt,
        ROSTER_REFRESH_FAILURE_COOLDOWN_MS
      );
      if (failureRemain) return failureRemain;
    }
    return formatNextCooldownRemaining(lastSuccess, cooldownMs);
  }

  function buildRefreshInFlightKey(userDoc, account) {
    const discordId = String(userDoc?.discordId || "").trim();
    const accountName = normalizeName(account?.accountName);
    if (!discordId || !accountName) return null;
    return `${discordId}:${accountName}`;
  }

  function buildRefreshSearchState(account) {
    const seeds = [];
    const seenSeedNames = new Set();
    const savedNames = new Set();
    const savedFoldedNames = new Set();
    const savedCids = new Set();

    function addSeed(name) {
      const queryName = String(name || "").trim().normalize("NFC");
      const normalizedName = normalizeName(queryName);
      if (normalizedName && !seenSeedNames.has(normalizedName)) {
        seenSeedNames.add(normalizedName);
        seeds.push(queryName);
      }
      return normalizedName;
    }

    addSeed(account?.accountName);
    for (const character of account?.characters || []) {
      const name = getCharacterName(character);
      const normalizedName = addSeed(name);
      if (normalizedName) savedNames.add(normalizedName);
      const foldedName = foldName(name);
      if (foldedName) savedFoldedNames.add(foldedName);
      const cid = Number(character?.bibleCid);
      if (Number.isInteger(cid) && cid > 0) savedCids.add(cid);
    }

    return { seeds, savedNames, savedFoldedNames, savedCids };
  }

  async function collectOneStaleAccountRefresh(account, accountNameCounts) {
    const originalName = account.accountName;
    // Preserve account-first retry order while sharing the same normalized
    // identity used by account lookup. This prevents case/whitespace variants
    // of one character from consuming separate Bible requests. Saved-name
    // overlap indexes are built in the same character pass.
    const { seeds, savedNames, savedFoldedNames, savedCids } = buildRefreshSearchState(account);
    if (seeds.length === 0) {
      return {
        accountName: originalName,
        fetchedChars: null,
        resolvedSeed: null,
        attempted: false,
      };
    }

    let attempted = false;
    let zeroOverlapCount = 0;
    let rateLimitedAbort = false;
    let rateLimitedAbortSuppressed = false;
    const seedFailures = [];
    for (const seed of seeds) {
      try {
        attempted = true;
        const fetched = await fetchRosterCharacters(seed);
        if (!Array.isArray(fetched) || fetched.length === 0) continue;

        const hasOverlap = fetched.some((c) => {
          const cid = Number(c.cid);
          return savedNames.has(normalizeName(c.charName))
            || savedFoldedNames.has(foldName(c.charName))
            || (Number.isInteger(cid) && cid > 0 && savedCids.has(cid));
        });
        if (!hasOverlap) {
          zeroOverlapCount += 1;
          continue;
        }

        let resolvedSeed = null;
        if (originalName !== seed) {
          const normalizedSeed = normalizeName(seed);
          const collides = hasOtherAccountWithName(
            accountNameCounts,
            account,
            normalizedSeed
          );
          if (!collides) resolvedSeed = seed;
        }

        return { accountName: originalName, fetchedChars: fetched, resolvedSeed, attempted };
      } catch (err) {
        const message = getErrorMessage(err);
        seedFailures.push({ seed, message });
        // Bible is rate-limiting THIS host right now. Every remaining
        // seed of this account would hit the same backoff window with no
        // chance of succeeding, so stop here and let the 5-min failure
        // cooldown gate the retry. Without this guard a single rate-
        // limit window burns ~N seeds per account and a thundering-herd
        // of refresh-eligible accounts amplifies the load on bible just
        // when its limiter is trying to shed it.
        if (isBibleRateLimitError(err)) {
          rateLimitedAbort = true;
          rateLimitedAbortSuppressed = err?.isBibleBackoff === true;
          break;
        }
      }
    }

    warnRefreshSeedOutcome({
      accountName: originalName,
      zeroOverlapCount,
      seedFailures,
      rateLimitedAbort,
      rateLimitedAbortSuppressed,
    });

    // Bible answers an unknown character with an empty roster page, so every
    // seed coming back empty without an error means the roster is gone.
    let failureKind = BIBLE_ERROR_KIND.other;
    if (rateLimitedAbort) failureKind = BIBLE_ERROR_KIND.rateLimit;
    else if (attempted && seedFailures.length === 0 && zeroOverlapCount === 0) {
      failureKind = BIBLE_ERROR_KIND.notFound;
    }
    return { accountName: originalName, fetchedChars: null, resolvedSeed: null, attempted, failureKind };
  }

  function collectOneStaleAccountRefreshDeduped(userDoc, account, accountNameCounts) {
    const key = buildRefreshInFlightKey(userDoc, account);
    if (!key) return collectOneStaleAccountRefresh(account, accountNameCounts);

    if (!staleAccountRefreshInFlight.has(key)) {
      const promise = collectOneStaleAccountRefresh(account, accountNameCounts)
        .finally(() => staleAccountRefreshInFlight.delete(key));
      staleAccountRefreshInFlight.set(key, promise);
    }
    return staleAccountRefreshInFlight.get(key);
  }

  async function collectStaleAccountRefreshes(userDoc) {
    if (!hasRosterAccounts(userDoc)) {
      return [];
    }

    const now = Date.now();
    const cooldownMs = cooldownFor(userDoc);
    const staleAccounts = userDoc.accounts.filter((account) => isAccountRefreshStale(account, now, cooldownMs));
    if (staleAccounts.length === 0) return [];

    const accountNameCounts = buildAccountNameCounts(userDoc.accounts);

    const results = await Promise.allSettled(
      staleAccounts.map((account) =>
        collectOneStaleAccountRefreshDeduped(userDoc, account, accountNameCounts)
      )
    );

    const collected = [];
    for (const result of results) {
      if (result.status === "rejected") {
        console.warn(`[refresh] account fetch failed: ${result.reason?.message || result.reason}`);
        continue;
      }
      collected.push(result.value);
    }
    return collected;
  }

  async function collectAccountRefresh(userDoc, accountName) {
    const originalName = String(accountName || "").trim();
    const account = findAccountByName(userDoc, originalName, normalizeName);
    if (!account) {
      return {
        accountName: originalName,
        fetchedChars: null,
        resolvedSeed: null,
        attempted: false,
        missing: true,
      };
    }

    const accountNameCounts = buildAccountNameCounts(userDoc.accounts);
    return collectOneStaleAccountRefreshDeduped(userDoc, account, accountNameCounts);
  }

  // An accent-only name match is a guess; a different known bible character
  // id disproves it (another character on the roster whose name differs only
  // by accents). The saved character then follows its id instead. An exact
  // name match stays authoritative.
  function foldedMatchContradictsCid(matchInfo, character) {
    const fetchedCid = matchInfo.match?.cid;
    return matchInfo.matchType === "folded"
      && Boolean(character.bibleCid && fetchedCid)
      && fetchedCid !== character.bibleCid;
  }

  // A Bible roster also lists characters the player chose not to save, so
  // only an id the roster did not have before counts as new, and the first
  // refresh of a roster only remembers what is there. A roster read without
  // ids (Bible changed its payload) can tell nothing and changes nothing.
  function trackNewRosterCharacters(account, fetched, claimed, now) {
    const fetchedWithIds = fetched.filter((character) => character.cid);
    if (fetchedWithIds.length === 0) return;

    const known = new Set(account.knownBibleCids || []);
    const isFirstRead = known.size === 0;
    const notes = (account.newRosterChars || [])
      .filter((note) => now - Number(note.seenAt) < ROSTER_NOTE_WINDOW_MS)
      .map((note) => ({ name: note.name, seenAt: note.seenAt }));
    for (const character of fetchedWithIds) {
      if (!isFirstRead && !known.has(character.cid) && !claimed.has(character)) {
        notes.push({ name: character.charName, seenAt: now });
      }
      known.add(character.cid);
    }
    account.knownBibleCids = [...known];
    account.newRosterChars = notes;
  }

  function applyFetchedDisplayFields(character, match) {
    character.itemLevel = Number(match.itemLevel) || character.itemLevel;
    character.combatScore = resolveCombatScore(match.combatScore, character.combatScore);
    if (match.className) character.class = match.className;
  }

  /**
   * Pairs each saved character with its fetched copy by name and updates it.
   * @param {object} account - saved account, changed in place
   * @param {object} fetchedIndexes - from buildFetchedRosterIndexes
   * @returns {{claimed: Set<object>, unmatched: object[]}} fetched characters
   *   now paired, and saved characters left without a pair
   */
  function pairSavedCharacters(account, fetchedIndexes) {
    // A rename found by character id never takes a claimed character, so a
    // renamed character the user re-added by hand is not renamed over.
    const claimed = new Set();
    const unmatched = [];
    for (const character of account.characters || []) {
      const matchInfo = findFetchedRosterMatchForCharacter(character, fetchedIndexes);
      if (!matchInfo || foldedMatchContradictsCid(matchInfo, character)) {
        unmatched.push(character);
        continue;
      }

      const match = matchInfo.match;
      claimed.add(match);
      const currentName = getCharacterName(character);
      if (match.charName && currentName !== match.charName) {
        character.name = match.charName;
        character.bibleSerial = null;
        character.bibleCid = null;
        character.bibleRid = null;
      }
      // A differing saved id is kept: the name match stays authoritative,
      // and Auto Sync re-resolves ids that no longer fit.
      if (match.cid && !character.bibleCid) character.bibleCid = match.cid;
      applyFetchedDisplayFields(character, match);
    }
    return { claimed, unmatched };
  }

  /**
   * Renames saved characters whose name left the roster: lostark.bible keeps
   * a character's id through a rename, so each follows its id to the new
   * name. Bible ids, raids, tasks and settings stay as they are.
   * @param {object} account - saved account, changed in place
   * @param {object[]} unmatched - saved characters with no name match
   * @param {object} fetchedIndexes - from buildFetchedRosterIndexes
   * @param {Set<object>} claimed - fetched characters already paired; grows
   * @param {number} now - rename time
   * @returns {void}
   */
  function followRenamesById(account, unmatched, fetchedIndexes, claimed, now) {
    for (const character of unmatched) {
      const match = fetchedIndexes.byCid.get(character.bibleCid);
      if (!match || claimed.has(match)) continue;
      claimed.add(match);
      console.log(
        `[refresh] account "${account.accountName}": "${getCharacterName(character)}" is now "${match.charName}" on lostark.bible (same character id), renamed in place.`
      );
      character.renamedFrom = getCharacterName(character);
      character.renamedAt = now;
      character.name = match.charName;
      applyFetchedDisplayFields(character, match);
    }
  }

  /**
   * Renames the roster to the seed that found it, unless another roster of
   * the user already has that name.
   * @param {object} account - saved account, changed in place
   * @param {?string} resolvedSeed - seed name from the collect step
   * @param {Map<string, number>} accountNameCounts - kept in step with renames
   * @returns {void}
   */
  function adoptResolvedSeedName(account, resolvedSeed, accountNameCounts) {
    if (!resolvedSeed || account.accountName === resolvedSeed) return;
    const normalizedSeed = normalizeName(resolvedSeed);
    if (hasOtherAccountWithName(accountNameCounts, account, normalizedSeed)) return;
    const previousName = normalizeName(account.accountName);
    account.accountName = resolvedSeed;
    moveAccountNameCount(accountNameCounts, previousName, normalizedSeed);
  }

  function applyStaleAccountRefreshes(userDoc, collected) {
    if (!hasRosterAccounts(userDoc)) {
      return false;
    }
    if (!Array.isArray(collected) || collected.length === 0) return false;

    const byName = new Map(
      collected
        .filter((entry) => entry?.accountName)
        .map((entry) => [normalizeName(entry.accountName), entry])
    );

    let didUpdate = false;
    const now = Date.now();
    // Renames are applied sequentially, so keep the counts in sync after each
    // accepted rename to preserve the former fresh-array collision semantics.
    const accountNameCounts = buildAccountNameCounts(userDoc.accounts);

    for (const account of userDoc.accounts) {
      const entry = byName.get(normalizeName(account?.accountName));
      if (!entry || !entry.attempted) continue;

      account.lastRefreshAttemptAt = now;
      didUpdate = true;

      const fetched = entry.fetchedChars;
      if (!Array.isArray(fetched) || fetched.length === 0) continue;

      const fetchedIndexes = buildFetchedRosterIndexes(fetched);
      const { claimed, unmatched } = pairSavedCharacters(account, fetchedIndexes);
      followRenamesById(account, unmatched, fetchedIndexes, claimed, now);
      if (claimed.size === 0) {
        console.warn(
          `[refresh] account "${account.accountName}" fetched ${fetched.length} chars but zero overlap with saved roster - skipping success stamp.`
        );
        continue;
      }

      trackNewRosterCharacters(account, fetched, claimed, now);
      adoptResolvedSeedName(account, entry.resolvedSeed, accountNameCounts);
      account.lastRefreshedAt = now;
    }

    return didUpdate;
  }

  return {
    isAccountRefreshStale,
    hasStaleAccountRefreshes,
    formatRosterRefreshCooldownRemaining,
    collectStaleAccountRefreshes,
    collectAccountRefresh,
    applyStaleAccountRefreshes,
  };
}

/**
 * Timestamp (ms) when a roster account becomes eligible for its next refresh,
 * accounting for both the normal success cooldown and the shorter retry
 * cooldown after a failed attempt.
 * @param {object} account
 * @param {number} [cooldownMs=ROSTER_REFRESH_COOLDOWN_MS]
 * @returns {number}
 */
function getRosterRefreshReadyAtMs(account, cooldownMs = ROSTER_REFRESH_COOLDOWN_MS) {
  const lastSuccess = Number(account?.lastRefreshedAt) || 0;
  const lastAttempt = Number(account?.lastRefreshAttemptAt) || 0;
  const successReadyAt = lastSuccess > 0 ? lastSuccess + cooldownMs : 0;
  const failureReadyAt = lastAttempt > lastSuccess
    ? lastAttempt + ROSTER_REFRESH_FAILURE_COOLDOWN_MS
    : 0;
  return Math.max(successReadyAt, failureReadyAt);
}

module.exports = {
  createRosterRefreshService,
  getRosterRefreshReadyAtMs,
  ROSTER_REFRESH_COOLDOWN_MS,
  ROSTER_NOTE_WINDOW_MS,
};
