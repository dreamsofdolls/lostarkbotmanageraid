"use strict";

/**
 * bot/models/RaidLogEmoji.js
 * The /raid-log icons: the segments of a score bar and the support buffs
 * Brand, Atk, Identity and Hyper. The map starts empty; `bootstrapRaidLogEmoji`
 * fills it from `assets/raid-log-icons/` at startup, keyed by file name.
 *
 * A segment is `bar<tier><l|m|r><quarters>`: the tier's lowest percent, the
 * left, middle or right cell, and how many quarters are filled. An empty
 * cell has no tier (`barm0`).
 */

const RAID_LOG_EMOJI_MAP = {};
const ICON_NAME = /^(?:brand|atk|identity|hyper|bar\d*[lmr][0-4])$/;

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
  return RAID_LOG_EMOJI_MAP[name] || "";
}

module.exports = { RAID_LOG_EMOJI_MAP, isRaidLogIcon, getRaidLogEmoji };
