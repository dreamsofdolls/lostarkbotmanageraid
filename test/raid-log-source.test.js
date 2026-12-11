"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseRaidLogSource, assertMatchingProfile, splitPlayerLabel } = require("../bot/services/raid-log/source");

test("source requires exactly one valid name or public log URL, preserving Unicode accents", () => {
  assert.deepEqual(parseRaidLogSource({ character: "  SátuRn  " }), { character: "SátuRn" });
  assert.deepEqual(parseRaidLogSource({ url: "https://lostark.bible/logs/ABC/" }), { url: "https://lostark.bible/logs/ABC" });
  for (const input of [{}, { character: "  " }, { character: "Saturn", url: "https://lostark.bible/logs/ABC" }]) {
    assert.throws(() => parseRaidLogSource(input), { code: "invalid_source" });
  }
  for (const character of ["../logs/a", "two names", "https://example.com", "a".repeat(65), "name\nother"]) {
    assert.throws(() => parseRaidLogSource({ character }), { code: "invalid_character" });
  }
});

test("assertMatchingProfile and splitPlayerLabel handle Unicode names, missing names, and anonymous rows", () => {
  assert.doesNotThrow(() => assertMatchingProfile({ name: "SátuRn" }, "sát\u0075rn"));
  assert.throws(() => assertMatchingProfile({ name: "Other" }, "Qiylyn"), { code: "character_mismatch" });
  assert.throws(() => assertMatchingProfile({}, "Qiylyn"), { code: "character_mismatch" });
  assert.throws(() => assertMatchingProfile(null, "Qiylyn"), { code: "character_mismatch" });

  assert.deepEqual(splitPlayerLabel("1773.33 Paladin #1"), { itemLevel: "1773.33", name: "Paladin #1" });
  assert.deepEqual(splitPlayerLabel("1760 Qiylyn"), { itemLevel: "1760", name: "Qiylyn" });
  assert.deepEqual(splitPlayerLabel("Slayer #1"), { itemLevel: "", name: "Slayer #1" });
});
