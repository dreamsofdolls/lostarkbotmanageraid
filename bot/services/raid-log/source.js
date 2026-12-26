"use strict";

const { RaidLogError } = require("./errors");
const { BIBLE_ORIGIN } = require("../bible-endpoint");

/**
 * The public address of a log. Bible's id goes into a link, so anything but a plain id is refused.
 * Ids have 7 characters today; two support logs with ids over 32 would not fit a card's field.
 * @param {unknown} id
 * @returns {{ id: string, url: string }}
 */
function publicLogLink(id) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new RaidLogError("unavailable");
  return { id: String(id), url: `${BIBLE_ORIGIN}/logs/${id}` };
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
 * @param {unknown} input what someone typed as a character name
 * @returns {string} the name, trimmed and in the Unicode form Bible uses
 */
function parseCharacterName(input) {
  const name = typeof input === "string" ? input.trim().normalize("NFC") : "";
  if (!name) throw new RaidLogError("invalid_source");
  if (name.length > 64 || !/^[\p{L}\p{M}\p{N}]+$/u.test(name)) throw new RaidLogError("invalid_character");
  return name;
}

module.exports = { publicLogLink, parseCharacterName, normalizeCharacterName, assertMatchingProfile };
