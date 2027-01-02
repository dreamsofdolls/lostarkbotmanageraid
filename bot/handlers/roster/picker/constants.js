"use strict";

// Shared by the /raid-add-roster and /raid-edit-roster pickers: how long a
// picker stays open and how many characters it lists.
const SESSION_TTL_MS = 5 * 60 * 1000;
const PICKER_MAX_OPTIONS = 20;

module.exports = {
  SESSION_TTL_MS,
  PICKER_MAX_OPTIONS,
};
