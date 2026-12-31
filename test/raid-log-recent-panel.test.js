"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, logEntry, HOUR, NOW, control, card, linkedLogs, eventCount, lastNotice, withClassIcons } = require("./helpers/raid-log-fixture");

const AERO = "<:aeromancer:111111111111111111>";
const accounts = [
  { accountName: "Main roster", characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760 }] },
  { accountName: "Second roster", characters: [{ name: "Altchar", class: "Artist", itemLevel: 1700 }] },
];
const entry = (id, character, className, hours, extra = {}) => logEntry(id, hours, { character, className, ...extra });
const RECENT = {
  entries: [
    entry("new", "Qiylyn", "Aeromancer", 1),
    entry("g1", "Qiylyn", "Aeromancer", 2, { gate: "G1", percentile: 0.8 }),
    entry("alt", "Altchar", "Artist", 3, { gate: "G1", contributionPercentile: 0.82, percentile: 0.91, rContribution: 0.511 }),
  ],
  private: ["Bori"], characters: 2, capped: false, timedOut: false,
};
const actionsOf = payload => payload.components.map(row => row.toJSON().components.map(c => c.custom_id.split(":").at(-1)));
const PICKER_ACTIONS = [["search", "recent_open"], ["character"]];
const RECENT_ACTIONS = [["picker", "prev", "next", "refresh", "mode"]];

async function openRecent(result = RECENT) {
  const f = fixture({ accounts });
  f.recentResult = result;
  await f.open();
  await f.click(f.owner("recent_open"));
  return f;
}

test("Log gần đây reads the caller's roster again, shows a loading card, then the runs with their character", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  withClassIcons(t, { Aeromancer: AERO });
  const f = fixture({ accounts });
  f.recentResult = RECENT;
  await f.open();
  f.events.length = 0;
  await f.click(f.owner("recent_open"));
  assert.deepEqual(f.events.filter(event => event !== "edit"),
    ["ack-update", ["load", "author"], ["recent", "author", { refresh: false }]]);
  const loading = f.edits.at(-2);
  assert.match(loading.embeds[0].toJSON().description, /\*\*2 nhân vật\*\*/);
  assert.deepEqual(loading.components, []);
  const { title, description, fields } = card(f);
  assert.equal(title, "🕘 Log gần đây của roster");
  assert.equal(description, "-# 3 log mới nhất từ 2 nhân vật · 🔒 Chưa bật Public Log: Bori");
  assert.deepEqual(fields.map(({ name, value }) => [name, value.split("\n")]), [
    ["Kazeros Hard 🕘\u00a01\u00a0giờ\u00a0trước", [`-# ${AERO} Qiylyn`,
      "🟣 **80** · **[G1](https://lostark.bible/logs/g1)** · 1.06B\u00a0DPS · 386M\u00a0nDPS · 1:30",
      "🌸 **99** · **[G2](https://lostark.bible/logs/new)** · 1.06B\u00a0DPS · 386M\u00a0nDPS · 1:30"]],
    ["Kazeros Hard 🕘\u00a03\u00a0giờ\u00a0trước", ["-# Altchar",
      "🟣 **82** / **91** · **[G1](https://lostark.bible/logs/alt)** · 51.1% rCon · 1:30", "-# Brand 93% Atk 96% Identity 80% Hyper 32%"]],
  ]);
  assert.deepEqual(actionsOf(f.payload), RECENT_ACTIONS);
});

test("the mode button rescores the dealers of the recent card without asking Bible", async () => {
  const f = await openRecent();
  f.events.length = 0;
  await f.click(f.owner("mode"));
  assert.deepEqual(f.events.filter(event => event !== "edit"), ["ack-update"]);
  const scores = card(f).fields.flatMap(({ value }) => [...value.matchAll(/\*\*(\d+)\*\*/g)].map(match => match[1]));
  assert.deepEqual(scores, ["98", "98", "82", "91"], "both gates of the dealer change, the support keeps its two scores");
  assert.equal(control(f, "mode").label, "Normalized");
});

test("the arrows turn pages without asking Bible, refresh asks again from page one, and back returns to the picker", async () => {
  const f = await openRecent({ ...RECENT, entries: Array.from({ length: 6 }, (_, i) => entry(`l${i}`, "Qiylyn", "Aeromancer", i * 24)) });
  await f.click(f.owner("next"));
  assert.deepEqual(linkedLogs(f), ["l4", "l5"]);
  assert.equal(control(f, "next").disabled, true);
  await f.click(f.owner("refresh"));
  assert.deepEqual(linkedLogs(f), ["l0", "l1", "l2", "l3"]);
  assert.deepEqual(f.events.filter(event => event[0] === "recent").map(event => event[2]), [{ refresh: false }, { refresh: true }]);
  await f.click(f.owner("picker"));
  assert.equal(card(f).title, "📜 Tra log");
  assert.deepEqual(actionsOf(f.payload), PICKER_ACTIONS);
  assert.deepEqual(control(f, "character").options.map(option => option.label), ["Qiylyn", "Altchar"]);
});

test("when Bible fails for the whole roster the previous card comes back with a notice", async () => {
  const limited = Object.assign(new Error("HTTP 429"), { status: 429 });
  const f = fixture({ accounts });
  f.recentResult = limited;
  await f.open();
  f.events.length = 0;
  await f.click(f.owner("recent_open"));
  assert.equal(f.events.at(-1)[0], "followUp");
  assert.match(lastNotice(f), /Bible đang giới hạn/);
  assert.equal(card(f).title, "📜 Tra log");
  assert.deepEqual(actionsOf(f.payload), PICKER_ACTIONS);
  assert.equal(eventCount(f, "edit"), 3, "waiting, loading and one restore edit");
  f.recentResult = RECENT;
  await f.click(f.owner("recent_open"));
  f.recentResult = limited;
  await f.click(f.owner("refresh"));
  assert.match(card(f).title, /^🕘/);
  assert.deepEqual(linkedLogs(f), ["g1", "new", "alt"]);
  assert.deepEqual(actionsOf(f.payload), RECENT_ACTIONS);
});

test("a roster with no public logs gets the empty card with the private list and no runs", async () => {
  const f = await openRecent({ entries: [], private: ["Altchar", "Qiylyn"], characters: 0, capped: false, timedOut: false });
  assert.equal(card(f).description, "Roster của cậu chưa có log public nào.\n-# 🔒 Chưa bật Public Log: Altchar, Qiylyn");
  assert.equal(card(f).footer, undefined);
  assert.ok(["prev", "next"].every(action => control(f, action).disabled));
});

test("the card cuts the private list at ten and notes the character cap and a slow Bible", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `Alt${i}`);
  const f = await openRecent({ ...RECENT, private: names, capped: true, timedOut: true });
  assert.equal(card(f).description, "-# 3 log mới nhất từ 2 nhân vật · chỉ 24 nhân vật iLvl cao nhất · Bible trả chậm, đây là phần đã gom được"
    + ` · 🔒 Chưa bật Public Log: ${names.slice(0, 10).join(", ")} +2`);
});

test("only the caller can use the recent card, and each stage accepts only its own actions", async () => {
  const f = fixture({ accounts });
  f.recentResult = RECENT;
  await f.open();
  await f.click(f.component("recent_open"));
  assert.match(lastNotice(f), /không phải của cậu/);
  for (const action of ["refresh", "picker"]) {
    await f.click(f.owner(action));
    assert.match(lastNotice(f), /không có trong/);
  }
  await f.click(f.owner("recent_open"));
  for (const action of ["refresh", "picker"]) {
    await f.click(f.component(action));
    assert.match(lastNotice(f), /không phải của cậu/);
  }
  for (const [action, value] of [["search"], ["character", "0"], ["recent_open"], ["raid", "__all"]]) {
    await f.click(f.owner(action, value));
    assert.match(lastNotice(f), /không có trong/);
  }
  assert.equal(eventCount(f, "recent"), 1);
});
