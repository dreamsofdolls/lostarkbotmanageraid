/**
 * Account-scoped Bible metadata and log gathering for auto-manage.
 *
 * Invariant: character jobs from one account share fallback seed order,
 * in-flight roster fetches, and derived roster indexes. Character log work
 * remains bounded by AUTO_MANAGE_GATHER_CHARACTER_CONCURRENCY.
 */

"use strict";

const {
  AUTO_MANAGE_GATHER_CHARACTER_CONCURRENCY,
  PUBLIC_LOG_DISABLED_REPROBE_MS,
} = require("../support/constants");
const {
  filterLogsForCharacter,
  mapWithConcurrency,
} = require("../support/helpers");
const {
  isBibleRateLimitError,
} = require("../../bible/rate-limit");
const {
  isRosterMismatchError,
} = require("../../bible/error-kinds");

function defaultWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Compose the auto-manage gather pipeline from its Bible and roster helpers.
 * @param {object} deps - injected runtime dependencies
 * @param {Function} deps.autoManageEntryKey - builds a stable account/character key
 * @param {Function} deps.buildFetchedRosterIndexes - indexes one fetched roster
 * @param {Function} deps.fetchBibleCharacterMetaWithLimiter - rate-limited metadata fetch
 * @param {Function} deps.fetchBibleLogsSinceWeekReset - weekly log fetch
 * @param {Function} deps.fetchRosterCharacters - roster fallback fetch
 * @param {Function} deps.findFetchedRosterMatchForCharacter - saved/fetched matcher
 * @param {Function} deps.getCharacterClass - saved character class accessor
 * @param {Function} deps.getCharacterName - saved character name accessor
 * @param {Function} deps.normalizeName - name normalizer
 * @param {Function} [deps.nowMs] - injectable clock for public-log reprobes
 * @returns {{ gatherAutoManageLogsForUserDoc: Function }} gather operations
 */
function createAutoManageGatherer({
  autoManageEntryKey,
  buildFetchedRosterIndexes,
  fetchBibleCharacterMetaWithLimiter,
  fetchBibleLogsSinceWeekReset,
  fetchRosterCharacters,
  findFetchedRosterMatchForCharacter,
  getCharacterClass,
  getCharacterName,
  normalizeName,
  nowMs = () => Date.now(),
}) {
  function buildRosterFallbackSeeds(account) {
    const seeds = [];
    const seen = new Set();
    if (account?.accountName) {
      seeds.push(account.accountName);
      seen.add(account.accountName);
    }
    for (const c of account?.characters || []) {
      const name = getCharacterName(c);
      if (name && !seen.has(name)) {
        seeds.push(name);
        seen.add(name);
      }
    }
    return seeds;
  }

  function buildRosterFallbackContext(account) {
    // Separate caches share both the in-flight I/O promise and its derived CPU
    // index across concurrent character jobs without conflating the two values.
    return {
      seeds: buildRosterFallbackSeeds(account),
      fetchCache: new Map(),
      indexCache: new Map(),
    };
  }

  async function resolveBibleCharacterMetaViaRoster(
    character,
    { seeds, fetchCache, indexCache }
  ) {
    for (const seed of seeds) {
      const cacheKey = normalizeName(seed);
      if (!fetchCache.has(cacheKey)) {
        fetchCache.set(
          cacheKey,
          fetchRosterCharacters(seed).catch((err) => {
            if (isBibleRateLimitError(err)) throw err;
            console.warn(
              `[auto-manage] roster fallback seed "${seed}" failed:`,
              err?.message || err
            );
            return null;
          })
        );
      }
      const fetched = await fetchCache.get(cacheKey);
      if (!Array.isArray(fetched) || fetched.length === 0) continue;

      if (!indexCache.has(cacheKey)) {
        indexCache.set(cacheKey, buildFetchedRosterIndexes(fetched));
      }
      const matchInfo = findFetchedRosterMatchForCharacter(
        character,
        indexCache.get(cacheKey)
      );
      const canonicalName = matchInfo?.match?.charName;
      if (!canonicalName) continue;

      let meta;
      try {
        meta = await fetchBibleCharacterMetaWithLimiter(canonicalName);
      } catch (err) {
        if (isBibleRateLimitError(err)) throw err;
        console.warn(
          `[auto-manage] roster fallback canonical meta for "${canonicalName}" failed:`,
          err?.message || err
        );
        continue;
      }
      return {
        canonicalName,
        meta,
        matchType: matchInfo.matchType,
        seed,
      };
    }

    return null;
  }

  async function resolveBibleMetaForEntry(character, entry, rosterFallbackContext) {
    try {
      const meta = await fetchBibleCharacterMetaWithLimiter(entry.charName);
      return { meta, canonicalName: null, source: "direct" };
    } catch (directErr) {
      if (isBibleRateLimitError(directErr)) throw directErr;
      const resolved = await resolveBibleCharacterMetaViaRoster(
        character,
        rosterFallbackContext
      );
      if (!resolved) throw directErr;
      return {
        meta: resolved.meta,
        canonicalName: resolved.canonicalName,
        source: `roster seed "${resolved.seed}" (${resolved.matchType} match)`,
      };
    }
  }

  async function refreshLogsForEntry({
    character,
    entry,
    rosterFallbackContext,
    weekResetStart,
    logPagingOptions = null,
  }) {
    const resolved = await resolveBibleMetaForEntry(
      character,
      entry,
      rosterFallbackContext
    );
    const meta = resolved.meta;
    entry.meta = { sn: meta.sn, cid: meta.cid, rid: meta.rid };
    if (resolved.canonicalName) entry.canonicalName = resolved.canonicalName;
    return fetchBibleLogsSinceWeekReset({
      serial: meta.sn,
      cid: meta.cid,
      rid: meta.rid,
      className: entry.className,
      weekResetStart,
      ...(logPagingOptions || {}),
    });
  }

  async function gatherAutoManageLogsForCharacter(
    account,
    character,
    weekResetStart,
    rosterFallbackContext,
    logPagingOptions = null
  ) {
    const charName = getCharacterName(character);
    const entry = {
      accountName: account.accountName,
      charName,
      entryKey: autoManageEntryKey(account.accountName, charName),
      className: getCharacterClass(character),
      meta: null,
      canonicalName: null,
      logs: null,
      error: null,
    };

    try {
      let serial = character.bibleSerial;
      let cid = character.bibleCid;
      let rid = character.bibleRid;
      const usedCachedMeta = Boolean(serial && cid && rid);
      if (!usedCachedMeta) {
        const resolved = await resolveBibleMetaForEntry(
          character,
          entry,
          rosterFallbackContext
        );
        if (resolved.canonicalName) {
          entry.canonicalName = resolved.canonicalName;
          console.warn(
            `[auto-manage] resolved bible meta for "${entry.charName}" via ${resolved.source} as "${resolved.canonicalName}".`
          );
        }
        const meta = resolved.meta;
        serial = meta.sn;
        cid = meta.cid;
        rid = meta.rid;
        entry.meta = { sn: serial, cid, rid };
      }

      let refreshedMeta = false;
      try {
        entry.logs = await fetchBibleLogsSinceWeekReset({
          serial,
          cid,
          rid,
          className: entry.className,
          weekResetStart,
          ...(logPagingOptions || {}),
        });
      } catch (logsErr) {
        if (!usedCachedMeta || !isRosterMismatchError(logsErr)) throw logsErr;
        console.warn(
          `[auto-manage] bible metadata for "${entry.charName}" rejected by roster check (HTTP 400); refreshing metadata.`
        );
        refreshedMeta = true;
        entry.logs = await refreshLogsForEntry({
          character,
          entry,
          rosterFallbackContext,
          weekResetStart,
          logPagingOptions,
        });
      }

      let filteredLogs = filterLogsForCharacter(
        entry.logs,
        entry.canonicalName || entry.charName,
        normalizeName
      );
      if (filteredLogs.mismatchedNames.length > 0 && filteredLogs.logs.length > 0) {
        console.warn(
          `[auto-manage] bible logs for "${entry.charName}" included other character(s): ${filteredLogs.mismatchedNames.join(", ")}; filtering them out.`
        );
      }
      if (
        !refreshedMeta &&
        filteredLogs.hadNamedLogs &&
        filteredLogs.logs.length === 0 &&
        filteredLogs.mismatchedNames.length > 0
      ) {
        console.warn(
          `[auto-manage] bible metadata for "${entry.charName}" returned only other character log(s): ${filteredLogs.mismatchedNames.join(", ")}; refreshing metadata.`
        );
        entry.logs = await refreshLogsForEntry({
          character,
          entry,
          rosterFallbackContext,
          weekResetStart,
          logPagingOptions,
        });
        filteredLogs = filterLogsForCharacter(
          entry.logs,
          entry.canonicalName || entry.charName,
          normalizeName
        );
        if (filteredLogs.mismatchedNames.length > 0 && filteredLogs.logs.length > 0) {
          console.warn(
            `[auto-manage] refreshed bible logs for "${entry.charName}" still included other character(s): ${filteredLogs.mismatchedNames.join(", ")}; filtering them out.`
          );
        }
      }
      entry.logs = filteredLogs.logs;
    } catch (err) {
      entry.error = err?.message || String(err);
      if (!err?.isBibleBackoff) {
        console.warn(
          `[auto-manage] gather for ${entry.charName} failed:`,
          err?.message || err
        );
      }
    }
    return entry;
  }

  async function gatherAutoManageLogsForUserDoc(userDoc, weekResetStart, options = {}) {
    const includeEntryKeys = options?.includeEntryKeys
      ? new Set(options.includeEntryKeys)
      : null;
    const jobs = [];
    const now = nowMs();

    for (const account of userDoc.accounts || []) {
      // Context remains account-scoped so every job for this account shares
      // fallback work while independent accounts retain their own seed order.
      const rosterFallbackContext = buildRosterFallbackContext(account);
      for (const character of account.characters || []) {
        const entryKey = autoManageEntryKey(account.accountName, getCharacterName(character));
        if (includeEntryKeys && !includeEntryKeys.has(entryKey)) continue;

        // A character flagged "Logs not enabled" is re-probed at most once per
        // PUBLIC_LOG_DISABLED_REPROBE_MS, so it does not cost a Bible request on
        // every sync, yet a flip back to public shows up within a day. An
        // explicit includeEntryKeys selection (the /raid-check Sync of pending
        // characters) skips the gate; it is the only way to re-probe sooner.
        const flaggedAt = character.publicLogDisabledAt
          ? new Date(character.publicLogDisabledAt).getTime()
          : 0;
        if (
          !includeEntryKeys &&
          character.publicLogDisabled &&
          flaggedAt > 0 &&
          now - flaggedAt < PUBLIC_LOG_DISABLED_REPROBE_MS
        ) {
          continue;
        }
        jobs.push({ account, character, rosterFallbackContext });
      }
    }

    const rawConcurrency = Number(options?.concurrency);
    const concurrency = Number.isInteger(rawConcurrency) && rawConcurrency > 0
      ? rawConcurrency
      : AUTO_MANAGE_GATHER_CHARACTER_CONCURRENCY;
    const requestGapMs = Number(options?.requestGapMs) > 0
      ? Number(options.requestGapMs)
      : 0;
    const sleep = typeof options?.waitFn === "function" ? options.waitFn : defaultWait;
    const logPagingOptions = requestGapMs > 0
      ? { requestGapMs, waitFn: sleep }
      : null;
    let rateLimited = false;

    return mapWithConcurrency(
      jobs,
      concurrency,
      async ({ account, character, rosterFallbackContext }, index) => {
        // Once a 429 opens the shared backoff, later jobs fail immediately so
        // sleeping between them only wastes lease time.
        if (index > 0 && requestGapMs > 0 && !rateLimited) {
          await sleep(requestGapMs);
        }
        const entry = await gatherAutoManageLogsForCharacter(
          account,
          character,
          weekResetStart,
          rosterFallbackContext,
          logPagingOptions
        );
        if (entry.error && isBibleRateLimitError(entry.error)) {
          rateLimited = true;
        }
        return entry;
      }
    );
  }

  return {
    gatherAutoManageLogsForUserDoc,
  };
}

module.exports = {
  createAutoManageGatherer,
};
