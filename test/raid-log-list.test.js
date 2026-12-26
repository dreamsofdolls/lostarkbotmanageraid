"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { RAID_LOG_EMOJI_MAP } = require("../bot/models/RaidLogEmoji");
const { getEmojiAssetDirs } = require("../bot/services/discord/emoji-bootstrap");
const { scoreBar } = require("../bot/handlers/raid/log/run-fields");
const { fixture, logEntry, HOUR, NOW, SERCA, HORIZON, control, card, linkedLogs, eventCount, lastNotice, withClassIcons, withEmojis } = require("./helpers/raid-log-fixture");

const ICONS = fs.readdirSync(getEmojiAssetDirs().raidLogIconsDir).map(file => path.parse(file).name);
const emoji = name => `<:${name}_a1b2c3:1234567890123456789>`;
const withRaidLogIcons = t => withEmojis(t, RAID_LOG_EMOJI_MAP, Object.fromEntries(ICONS.map(name => [name, emoji(name)])));
const when = hours => `<t:${Math.floor((NOW - hours * HOUR) / 1000)}:R>`;
const support = { percentile: 0.91, normalizedPercentile: null, contributionPercentile: 0.82, rContribution: 0.537 };

test("a character's card shows the class, the best score per raid and each run with its gates in order", async t => {
  withClassIcons(t, { Aeromancer: "<:aeromancer:111111111111111111>" });
  const f = fixture({ logs: [
    logEntry("s2", 1, { ...SERCA, percentile: null, normalizedPercentile: 0.9, isDead: true }),
    logEntry("s1", 2, { ...SERCA, gate: "G1", percentile: null, normalizedPercentile: 0.8, isBus: true }),
    logEntry("k2", 30, { percentile: 0.42, dps: 925e6 }),
  ] });
  await f.run();
  const { title, description, fields, footer, thumbnail, color, image } = card(f);
  assert.equal(title, "📜 Log của Qiylyn");
  assert.equal(description, "<:aeromancer:111111111111111111> **Aeromancer** · Wind Fury\n-# 1775 · CP 6911 · server NA");
  assert.equal(thumbnail.url, "https://cdn.discordapp.com/emojis/111111111111111111.png");
  assert.equal(color, 0x1eff00, "the colour of the best score");
  assert.equal(image, undefined);
  assert.deepEqual(fields.map(({ name, value }) => [name, value.split("\n")]), [
    ["🏆 Điểm cao nhất trong 3 log · Bracketed", ["🟢 **42** Kazeros"]],
    ["⚔️ Serca Hard", [`-# ${when(1)} · chưa có điểm Bracketed`,
      "⚪ **-** · **[G1](https://lostark.bible/logs/s1)** · 1.06B DPS · 1:30 · 🚌",
      "⚪ **-** · **[G2](https://lostark.bible/logs/s2)** · 1.06B DPS · 1:30 · 💀"]],
    ["⚔️ Kazeros Hard", [`-# ${when(30)}`, "🟢 **42** · **[G2](https://lostark.bible/logs/k2)** · 925M DPS · 1:30"]],
  ]);
  assert.match(footer.text, /^Trang 1\/1 · .*Bible/);
  assert.equal(f.payload.files, undefined);
});

test("one button switches every score between Bracketed and Normalized, keeps the page and filter, and lasts for the session", async () => {
  const logs = [
    ...Array.from({ length: 5 }, (_, i) => logEntry(`s${i}`, i * 24, { ...SERCA, percentile: null, normalizedPercentile: 0.9 })),
    logEntry("k", 200, { percentile: 0.42, normalizedPercentile: 0.6 }),
  ];
  const f = fixture({ logs });
  await f.run();
  await f.click(f.owner("raid", "serca"));
  await f.click(f.owner("next"));
  assert.equal(control(f, "mode").label, "Bracketed");
  f.events.length = 0;
  await f.click(f.owner("mode"));
  assert.equal(eventCount(f, "verify"), 1, "the switch checks privacy like every change of the card");
  assert.equal(control(f, "mode").label, "Normalized");
  assert.deepEqual(linkedLogs(f), ["s4"]);
  assert.deepEqual(card(f).fields.map(({ name, value }) => [name, value.split("\n").at(0)]), [
    ["🏆 Điểm cao nhất trong 6 log · Normalized", "🟣 **90** Serca"], ["⚔️ Serca Hard", `-# ${when(96)}`],
  ]);
  assert.deepEqual(control(f, "raid").options.map(option => option.label), ["Tất cả raid · 6 log", "Serca · 5 log · tốt nhất 90%", "Kazeros · 1 log · tốt nhất 60%"]);
  await f.click(f.owner("refresh"));
  assert.equal(control(f, "mode").label, "Normalized");
  await f.click(f.owner("picker"));
  await f.search();
  assert.equal(control(f, "mode").label, "Normalized");
  await f.click(f.owner("mode"));
  assert.equal(control(f, "mode").label, "Bracketed");
});

test("a support's card has no mode button, because its score is the same in both", async () => {
  const f = fixture({ logs: [logEntry("s", 1, support), logEntry("unranked", 30, { ...support, contributionPercentile: null })] });
  await f.run();
  assert.equal(control(f, "mode"), undefined);
  assert.equal(card(f).fields[0].name, "🏆 Điểm cao nhất trong 2 log");
  assert.equal(card(f).fields[2].value.split("\n")[0], `-# ${when(30)}`, "a missing score is not blamed on the mode");
});

test("a support log shows its performance score with rCon, and its uptime score with the four uptimes", async t => {
  withRaidLogIcons(t);
  const f = fixture({ logs: [logEntry("s", 1, support)], profile: { name: "Canameo", className: "Bard" } });
  await f.run();
  assert.deepEqual(card(f).fields[1].value.split("\n").slice(1), [
    `${["bar75l4", "bar75m4", "bar75m4", "bar75m4", "barr0"].map(emoji).join("")} **82** · **[G2](https://lostark.bible/logs/s)** · 53.7% rCon · 1:30`,
    `-# 🟣 **91** ${emoji("brand")} 93% ${emoji("atk")} 96% ${emoji("identity")} 80% ${emoji("hyper")} 32%`,
  ]);
  assert.match(card(f).fields[0].value, /\*\*82\*\* Kazeros · uptime 🟣 \*\*91\*\*$/);
});

test("figures Bible left out read -, and an unknown boss keeps its own name", async () => {
  const f = fixture({ profile: { name: "Qiylyn" }, logs: [
    logEntry("bare", 1, { raidKey: "boss-1", raidLabel: "Unknown boss", gate: "", difficulty: "", spec: "", itemLevel: null, combatPower: null,
      dps: null, percentile: null, normalizedPercentile: null }),
    logEntry("bareSupport", 2, { rContribution: 0.5, buffs: null, percentile: null }),
    logEntry("holes", 3, { ...support, percentile: null, buffs: [null, 0.9, 0.8, null] }),
  ] });
  await f.run();
  const { description, fields, thumbnail } = card(f);
  assert.equal(description, "-# server NA");
  assert.equal(thumbnail, undefined);
  assert.deepEqual([fields[1].name, fields[1].value.split("\n")[1]], ["⚔️ Unknown boss", "⚪ **-** · **[Log](https://lostark.bible/logs/bare)** · - DPS · 1:30"]);
  assert.equal(fields[2].value.split("\n").length, 2, "no uptime line without uptimes");
  assert.equal(fields[3].value.split("\n")[2], "-# ⚪ **-** Brand 90% Atk - Identity 80% Hyper -");
});

test("a bar fills by quarters, and the tier's dot stands in until every segment is uploaded", t => {
  assert.equal(scoreBar(93, 5), "🟣");
  withRaidLogIcons(t);
  const names = (percent, cells) => [...scoreBar(percent, cells).matchAll(/<:(bar[^_]+)_/g)].map(match => match[1]);
  assert.deepEqual(names(100, 4), ["bar99l4", "bar99m4", "bar99m4", "bar99r4"]);
  assert.deepEqual(names(59, 4), ["bar50l4", "bar50m4", "bar50m1", "barr0"]);
  assert.deepEqual(names(0, 4), ["bar0l1", "barm0", "barm0", "barr0"], "a ranked log never looks unranked");
  assert.deepEqual(names(null, 4), ["barl0", "barm0", "barm0", "barr0"]);
  const used = new Set([4, 5].flatMap(cells => [null, ...Array(101).keys()].flatMap(percent => {
    assert.equal(names(percent, cells).length, cells, `${percent} in ${cells} cells has every icon`);
    return names(percent, cells);
  })));
  assert.deepEqual(ICONS.filter(name => name.startsWith("bar") && !used.has(name)), [], "no icon is uploaded without a use");
});

test("the fullest card stays inside Discord's limits in every language", async t => {
  withRaidLogIcons(t);
  withClassIcons(t, { Bard: "<:devil_hunter_female_a1b2c3:1234567890123456789>" });
  const raids = [SERCA, HORIZON, { raidKey: "belgardin", raidLabel: "Belgardin" }, { raidKey: "armoche", raidLabel: "Act 4" }, {}];
  const logs = Array.from({ length: 40 }, (_, i) => logEntry(String(i).padStart(21, "a"), i, { ...raids[Math.floor(i / 2) % 5], ...support, gate: i % 2 ? "G1" : "G2",
    difficulty: "Nightmare", character: "Abcdefghijklmnop", className: "Bard", duration: 754_000, isDead: true, isBus: true }));
  const accounts = [{ accountName: "Main", characters: [{ name: "Abcdefghijklmnop", class: "Bard", itemLevel: 1760 }] }];
  const recent = { entries: logs.slice(0, 25), private: Array(12).fill("Abcdefghijklmnop"), characters: 24, capped: true, timedOut: true };
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, logs, accounts, profile: { name: "Abcdefghijklmnop", className: "Bard" }, hasMore: true });
    f.recentResult = recent;
    await f.open();
    // Discord.js itself refuses a field or description over its limit, but not the embed's total.
    for (const [action, value, fieldCount] of [["recent_open", undefined, 4], ["picker"], ["character", "0", 5]]) {
      await f.click(f.owner(action, value));
      const { fields, title, description, footer } = card(f);
      if (fieldCount) assert.equal(fields.length, fieldCount, `${lang} ${action}`);
      const total = [title, description, footer.text, ...fields.flatMap(({ name, value: text }) => [name, text])].join("").length;
      assert.ok(total <= 6000, `${lang} ${action}: ${total}`);
      assert.doesNotMatch(JSON.stringify(f.payload), /raid-log\.|\{\w+\}/);
    }
  }
});

test("pages hold four runs; the arrows stop at both ends", async () => {
  const f = fixture({ logs: Array.from({ length: 9 }, (_, i) => logEntry(`l${i}`, i * 24)) });
  await f.run();
  const arrows = () => ["prev", "next"].map(action => Boolean(control(f, action).disabled));
  assert.deepEqual([linkedLogs(f), arrows()], [["l0", "l1", "l2", "l3"], [true, false]]);
  await f.click(f.owner("next"));
  await f.click(f.owner("next"));
  assert.deepEqual([linkedLogs(f), arrows()], [["l8"], [false, true]]);
  assert.match(card(f).footer.text, /^Trang 3\/3/);
  await f.click(f.owner("next"));
  assert.match(lastNotice(f), /không có trong/);
  await f.click(f.owner("prev"));
  assert.deepEqual(linkedLogs(f), ["l4", "l5", "l6", "l7"]);
});

test("the raid menu filters the list from its first page, and its first entry shows every raid again", async () => {
  const logs = [...Array.from({ length: 9 }, (_, i) => logEntry(`l${i}`, i * 24)), logEntry("serca", 500, { ...SERCA, percentile: 0.5 })];
  const f = fixture({ logs });
  await f.run();
  const options = () => control(f, "raid").options;
  assert.deepEqual(options().map(({ value, label, default: chosen }) => [value, label, chosen]), [
    ["__all", "Tất cả raid · 10 log", true], ["kazeros", "Kazeros · 9 log · tốt nhất 99%", false], ["serca", "Serca · 1 log · tốt nhất 50%", false]]);
  await f.click(f.owner("next"));
  await f.click(f.owner("raid", "serca"));
  assert.deepEqual(linkedLogs(f), ["serca"]);
  assert.deepEqual(options().filter(option => option.default).map(option => option.value), ["serca"]);
  assert.match(card(f).fields[0].name, /10 log/, "the best scores still cover every raid");
  await f.click(f.owner("raid", "__all"));
  assert.deepEqual(linkedLogs(f), ["l0", "l1", "l2", "l3"]);
  await f.click(f.owner("raid", "forged"));
  assert.match(lastNotice(f), /không có trong/);
});

test("more than 25 raids page inside the menu without losing the filter", async () => {
  const f = fixture({ hasMore: true, logs: Array.from({ length: 30 }, (_, i) => logEntry(`l${i}`, i, { raidKey: `raid${i}`, raidLabel: `Raid ${i}` })) });
  await f.run();
  const values = () => control(f, "raid").options.map(option => option.value);
  assert.deepEqual([values().length, values()[0], values().slice(-2)], [24, "__all", ["__next", "__more"]]);
  await f.click(f.owner("raid", "__next"));
  assert.deepEqual(values(), ["__all", ...Array.from({ length: 9 }, (_, i) => `raid${i + 21}`), "__prev", "__more"]);
  await f.click(f.owner("raid", "raid29"));
  assert.deepEqual(linkedLogs(f), ["l29"]);
});

test("loading older logs keeps the page, and refresh returns to the newest one with the filter kept", async () => {
  const f = fixture({ logs: Array.from({ length: 9 }, (_, i) => logEntry(`l${i}`, i * 24)), hasMore: true });
  await f.run();
  await f.click(f.owner("next"));
  await f.click(f.owner("raid", "__more"));
  assert.deepEqual(linkedLogs(f), ["l4", "l5", "l6", "l7"]);
  assert.ok(control(f, "raid").options.some(option => option.value === "horizon"));
  assert.ok(!control(f, "raid").options.some(option => option.value === "__more"));
  await f.click(f.owner("raid", "horizon"));
  await f.click(f.owner("refresh"));
  assert.deepEqual(linkedLogs(f), ["extra"]);
  await f.click(f.owner("raid", "__all"));
  assert.deepEqual(linkedLogs(f), ["latest", "l0", "l1", "l2"]);
  assert.equal(eventCount(f, "refresh"), 1);
});

test("the back button returns to the picker, ready for another character", async () => {
  const accounts = [{ accountName: "Main", characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760 }] }];
  const f = fixture({ accounts });
  await f.open();
  await f.click(f.owner("character", "0"));
  f.events.length = 0;
  await f.click(f.owner("picker"));
  assert.equal(card(f).title, "📜 Tra log");
  assert.deepEqual(f.events.filter(event => event !== "edit"), ["ack-update"], "going back asks neither Bible nor the database");
  await f.click(f.owner("character", "0"));
  assert.equal(card(f).title, "📜 Log của Qiylyn");
});
