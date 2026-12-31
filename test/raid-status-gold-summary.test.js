"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildGoldReceiveSummaryNotice,
  buildModeSummaryNotice,
  buildVisibilitySummaryNotice,
} = require("../bot/handlers/raid-status/gold/gold-summary");
const {
  RAID_VISIBILITY_HIDE_ALL,
} = require("../bot/handlers/raid-status/gold/gold-actions");

const fakeClassEmoji = (className) => (className ? `[${className}]` : "");

function modeEntry(name, className, itemLevel, outcomes) {
  return {
    name,
    className,
    missing: false,
    itemLevel,
    outcomes: outcomes.map(([raidKey, modeKey, outcome, minItemLevel = 0]) => ({
      raidKey, modeKey, outcome, minItemLevel,
    })),
  };
}

function modeNotice(results, collapsed = []) {
  return buildModeSummaryNotice({
    result: { ok: true, denied: false, results },
    collapsed,
    lang: "vi",
    getClassEmoji: fakeClassEmoji,
  });
}

// The spec example: Kazeros, Serca and Belgardin to Hard for three characters.
const SPEC_EXAMPLE = [
  modeEntry("Soulrano", "Destroyer", 1771, [
    ["kazeros", "hard", "immediate", 1730],
    ["serca", "hard", "immediate", 1730],
    ["belgardin", "hard", "immediate", 1770],
  ]),
  modeEntry("Nailaduk", "Bard", 1772, [
    ["kazeros", "hard", "immediate", 1730],
    ["serca", "hard", "deferred", 1730],
    ["belgardin", "hard", "deferred", 1770],
  ]),
  modeEntry("Priscilladuk", "Paladin", 1765, [
    ["kazeros", "hard", "immediate", 1730],
    ["serca", "hard", "immediate", 1730],
    ["belgardin", "hard", "ineligible", 1770],
  ]),
];

test("mode summary groups raids by outcome per character", () => {
  const notice = modeNotice(SPEC_EXAMPLE);
  assert.equal(notice.kind, "done");
  assert.equal(notice.title, "Đổi độ khó xong cho 3 con");
  const lines = notice.description.split("\n");
  assert.equal(lines[0], "[Destroyer] **Soulrano**: Kazeros, Serca, Belgardin → Hard · đổi ngay");
  assert.equal(
    lines[1],
    "[Bard] **Nailaduk**: Kazeros → Hard · đổi ngay; Serca, Belgardin → Hard · sau reset"
  );
  assert.equal(lines[2], "[Paladin] **Priscilladuk**: Kazeros, Serca → Hard · đổi ngay");
  assert.match(lines[3], /Priscilladuk · Belgardin Hard cần 1770 \(đang 1765\)/);
  assert.equal(lines.length, 4);
});

test("mode summary title counts only characters with a change", () => {
  const notice = modeNotice([
    modeEntry("Soulrano", "Destroyer", 1771, [["serca", "hard", "noop", 1730]]),
    modeEntry("Nailaduk", "Bard", 1772, [["serca", "hard", "immediate", 1730]]),
  ]);
  assert.equal(notice.title, "Đổi độ khó xong cho 1 con");
  assert.doesNotMatch(notice.description, /Soulrano/);
  assert.equal(notice.description, "[Bard] **Nailaduk**: Serca → Hard · đổi ngay");
});

test("mode summary names a cancelled queued change", () => {
  const notice = modeNotice([
    modeEntry("Soulrano", "Destroyer", 1771, [["horizon", null, "cancelled", 0]]),
  ]);
  assert.equal(notice.description, "[Destroyer] **Soulrano**: Horizon: huỷ hẹn");
});

test("mode summary with only ineligible picks warns that nothing changed", () => {
  const notice = modeNotice([
    modeEntry("Soulrano", "Destroyer", 1771, [["belgardin", "nightmare", "ineligible", 1780]]),
    modeEntry("Nailaduk", "Bard", 1772, [["belgardin", "nightmare", "ineligible", 1780]]),
  ]);
  assert.equal(notice.kind, "input");
  assert.equal(notice.title, "Chưa đổi được gì");
  assert.match(notice.description, /Soulrano · Belgardin Nightmare cần 1780 \(đang 1771\)/);
  assert.match(notice.description, /Nailaduk · Belgardin Nightmare cần 1780 \(đang 1772\)/);
});

test("mode summary with only no-op picks sends no notice", () => {
  assert.equal(modeNotice([
    modeEntry("Soulrano", "Destroyer", 1771, [["serca", "hard", "noop", 1730]]),
  ]), null);
});

test("mode summary names the mode kept when one raid got two picks", () => {
  const notice = modeNotice(
    [modeEntry("Soulrano", "Destroyer", 1771, [["belgardin", "hard", "immediate", 1770]])],
    [{ raidKey: "belgardin", keptModeKey: "hard", droppedModeKeys: ["normal"] }]
  );
  assert.match(notice.description, /Belgardin.*lấy Hard/);
});

test("mode summary names characters missing from the roster", () => {
  const notice = modeNotice([
    modeEntry("Soulrano", "Destroyer", 1771, [["serca", "hard", "immediate", 1730]]),
    { name: "Ghostchar", className: "", missing: true, itemLevel: 0, outcomes: [] },
  ]);
  assert.match(notice.description, /Ghostchar/);
});

function goldEntry(name, className, status, { added = [], removed = [], kept = [], skipped = [] } = {}) {
  return { name, className, status, added, removed, kept, skipped };
}

function goldNotice(results, receive, ignoredTicks = false) {
  return buildGoldReceiveSummaryNotice({
    result: { ok: true, denied: false, results },
    receive,
    ignoredTicks,
    lang: "vi",
    getClassEmoji: fakeClassEmoji,
  });
}

test("gold summary lists the ticked set and each character's raids in and out", () => {
  const moved = { added: ["horizon"], removed: ["belgardin"], kept: ["kazeros", "serca", "horizon"] };
  const notice = goldNotice([
    goldEntry("Soulrano", "Destroyer", "changed", moved),
    goldEntry("Nailaduk", "Bard", "changed", moved),
    goldEntry("Priscilladuk", "Paladin", "changed", moved),
  ], { kind: "set", raidKeys: ["horizon", "serca", "kazeros"] });
  assert.equal(notice.kind, "done");
  assert.equal(notice.title, "Gold nhận đổi xong cho 3 con");
  assert.deepEqual(notice.description.split("\n"), [
    "Nhận gold: **Kazeros · Serca · Horizon**",
    "[Destroyer] **Soulrano**: Horizon vào, Belgardin ra",
    "[Bard] **Nailaduk**: Horizon vào, Belgardin ra",
    "[Paladin] **Priscilladuk**: Horizon vào, Belgardin ra",
  ]);
});

test("gold summary for fewer than three ticks uses the selected gold headline without auto-fill wording", () => {
  const notice = goldNotice([
    goldEntry("Qiylyn", "Bard", "changed", {
      added: ["horizon"], removed: ["kazeros", "serca", "belgardin"], kept: ["horizon"],
    }),
  ], { kind: "set", raidKeys: ["horizon"] });
  const [headline, line] = notice.description.split("\n");
  assert.equal(headline, "Nhận gold: **Horizon**");
  assert.equal(line, "[Bard] **Qiylyn**: Horizon vào, Kazeros, Serca, Belgardin ra");
});

test("visibility hide-all summary names each changed character", () => {
  const notice = buildVisibilitySummaryNotice({
    result: {
      ok: true,
      denied: false,
      results: [
        { name: "Nachtsieger", className: "Paladin", status: "changed", hiddenAdded: ["serca"], hiddenRemoved: [], skipped: [] },
        { name: "AlreadyHidden", className: "Bard", status: "unchanged", hiddenAdded: [], hiddenRemoved: [], skipped: [] },
      ],
    },
    visibility: { kind: RAID_VISIBILITY_HIDE_ALL },
    lang: "vi",
    getClassEmoji: fakeClassEmoji,
  });
  assert.equal(notice.kind, "done");
  assert.equal(notice.title, "Tớ ẩn hết raid cho 1 con rồi nha");
  assert.equal(notice.description, "[Paladin] **Nachtsieger**: ẩn hết raid");
});

test("gold summary marks pinned characters and skipped raids", () => {
  const notice = goldNotice([
    goldEntry("Soulrano", "Destroyer", "pinned", { kept: ["kazeros", "serca", "belgardin"] }),
    goldEntry("Lowbie", "Paladin", "changed", {
      added: ["serca"], removed: ["horizon"], kept: ["kazeros", "serca"], skipped: ["belgardin"],
    }),
    goldEntry("Nailaduk", "Bard", "unchanged", { kept: ["kazeros", "serca", "belgardin"] }),
  ], { kind: "set", raidKeys: ["kazeros", "serca", "belgardin"] });
  assert.equal(notice.title, "Gold nhận đổi xong cho 2 con");
  const lines = notice.description.split("\n");
  assert.match(lines[1], /^\[Destroyer\] \*\*Soulrano\*\*: .*Kazeros · Serca · Belgardin.*chọn tay/);
  assert.match(lines[2], /^\[Paladin\] \*\*Lowbie\*\*: Serca vào, Horizon ra · .*Belgardin/);
  assert.doesNotMatch(notice.description, /Nailaduk/);
});

test("gold auto summary lists each character's new raids and the ignored ticks", () => {
  const notice = goldNotice([
    goldEntry("Soulrano", "Destroyer", "changed", {
      added: ["belgardin"], removed: ["horizon"], kept: ["belgardin", "serca", "kazeros"],
    }),
    goldEntry("Nailaduk", "Bard", "pinned", { kept: ["belgardin", "serca", "kazeros"] }),
  ], { kind: "auto" }, true);
  assert.equal(notice.kind, "done");
  assert.equal(notice.title, "Tớ tự chọn gold lại cho 2 con");
  const lines = notice.description.split("\n");
  assert.equal(lines[0], "[Destroyer] **Soulrano**: Belgardin · Serca · Kazeros");
  assert.equal(lines[1], "[Bard] **Nailaduk**: Belgardin · Serca · Kazeros");
  assert.match(lines[2], /bỏ qua/);
});

test("gold summary names a character left as is because it has none of the ticked raids", () => {
  const notice = goldNotice([
    goldEntry("Soulrano", "Destroyer", "changed", {
      added: ["belgardin"], removed: ["horizon"], kept: ["serca", "belgardin"],
    }),
    goldEntry("Lowbie", "Paladin", "unchanged", { kept: ["serca"], skipped: ["belgardin"] }),
  ], { kind: "set", raidKeys: ["belgardin", "kazeros"] });
  assert.equal(notice.title, "Gold nhận đổi xong cho 1 con");
  assert.match(notice.description, /\[Paladin\] \*\*Lowbie\*\*: giữ nguyên · bỏ qua Belgardin/);
});

test("gold summary warns when nothing changed but a character was skipped or missing", () => {
  const notice = goldNotice([
    goldEntry("Lowbie", "Paladin", "unchanged", { kept: ["serca"], skipped: ["belgardin"] }),
    goldEntry("Ghost", "", "missing"),
  ], { kind: "set", raidKeys: ["belgardin"] });
  assert.equal(notice.kind, "input");
  assert.equal(notice.title, "Chưa đổi được gì");
  assert.match(notice.description, /Lowbie/);
  assert.match(notice.description, /Ghost/);
});

test("gold summary sends no notice when no character changed", () => {
  assert.equal(goldNotice([
    goldEntry("Soulrano", "Destroyer", "unchanged", { kept: ["serca"] }),
  ], { kind: "set", raidKeys: ["serca"] }), null);
});

test("summary stays within 4096 characters", () => {
  const raids = ["kazeros", "serca", "horizon", "belgardin"];
  const sixteen = (index) => `Charactername${String(index).padStart(3, "0")}`;
  const longEmoji = (className) => `<:${className}:123456789012345678>`;
  const realistic = Array.from({ length: 6 }, (_, index) => modeEntry(
    sixteen(index), "destroyer", 1700,
    raids.map((raidKey, raidIndex) => [
      raidKey, "nightmare", raidIndex % 2 ? "deferred" : "ineligible", 1780,
    ])
  ));
  const flood = Array.from({ length: 300 }, (_, index) => modeEntry(
    sixteen(index), "destroyer", 1700,
    raids.map((raidKey) => [raidKey, "nightmare", "ineligible", 1780])
  ));
  for (const results of [realistic, flood]) {
    const notice = buildModeSummaryNotice({
      result: { ok: true, denied: false, results },
      collapsed: [],
      lang: "vi",
      getClassEmoji: longEmoji,
    });
    assert.ok(notice.description.length <= 4096, `length ${notice.description.length}`);
  }
  const floodNotice = buildModeSummaryNotice({
    result: { ok: true, denied: false, results: flood },
    collapsed: [],
    lang: "vi",
    getClassEmoji: longEmoji,
  });
  assert.ok(floodNotice.description.endsWith("..."));
});
