"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { UI } = require("../bot/utils/raid/common/shared");
const { CLASS_EMOJI_MAP } = require("../bot/models/Class");
const {
  buildRaidChannelDmFallbackText,
  buildRaidChannelErrorHint,
  classifyRaidChannelResult,
  summarizeRaidChannelResults,
} = require("../bot/services/raid/channel-monitor/channel-monitor-results");

const ACT4_SOLO = { raidKey: "armoche", modeKey: "solo", label: "Act 4 Solo", minItemLevel: 1700 };
const FINAL_SOLO = { raidKey: "kazeros", modeKey: "solo", label: "Final Solo", minItemLevel: 1710 };
const FINAL_HARD = { raidKey: "kazeros", modeKey: "hard", label: "Final Hard", minItemLevel: 1730 };
const SERCA_HARD = { raidKey: "serca", modeKey: "hard", label: "Serca Hard", minItemLevel: 1730 };
const SERCA = { raidKey: "serca", modeKey: "hard", label: "Serca", minItemLevel: 1710 };

const ACCOUNTS = [{
  accountName: "Main",
  account: {
    characters: [
      { name: "Qiaoli", class: "Aeromancer", itemLevel: 1742 },
      { name: "Bori", class: "Bard", itemLevel: 1725 },
    ],
  },
}];
const DM_OFF = "_(DM bị tắt; bật \"Allow DMs from server members\" để nhận biên nhận riêng.)_";

function withClassIcons(t) {
  const saved = { Aeromancer: CLASS_EMOJI_MAP.Aeromancer, Bard: CLASS_EMOJI_MAP.Bard };
  CLASS_EMOJI_MAP.Aeromancer = "<:aero:1>";
  CLASS_EMOJI_MAP.Bard = "<:bard:2>";
  t.after(() => Object.assign(CLASS_EMOJI_MAP, saved));
}

const group = (raidMeta, results, statusType = "complete") => ({ raidMeta, statusType, effectiveGates: [], results });
const written = (name) => ({ charName: name.toLowerCase(), displayName: name, matched: true, updated: true });
const already = (name) => ({ charName: name.toLowerCase(), displayName: name, matched: true, alreadyComplete: true });

test("raid-channel result summary groups progress and error outcomes", () => {
  const summary = summarizeRaidChannelResults([
    { charName: "Done", matched: true, updated: true },
    { charName: "Already", matched: true, alreadyComplete: true },
    { charName: "AlreadyReset", matched: true, alreadyReset: true },
    { charName: "Missing", matched: false },
    { charName: "Low", matched: true, ineligibleItemLevel: 1600 },
    { charName: "Errored", error: "save failed" },
  ]);

  assert.equal(summary.hasProgress, true);
  assert.equal(summary.hasErrors, true);
  assert.equal(summary.successCount, 1);
  assert.equal(summary.alreadyCount, 2);
  assert.deepEqual(summary.notFoundResults.map((r) => r.charName), ["Missing"]);
  assert.deepEqual(summary.ineligibleResults.map((r) => r.charName), ["Low"]);
  assert.deepEqual(summary.errorResults.map((r) => r.charName), ["Errored"]);
});

test("the DM fallback is one message for every raid of the post, names with class icons", (t) => {
  withClassIcons(t);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [group(ACT4_SOLO, [written("Qiaoli")]), group(FINAL_SOLO, [written("Qiaoli")])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.equal(content, `${UI.icons.done} <@user-1> đã ghi <:aero:1> **Qiaoli** · Act 4 Solo, Final Solo. ${DM_OFF}`);
});

test("the DM fallback joins written and already-done raids, and uses the info icon when nothing was written", (t) => {
  withClassIcons(t);
  const mixed = buildRaidChannelDmFallbackText({
    resultGroups: [group(ACT4_SOLO, [written("Qiaoli"), written("Bori")]), group(FINAL_SOLO, [written("Qiaoli"), already("Bori")])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });
  const nothingNew = buildRaidChannelDmFallbackText({
    resultGroups: [group(ACT4_SOLO, [already("Qiaoli")])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.equal(
    mixed,
    `${UI.icons.done} <@user-1> đã ghi <:aero:1> **Qiaoli** · Act 4 Solo, Final Solo; <:bard:2> **Bori** · Act 4 Solo. `
      + `<:bard:2> **Bori** · Final Solo đã DONE từ trước. ${DM_OFF}`,
  );
  assert.equal(nothingNew, `${UI.icons.info} <@user-1> <:aero:1> **Qiaoli** · Act 4 Solo đã DONE từ trước. ${DM_OFF}`);
});

test("a character typed twice reads as written once in the DM fallback", (t) => {
  withClassIcons(t);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [group(ACT4_SOLO, [written("Qiaoli"), already("Qiaoli")])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.equal(content, `${UI.icons.done} <@user-1> đã ghi <:aero:1> **Qiaoli** · Act 4 Solo. ${DM_OFF}`);
});

test("the DM fallback words a reset and an already-empty raid", (t) => {
  withClassIcons(t);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [group(SERCA, [
      written("Qiaoli"),
      { charName: "bori", displayName: "Bori", matched: true, alreadyReset: true },
    ], "reset")],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.equal(content, `${UI.icons.reset} <@user-1> đã reset <:aero:1> **Qiaoli** · Serca. <:bard:2> **Bori** · Serca vốn đã trống. ${DM_OFF}`);
});

test("the error hint merges every raid of a character and ends with one note", (t) => {
  withClassIcons(t);
  const low = { charName: "bori", displayName: "Bori", matched: true, updated: false, ineligibleItemLevel: 1725 };
  const content = buildRaidChannelErrorHint({
    resultGroups: [group(FINAL_HARD, [written("Qiaoli"), low]), group(SERCA_HARD, [written("Qiaoli"), low])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
  });

  assert.equal(content, [
    `${UI.icons.warn} Chưa đủ iLvl: <:bard:2> **Bori** (iLvl 1725) · Final Hard (cần 1730+), Serca Hard (cần 1730+)`,
    "_(Các character hợp lệ khác trong post của cậu đã được cập nhật rồi; xem DM để biết chi tiết.)_",
  ].join("\n"));
});

test("the error hint lists failed writes with class icons and not-found names as code", (t) => {
  withClassIcons(t);
  const content = buildRaidChannelErrorHint({
    resultGroups: [group(SERCA_HARD, [
      { charName: "qiaoli", error: "Write conflict", matched: false, updated: false },
      { charName: "Ghost", matched: false },
    ])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
  });

  assert.equal(content, [
    `${UI.icons.warn} Không tìm thấy trong roster: \`Ghost\``,
    `${UI.icons.warn} Lỗi hệ thống khi update: <:aero:1> **Qiaoli** · Serca Hard`,
    "_(Sửa lại rồi post lại nhé, tớ sẽ tự dọn hint cũ.)_",
  ].join("\n"));
  assert.equal(buildRaidChannelErrorHint({ resultGroups: [group(SERCA_HARD, [written("Qiaoli")])], accounts: ACCOUNTS, authorLang: "vi", UI }), null);
});

test("a missing name typed twice in different case is listed once in the hint", () => {
  const content = buildRaidChannelErrorHint({
    resultGroups: [group(SERCA_HARD, [{ charName: "Ghost", matched: false }, { charName: "ghost", matched: false }])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
  });

  assert.equal(content.split("\n")[0], `${UI.icons.warn} Không tìm thấy trong roster: \`Ghost\``);
});

// Thirty characters with a full-length class emoji push both channel texts
// past Discord's 2000-character message limit.
const LONG_EMOJI = "<:bard_class_icon:1234567890123456789>";
const ALT_NAMES = Array.from({ length: 30 }, (_, i) => `Alt${i}`);
const ALT_ACCOUNTS = [{
  accountName: "Main",
  account: { characters: ALT_NAMES.map((name) => ({ name, class: "Bard", itemLevel: 1740 })) },
}];

function withLongBardIcon(t) {
  const saved = CLASS_EMOJI_MAP.Bard;
  CLASS_EMOJI_MAP.Bard = LONG_EMOJI;
  t.after(() => { CLASS_EMOJI_MAP.Bard = saved; });
}

test("a DM fallback past Discord's limit drops whole entries and keeps the DM note", (t) => {
  withLongBardIcon(t);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [ACT4_SOLO, FINAL_SOLO, SERCA_HARD].map((raidMeta) => group(raidMeta, ALT_NAMES.map(written))),
    accounts: ALT_ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.ok(content.length <= 2000);
  assert.ok(content.startsWith(`${UI.icons.done} <@user-1> đã ghi ${LONG_EMOJI} **Alt0** · Act 4 Solo, Final Solo, Serca Hard; `));
  assert.ok(content.endsWith(`Serca Hard…. ${DM_OFF}`));
});

test("an error hint past Discord's limit drops whole lines and keeps the note", (t) => {
  withLongBardIcon(t);
  const low = (name) => ({ charName: name.toLowerCase(), displayName: name, matched: true, updated: false, ineligibleItemLevel: 1700 });
  const content = buildRaidChannelErrorHint({
    resultGroups: [FINAL_HARD, SERCA_HARD].map((raidMeta) => group(raidMeta, ALT_NAMES.map(low))),
    accounts: ALT_ACCOUNTS,
    authorLang: "vi",
    UI,
  });
  const lines = content.split("\n");

  assert.ok(content.length <= 2000);
  assert.equal(lines[0], `${UI.icons.warn} Chưa đủ iLvl: ${LONG_EMOJI} **Alt0** (iLvl 1700) · Final Hard (cần 1730+), Serca Hard (cần 1730+)`);
  assert.ok(lines.at(-2).endsWith("Serca Hard (cần 1730+)…"));
  assert.equal(lines.at(-1), "_(Sửa lại rồi post lại nhé, tớ sẽ tự dọn hint cũ.)_");
});

// `done` posts a raid without a mode; the writer reports the mode it found for
// each character in resolvedRaidMeta, with the catalog label.
const FINAL_DONE = { raidKey: "kazeros", modeKey: null, label: "Final", raidDisplayName: "Final", minItemLevel: 0, useCurrentMode: true };
const inMode = (result, modeKey, minItemLevel) => ({
  ...result,
  resolvedRaidMeta: { raidKey: "kazeros", modeKey, label: `Kazeros ${modeKey[0].toUpperCase()}${modeKey.slice(1)}`, minItemLevel },
});

test("a done post names each character's raid in the mode the writer found, as typed", (t) => {
  withClassIcons(t);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [group(FINAL_DONE, [inMode(written("Qiaoli"), "hard", 1730), inMode(written("Bori"), "normal", 1710)])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
  });

  assert.equal(content, `${UI.icons.done} <@user-1> đã ghi <:aero:1> **Qiaoli** · Final Hard; <:bard:2> **Bori** · Final Normal. ${DM_OFF}`);
});

test("a done post names the found mode's item-level floor, and the bare raid when the write failed first", (t) => {
  withClassIcons(t);
  const low = inMode({ charName: "bori", displayName: "Bori", matched: true, updated: false, ineligibleItemLevel: 1725 }, "hard", 1730);
  const failed = { charName: "qiaoli", error: "Write conflict", matched: false, updated: false };
  const content = buildRaidChannelErrorHint({
    resultGroups: [group(FINAL_DONE, [failed, low])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
  });

  assert.deepEqual(content.split("\n").slice(0, 2), [
    `${UI.icons.warn} Chưa đủ iLvl: <:bard:2> **Bori** (iLvl 1725) · Final Hard (cần 1730+)`,
    `${UI.icons.warn} Lỗi hệ thống khi update: <:aero:1> **Qiaoli** · Final`,
  ]);
});

test("the DM fallback cuts an over-long post on a whole character", () => {
  // One part with no "; " in it leaves the cut no boundary, so it falls at
  // the limit, here inside an emoji.
  const longPart = `${"x".repeat(1998)}😀tail`;
  const fakeT = (key, lang, vars) => ({
    "text-parser.dmFallback": vars?.parts,
    "text-parser.dmFallbackWritten": longPart,
    "text-parser.dmFallbackSeparator": "; ",
  }[key]);
  const content = buildRaidChannelDmFallbackText({
    resultGroups: [group(ACT4_SOLO, [written("Qiaoli")])],
    accounts: ACCOUNTS,
    authorLang: "vi",
    UI,
    userId: "user-1",
    t: fakeT,
  });

  assert.equal(content, `${"x".repeat(1998)}…`);
});

test("classifyRaidChannelResult classifies all five outcomes and keeps errored results out of ineligible", () => {
  assert.equal(classifyRaidChannelResult({ matched: true, updated: true, alreadyComplete: true }), "updated");
  assert.equal(classifyRaidChannelResult({ matched: true, updated: true, error: "save failed" }), "errored");
  assert.equal(classifyRaidChannelResult({ matched: true, authLost: true }), "errored");
  assert.equal(classifyRaidChannelResult({ matched: true, alreadyComplete: true }), "already");
  assert.equal(classifyRaidChannelResult({ matched: true, alreadyReset: true }), "already");
  assert.equal(classifyRaidChannelResult({ matched: false }), "notFound");
  assert.equal(classifyRaidChannelResult({ matched: true, ineligibleItemLevel: 1600 }), "ineligible");

  const summary = summarizeRaidChannelResults([
    { charName: "AuthFail", matched: true, authLost: true },
    { charName: "ErrMatched", matched: true, error: "save failed" },
    { charName: "Low", matched: true, ineligibleItemLevel: 1600 },
  ]);
  assert.deepEqual(summary.errorResults.map((r) => r.charName), ["AuthFail", "ErrMatched"]);
  assert.deepEqual(summary.ineligibleResults.map((r) => r.charName), ["Low"]);
});
