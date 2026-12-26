"use strict";

function parseCustomEmoji(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const match = raw.match(/^<(a?):([^:]+):(\d+)>$/);
  if (!match) return null;
  return {
    animated: match[1] === "a",
    name: match[2],
    id: match[3],
  };
}

/**
 * @param {string} raw custom emoji such as `<:name:id>`
 * @returns {string|null} the address of its picture, or null when it is not a custom emoji
 */
function customEmojiUrl(raw) {
  const emoji = parseCustomEmoji(raw);
  return emoji && `https://cdn.discordapp.com/emojis/${emoji.id}.png`;
}

module.exports = {
  parseCustomEmoji,
  customEmojiUrl,
};
