"use strict";

const ROSTER_PICKER_ACTION = Object.freeze({
  // The dropdown: every picked option flips that character.
  pick: "pick",
  cancel: "cancel",
  confirm: "confirm",
});

function parseRosterPickerCustomId(customId) {
  const parts = String(customId || "").split(":");
  return {
    prefix: parts[0] || "",
    action: parts[1] || "",
    sessionId: parts[2] || "",
  };
}

function getRosterPickerRoute(customId, { prefix } = {}) {
  const parsed = parseRosterPickerCustomId(customId);
  if (prefix && parsed.prefix !== prefix) return null;

  const action = Object.hasOwn(ROSTER_PICKER_ACTION, parsed.action)
    ? ROSTER_PICKER_ACTION[parsed.action]
    : null;
  if (!action) return null;

  return {
    prefix: parsed.prefix,
    action,
    sessionId: parsed.sessionId,
  };
}

module.exports = {
  ROSTER_PICKER_ACTION,
  getRosterPickerRoute,
};
