"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { publicLogLink, parseCharacterName, assertMatchingProfile } = require("../bot/services/raid-log/source");

test("a typed name is trimmed with its accents kept; anything but one plain name is refused", () => {
  assert.equal(parseCharacterName("  SátuRn  "), "SátuRn");
  for (const input of [undefined, null, 5, "  "]) assert.throws(() => parseCharacterName(input), { code: "invalid_source" });
  for (const name of ["../logs/a", "two names", "https://example.com", "a".repeat(65), "name\nother"]) {
    assert.throws(() => parseCharacterName(name), { code: "invalid_character" });
  }
});

test("a log link is built only from a plain Bible id", () => {
  assert.deepEqual(publicLogLink("zEn59i4"), { id: "zEn59i4", url: "https://lostark.bible/logs/zEn59i4" });
  assert.equal(publicLogLink("a".repeat(36)).id.length, 36);
  for (const id of ["../bad", "a/b", "a?b", "a)b", "a b", "a\n", "", "a".repeat(37)]) assert.throws(() => publicLogLink(id), { code: "unavailable" }, JSON.stringify(id));
});

test("assertMatchingProfile handles Unicode forms and missing names", () => {
  assert.doesNotThrow(() => assertMatchingProfile({ name: "SátuRn" }, "sát\u0075rn"));
  assert.throws(() => assertMatchingProfile({ name: "Other" }, "Qiylyn"), { code: "character_mismatch" });
  assert.throws(() => assertMatchingProfile({}, "Qiylyn"), { code: "character_mismatch" });
  assert.throws(() => assertMatchingProfile(null, "Qiylyn"), { code: "character_mismatch" });
});
