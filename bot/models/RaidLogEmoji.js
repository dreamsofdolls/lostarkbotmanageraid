"use strict";

/**
 * bot/models/RaidLogEmoji.js
 * The /raid-log icons: the segments of a score bar, the scores 0 to 100 as
 * coloured numbers (`score<n>`), the support buffs Brand, Atk, Identity and
 * Hyper, a clock, the class branches (`spec_<name>`), the buttons and menus (`ui_<name>`), and the pieces of a difficulty's
 * coloured tag (`tag_<code><piece>`). The map starts empty; `bootstrapRaidLogEmoji`
 * fills it from `assets/raid-log-icons/` at startup, keyed by file name.
 *
 * A segment is `bar<tier><l|m|r><quarters>`: the tier's lowest percent, the
 * left, middle or right cell, and how many quarters are filled. An empty
 * cell has no tier (`barm0`).
 */

const RAID_LOG_EMOJI_MAP = {};
const ICON_NAME = /^(?:brand|atk|identity|hyper|clock|bar\d*[lmr][0-4]|score\d{1,3}|ui_[a-z]+|spec_[a-z_]+|tag_[a-z]+(?:\d_)?\d)$/;
// Discord allows 32 characters in an emoji name, and the upload adds a hash of seven.
const SPEC_NAME_LENGTH = 20;
// The code and the number of pieces of each difficulty's tag. Embed text has no
// colours, so the word is an image, as the scores are.
const DIFFICULTY_TAGS = new Map(Object.entries({
  Solo: ["solo", 2], Normal: ["normal", 2], Hard: ["hard", 2], Nightmare: ["nightmare", 3],
  "Level 1": ["lv1_", 2], "Level 2": ["lv2_", 2], "Level 3": ["lv3_", 2],
  "Extreme Normal": ["exnormal", 5], "Extreme Hard": ["exhard", 4], "Extreme Nightmare": ["exnightmare", 5],
}));

/**
 * @param {string} name
 * @returns {boolean} whether the name belongs to a /raid-log icon
 */
function isRaidLogIcon(name) {
  return ICON_NAME.test(name);
}

/**
 * @param {string} name icon name, such as "brand" or "bar75m4"
 * @returns {string} `<:name:id>`, or an empty string while the icon is not uploaded
 */
function getRaidLogEmoji(name) {
  // Discord draws an emoji by its id. One short name for all saves about ten characters each,
  // and a card has over a hundred of them in fields of 1024 characters.
  return (RAID_LOG_EMOJI_MAP[name] || "").replace(/:\w+:/, ":em:");
}

/**
 * @param {string} spec class branch as Bible names it, such as "Wind Fury"
 * @returns {string} its emoji, or an empty string for a branch without one
 */
function getSpecEmoji(spec) {
  return getRaidLogEmoji(`spec_${spec.toLowerCase().replace(/[^a-z]+/g, "_").slice(0, SPEC_NAME_LENGTH)}`);
}

/**
 * @param {string} difficulty as Bible names it, such as "Nightmare"
 * @returns {string} its tag in Bible's colour, or the word itself while a piece is missing
 */
function difficultyTag(difficulty) {
  const [code, count] = DIFFICULTY_TAGS.get(difficulty) ?? ["", 0];
  const pieces = Array.from({ length: count }, (_, index) => getRaidLogEmoji(`tag_${code}${index + 1}`));
  return count && pieces.every(Boolean) ? pieces.join("") : difficulty;
}

module.exports = { RAID_LOG_EMOJI_MAP, isRaidLogIcon, getRaidLogEmoji, getSpecEmoji, difficultyTag };
