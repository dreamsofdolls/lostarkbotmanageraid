"use strict";

/**
 * bot/models/HelpIcon.js
 * Icons of the raid channel board and the /raid-help pages, one per PNG in
 * `assets/help-icons/` (`help_<icon>.png`). `bootstrapHelpEmoji` uploads the
 * files at startup and fills the map; an icon that is not uploaded reads as
 * an empty string, and the text stands without it.
 */

const HELP_ICON_EMOJI_MAP = {};
const ICON_FILE = /^help_[a-z]+$/;

/**
 * @param {string} fileBase
 * @returns {boolean} whether the file belongs to the help icons
 */
function isHelpIcon(fileBase) {
  return ICON_FILE.test(fileBase);
}

/**
 * @param {string} icon icon name without the `help_` prefix
 * @returns {string} `<:name:id>`, or an empty string while the icon is not uploaded
 */
function getHelpIcon(icon) {
  return HELP_ICON_EMOJI_MAP[`help_${icon}`] || "";
}

/**
 * Put an icon before a title or a name.
 * @param {string} icon
 * @param {string} text
 * @returns {string}
 */
function withHelpIcon(icon, text) {
  return `${getHelpIcon(icon)} ${text}`.trim();
}

module.exports = { HELP_ICON_EMOJI_MAP, isHelpIcon, getHelpIcon, withHelpIcon };
