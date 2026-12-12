// i18n service for RaidManage. Three responsibilities:
//   1. Resolve translation strings via dot-notation key + variable interp.
//   2. Look up a viewer's preferred locale from their User doc, cached
//      in-process so /raid-status (which renders many strings per call)
//      doesn't re-query Mongo per t() invocation.
//   3. Persist a new locale without older reads overwriting its cache value.
//
// Falls back: missing key in target locale → fall back to default
// locale (vi) → fall back to the raw key string. This keeps a typo'd
// key visible in dev output (you'll see "share.grant.foo" instead of
// "" or a thrown error) so the failure is visible during QA.
"use strict";

const {
  TRANSLATIONS,
  SUPPORTED_LANGUAGES,
  DEFAULT_LANGUAGE,
} = require("../../locales");

// First-class locales offered in /raid-language and persisted on User
// docs. Currently vi + jp + en.
const SUPPORTED_CODES = new Set(SUPPORTED_LANGUAGES.map((l) => l.code));
// All locales that exist in TRANSLATIONS. Used to validate t()'s lang
// argument and keep rendering resilient if a future locale is staged
// before becoming first-class.
const KNOWN_LOCALE_CODES = new Set(Object.keys(TRANSLATIONS));

// In-process cache. setUserLanguage publishes successful writes locally.
// Other bot instances need their own invalidation to observe external writes.
const userLanguageCache = new Map();

// Same cache shape but keyed by guildId. Lookups are hot-path inside
// scheduler ticks (cleanup notice / bedtime / wakeup / maintenance /
// world-event / weekly-reset) - scheduled ticks fan out across every
// configured guild, and the cache means each guild's lang is one Mongo
// hit at boot and zero hits per tick afterwards. Invalidated by
// setGuildLanguage when admin runs /raid-channel config action:set-language.
const guildLanguageCache = new Map();
const userLanguageLoads = new Map();
const guildLanguageLoads = new Map();

/**
 * Coerce arbitrary input into a first-class locale code.
 * Used for persistence (user.language) and the /raid-language picker -
 * staged-but-not-first-class locales round-trip down to the default. For
 * t() rendering, see resolveLocale below.
 */
function normalizeLanguage(value) {
  const code = typeof value === "string" ? value.toLowerCase() : "";
  return SUPPORTED_CODES.has(code) ? code : DEFAULT_LANGUAGE;
}

/**
 * Coerce input into ANY known translation locale (vi, jp, en, ...).
 * Used by t() so a /raid-help language:en override can still render EN
 * content. Falls back to default if the code is unknown.
 */
function resolveLocale(value) {
  const code = typeof value === "string" ? value.toLowerCase() : "";
  return KNOWN_LOCALE_CODES.has(code) ? code : DEFAULT_LANGUAGE;
}

function getSupportedLanguages() {
  return SUPPORTED_LANGUAGES;
}

function lookupKey(tree, dottedKey) {
  if (!tree || typeof dottedKey !== "string") return undefined;
  const segments = dottedKey.split(".");
  let cursor = tree;
  for (const seg of segments) {
    if (cursor == null || typeof cursor !== "object") return undefined;
    cursor = cursor[seg];
  }
  return cursor;
}

function applyVars(template, vars) {
  // Arrays (e.g. multi-line notes blocks) interpolate per element so a
  // single t() call can resolve a whole notes block in one shot.
  if (Array.isArray(template)) {
    return vars ? template.map((item) => applyVars(item, vars)) : template;
  }
  if (typeof template !== "string" || !vars) return template;
  // Simple {name} interpolation. Missing var leaves the literal {name}
  // in place so a missing variable remains visible during development.
  return template.replace(/\{(\w+)\}/g, (match, name) => {
    return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
  });
}

/**
 * Resolve a translation key.
 *
 *   t("raid-language.title", "jp") → "🌐 アーティストの言語を変更"
 *   t("share.grant.descriptionUpdate", "vi", {
 *     target: "123", previous: "view", permission: "edit",
 *   }) → "Đổi quyền cho <@123> từ `view` → `edit`. ..."
 *
 * Falls back to vi then to the raw key string.
 */
function t(key, lang = DEFAULT_LANGUAGE, vars = null) {
  // resolveLocale (not normalizeLanguage) so partial locales like `en`
  // can render their own keys without first being rewritten to vi.
  const code = resolveLocale(lang);
  const primary = lookupKey(TRANSLATIONS[code], key);
  if (primary != null) return applyVars(primary, vars);
  if (code !== DEFAULT_LANGUAGE) {
    const fallback = lookupKey(TRANSLATIONS[DEFAULT_LANGUAGE], key);
    if (fallback != null) return applyVars(fallback, vars);
  }
  return key;
}

/**
 * Resolve a key that MAY carry several phrasings, picking one at random.
 *
 * A pool is an object `{ variants: [...] }` - never a bare array. Bare arrays
 * already mean "multi-line block, join with \n" throughout these locales (42 of
 * the 43 array keys are consumed via joinIfArray), so treating any array as a
 * pool would silently render one random line out of a paragraph.
 *
 * Non-pool keys pass straight through to t(), so tPick is a safe drop-in and
 * pools can be introduced one call site at a time.
 *
 *   tPick("raid-sync.doneTitle", "vi")                  → a random phrasing
 *   tPick("raid-sync.doneTitle", "vi", null, {index: 2}) → the 3rd, always
 *
 * @param {string} key - dotted translation key
 * @param {string} [lang] - locale code; falls back like t()
 * @param {Object|null} [vars] - {name} interpolation values
 * @param {{index?: number, random?: () => number}} [opts] - deterministic
 *   selection for tests: `index` wins, else `random` (defaults to Math.random)
 * @returns {string|string[]} the chosen variant, or t()'s result verbatim
 */
function tPick(key, lang = DEFAULT_LANGUAGE, vars = null, opts = {}) {
  const code = resolveLocale(lang);
  const raw =
    lookupKey(TRANSLATIONS[code], key) ??
    (code !== DEFAULT_LANGUAGE ? lookupKey(TRANSLATIONS[DEFAULT_LANGUAGE], key) : undefined);

  const pool =
    raw && !Array.isArray(raw) && typeof raw === "object" && Array.isArray(raw.variants)
      ? raw.variants
      : null;
  if (!pool || pool.length === 0) return t(key, lang, vars);

  const index = Number.isInteger(opts.index)
    ? ((opts.index % pool.length) + pool.length) % pool.length
    : Math.floor((opts.random || Math.random)() * pool.length);
  return applyVars(pool[index], vars);
}

async function getStoredLanguage(id, { cache, pending, Model, idField }) {
  const cached = id ? cache.get(id) : undefined;
  if (!id || cached || !Model) return cached || DEFAULT_LANGUAGE;

  let loads = pending.get(id);
  if (!loads) {
    loads = new Map();
    pending.set(id, loads);
  }
  if (loads.has(Model)) return loads.get(Model).promise;

  const request = { promise: null, replacement: null };
  request.promise = Promise.resolve()
    .then(() => Model.findOne({ [idField]: id }, { language: 1 }).lean())
    .then((doc) => {
      const lang = request.replacement || normalizeLanguage(doc?.language);
      // A cache clear detaches old reads; a saved preference supersedes them.
      if (pending.get(id) === loads) setCacheBounded(cache, id, lang);
      return lang;
    })
    .catch(() => request.replacement || DEFAULT_LANGUAGE)
    .finally(() => {
      loads.delete(Model);
      if (loads.size === 0 && pending.get(id) === loads) pending.delete(id);
    });
  loads.set(Model, request);
  return request.promise;
}

// Cache entries are a few dozen bytes each; a bot on many guilds still
// grows unbounded without a cap. Languages are re-published on every
// change, so evicting the oldest-inserted key bounds memory without
// staleness risk.
const LANGUAGE_CACHE_MAX_ENTRIES = 20000;

function setCacheBounded(cache, id, lang) {
  cache.set(id, lang);
  if (cache.size > LANGUAGE_CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function publishLanguage(id, lang, cache, pending) {
  setCacheBounded(cache, id, lang);
  for (const request of pending.get(id)?.values() || []) request.replacement = lang;
}

/**
 * Cache-first lookup that shares pending reads. Pass UserModel for DI; loading
 * the production model here would create a circular import, so
 * callers pass it in. A `userDoc` of null means the caller found no user
 * document and answers with the default language; leaving `userDoc` out or
 * passing undefined means no snapshot, so the stored language is read.
 * @param {string} discordId
 * @param {object} [options]
 * @param {object} [options.UserModel] - User model used for the stored-language read
 * @param {object|null} [options.userDoc] - already loaded User document; null when the user has none
 * @returns {Promise<string>} a supported language code
 */
async function getUserLanguage(discordId, options = {}) {
  const { UserModel, userDoc } = options;
  if (!discordId) return DEFAULT_LANGUAGE;
  if (userLanguageCache.has(discordId)) return userLanguageCache.get(discordId);
  if (userDoc !== undefined) {
    const lang = normalizeLanguage(userDoc?.language);
    publishLanguage(discordId, lang, userLanguageCache, userLanguageLoads);
    return lang;
  }
  return getStoredLanguage(discordId, {
    cache: userLanguageCache,
    pending: userLanguageLoads,
    Model: UserModel,
    idField: "discordId",
  });
}

/**
 * Read a user's language from the in-process cache only, with no database
 * read, for replies that must go out inside Discord's 3 s window.
 * @param {string} discordId
 * @returns {string} the cached language, or the default when none is cached
 */
function getCachedUserLanguage(discordId) {
  return (discordId && userLanguageCache.get(discordId)) || DEFAULT_LANGUAGE;
}

/**
 * Persist a new locale on the User doc and invalidate the cache. Upserts
 * because a user may pick a language before adding any roster (User doc
 * doesn't exist yet). Returns the resolved code.
 */
async function setUserLanguage(discordId, lang, { UserModel } = {}) {
  const code = normalizeLanguage(lang);
  if (!discordId) return code;
  if (UserModel) {
    await UserModel.updateOne(
      { discordId },
      { $set: { language: code } },
      { upsert: true },
    );
  }
  publishLanguage(discordId, code, userLanguageCache, userLanguageLoads);
  return code;
}

/**
 * Test seam: resets the per-user language cache between test cases. No
 * production caller - production invalidates per user via publishLanguage.
 */
function clearUserLanguageCache() {
  userLanguageCache.clear();
  userLanguageLoads.clear();
}

/**
 * Cache-first per-guild language lookup. Used by every public-broadcast
 * firing site (welcome embed, scheduler announcements, text-parser whisper
 * ack + raid-update reply embed) since broadcasts have no single per-user
 * viewer. Pass an optional GuildConfigModel for DI; production callers wire
 * it from the require'd Mongoose model. Returns DEFAULT_LANGUAGE when:
 *   - guildId is null/undefined (DM context, scheduler tick with no guild)
 *   - GuildConfig doc doesn't exist OR `language` field is missing/null
 *     (legacy guilds before this field landed)
 *   - Mongo lookup throws (degrade gracefully to "vi" rather than failing
 *     a whole announcement)
 */
async function getGuildLanguage(guildId, { GuildConfigModel } = {}) {
  return getStoredLanguage(guildId, {
    cache: guildLanguageCache,
    pending: guildLanguageLoads,
    Model: GuildConfigModel,
    idField: "guildId",
  });
}

/**
 * Persist a new guild language and invalidate the cache. Upserts so a
 * fresh guild with no GuildConfig doc yet still gets the language stamped
 * (followed by a `/raid-channel config action:set` to populate the rest).
 * Returns the resolved code.
 */
async function setGuildLanguage(guildId, lang, { GuildConfigModel } = {}) {
  const code = normalizeLanguage(lang);
  if (!guildId) return code;
  if (GuildConfigModel) {
    await GuildConfigModel.updateOne(
      { guildId },
      { $set: { language: code }, $setOnInsert: { guildId } },
      { upsert: true },
    );
  }
  publishLanguage(guildId, code, guildLanguageCache, guildLanguageLoads);
  return code;
}

module.exports = {
  t,
  tPick,
  getUserLanguage,
  getCachedUserLanguage,
  setUserLanguage,
  clearUserLanguageCache,
  getGuildLanguage,
  setGuildLanguage,
  normalizeLanguage,
  resolveLocale,
  getSupportedLanguages,
  lookupKey,
  applyVars,
  DEFAULT_LANGUAGE,
  SUPPORTED_LANGUAGES,
};
