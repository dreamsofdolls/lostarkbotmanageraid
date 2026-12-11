"use strict";

const { RaidLogError } = require("./errors");
const { BIBLE_ORIGIN } = require("../bible-endpoint");

function parsePublicLogUrl(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  // Validate before URL normalization so traversal, credentials, ports and
  // lookalike domains cannot turn into an accepted log address.
  const match = /^https:\/\/lostark\.bible\/logs\/([A-Za-z0-9_-]{1,64})\/?$/.exec(raw);
  if (!match) throw new RaidLogError("invalid_url");
  return { id: match[1], url: `${BIBLE_ORIGIN}/logs/${match[1]}` };
}

function normalizeCharacterName(value) {
  return String(value || "").trim().normalize("NFC").toLowerCase();
}

/**
 * Verify that a fetched Bible profile matches the requested character name.
 * @param {{ name?: string } | null | undefined} profile
 * @param {string} expectedName
 */
function assertMatchingProfile(profile, expectedName) {
  if (!profile?.name || normalizeCharacterName(profile.name) !== normalizeCharacterName(expectedName)) {
    throw new RaidLogError("character_mismatch");
  }
}

/**
 * Split a Bible row label ("1750.83 Name") into its item level and character name.
 * Anonymous labels without an item-level prefix ("Slayer #1") return an empty itemLevel.
 * Keep support-party-crop.js's in-page strip regex in step with this pattern.
 * @param {string} label
 * @returns {{ itemLevel: string, name: string }}
 */
function splitPlayerLabel(label) {
  const text = String(label || "");
  const [, itemLevel = "", name = text] = /^(\d+(?:\.\d+)?)\s+(.+)$/.exec(text) || [];
  return { itemLevel, name };
}

function parseRaidLogSource({ character, url } = {}) {
  const name = typeof character === "string" ? character.trim().normalize("NFC") : "";
  const link = typeof url === "string" ? url.trim() : "";
  if (Boolean(name) === Boolean(link)) throw new RaidLogError("invalid_source");
  if (link) return { url: parsePublicLogUrl(link).url };
  if (name.length > 64 || !/^[\p{L}\p{M}\p{N}]+$/u.test(name)) throw new RaidLogError("invalid_character");
  return { character: name };
}

module.exports = {
  BIBLE_ORIGIN,
  parsePublicLogUrl,
  parseRaidLogSource,
  normalizeCharacterName,
  assertMatchingProfile,
  splitPlayerLabel,
};
