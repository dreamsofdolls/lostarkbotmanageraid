"use strict";

const MAX_CACHED_IDENTITIES = 500;
const DEFAULT_MATCHED_TTL_MS = 15 * 60 * 1000;
const DEFAULT_UNMATCHED_TTL_MS = 2 * 60 * 1000;

function buildIdentityFingerprint(identity) {
  return Object.entries(identity)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, value]) => `${field}=${String(value ?? "")}`)
    .join("\u0000");
}

function createDiscordIdentityCache({
  User,
  buildDiscordIdentityFields,
  log = console,
  nowFn = () => Date.now(),
  matchedTtlMs = DEFAULT_MATCHED_TTL_MS,
  unmatchedTtlMs = DEFAULT_UNMATCHED_TTL_MS,
  maxEntries = MAX_CACHED_IDENTITIES,
}) {
  if (!User) throw new Error("[user-identity-cache] User model required");
  if (typeof buildDiscordIdentityFields !== "function") {
    throw new Error("[user-identity-cache] buildDiscordIdentityFields required");
  }

  // Bounded fingerprint cache avoids firing a Mongo updateOne on every slash
  // command when a user's Discord username/display name has not changed.
  // Unmatched writes (already up-to-date OR user not yet created) use a shorter
  // TTL so newly onboarded users still populate their identity quickly.
  const recentByDiscordId = new Map();

  function remember(discordId, fingerprint, ttlMs) {
    if (ttlMs <= 0 || maxEntries <= 0) return;
    if (recentByDiscordId.has(discordId)) {
      recentByDiscordId.delete(discordId);
    } else if (recentByDiscordId.size >= maxEntries) {
      const oldestKey = recentByDiscordId.keys().next().value;
      if (oldestKey !== undefined) recentByDiscordId.delete(oldestKey);
    }
    recentByDiscordId.set(discordId, {
      fingerprint,
      expiresAt: nowFn() + ttlMs,
    });
  }

  return async function cacheDiscordIdentityForExistingUser(interaction) {
    const discordId = interaction?.user?.id;
    if (!discordId) return;

    const identity = buildDiscordIdentityFields(interaction);
    if (!Object.values(identity).some(Boolean)) return;

    const fingerprint = buildIdentityFingerprint(identity);
    const cached = recentByDiscordId.get(discordId);
    if (cached && cached.fingerprint === fingerprint && nowFn() < cached.expiresAt) {
      return;
    }

    try {
      const result = await User.updateOne(
        {
          discordId,
          $or: Object.entries(identity).map(([field, value]) => ({
            [field]: { $ne: value },
          })),
        },
        { $set: identity }
      );
      const matched = Number(result?.matchedCount ?? result?.n ?? 0) > 0;
      remember(discordId, fingerprint, matched ? matchedTtlMs : unmatchedTtlMs);
    } catch (err) {
      log.warn(
        `[user-cache] failed to cache Discord identity for ${discordId}:`,
        err?.message || err
      );
    }
  };
}

module.exports = {
  createDiscordIdentityCache,
};
