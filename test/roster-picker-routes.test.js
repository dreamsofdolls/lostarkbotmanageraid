"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ROSTER_PICKER_ACTION,
  getRosterPickerRoute,
} = require("../bot/handlers/roster/picker/picker-routes");

test("roster picker routes classify common picker actions", () => {
  assert.deepEqual(getRosterPickerRoute("add-roster:cancel:abc", { prefix: "add-roster" }), {
    prefix: "add-roster",
    action: ROSTER_PICKER_ACTION.cancel,
    sessionId: "abc",
  });
  assert.deepEqual(getRosterPickerRoute("edit-roster:confirm:def", { prefix: "edit-roster" }), {
    prefix: "edit-roster",
    action: ROSTER_PICKER_ACTION.confirm,
    sessionId: "def",
  });
});

test("roster picker routes reject another picker's prefix and an unknown action", () => {
  assert.equal(getRosterPickerRoute("edit-roster:pick:sess1", { prefix: "add-roster" }), null);
  assert.equal(getRosterPickerRoute("edit-roster:nope:sess1", { prefix: "edit-roster" }), null);
  // A button of the card from before the menu: its session is long closed.
  assert.equal(getRosterPickerRoute("add-roster:toggle:sess1:6", { prefix: "add-roster" }), null);
});

test("roster picker routes parse the dropdown pick action", () => {
  assert.deepEqual(getRosterPickerRoute("add-roster:pick:abc", { prefix: "add-roster" }), {
    prefix: "add-roster",
    action: "pick",
    sessionId: "abc",
  });
});
