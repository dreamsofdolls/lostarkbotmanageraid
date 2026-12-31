"use strict";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { RAID_LOG_EMOJI_MAP, isRaidLogIcon, getSpecEmoji, difficultyTag } = require("../bot/models/RaidLogEmoji");
const { getEmojiAssetDirs } = require("../bot/services/discord/emoji-bootstrap");
const { scoreBar } = require("../bot/handlers/raid/log/run-fields");
const { fixture, logEntry, HOUR, NOW, SERCA, HORIZON, control, card, linkedLogs, eventCount, lastNotice, withClassIcons, withEmojis } = require("./helpers/raid-log-fixture");

const ICONS = fs.readdirSync(getEmojiAssetDirs().raidLogIconsDir).map(file => path.parse(file).name);
const idOf = name => `1234567890123456${100 + ICONS.indexOf(name)}`;
// What a card writes for an icon, and the icons a text holds.
const emoji = name => `<:em:${idOf(name)}>`;
const iconsIn = text => [...text.matchAll(/<:em:\d{16}(\d{3})>/g)].map(match => ICONS[match[1] - 100]);
const withRaidLogIcons = t => withEmojis(t, RAID_LOG_EMOJI_MAP, Object.fromEntries(ICONS.map(name => [name, `<:${name}_a1b2c3:${idOf(name)}>`])));
mock.timers.enable({ apis: ["Date"], now: NOW });
const support = { percentile: 0.91, normalizedPercentile: null, contributionPercentile: 0.82, rContribution: 0.537 };

test("a character's card shows the class, the best score per raid and each run with its gates in order", async t => {
  withClassIcons(t, { Aeromancer: "<:aeromancer:111111111111111111>" });
  const f = fixture({ logs: [
    logEntry("s2", 1, { ...SERCA, percentile: null, normalizedPercentile: 0.9, isDead: true }),
    logEntry("s1", 2, { ...SERCA, gate: "G1", percentile: null, normalizedPercentile: 0.8, isBus: true }),
    logEntry("k2", 30, { percentile: 0.42, dps: 925e6, ndps: null }),
  ] });
  await f.run();
  const { title, description, fields, footer, thumbnail, color, image } = card(f);
  assert.equal(title, "📜 Log của Qiylyn");
  assert.equal(description, "<:aeromancer:111111111111111111> **Aeromancer** · Wind Fury\n-# 1775 · CP 6911 · server NA\n\n**🏆 Cao nhất**\n**42** **Kazeros** Hard **[G2](https://lostark.bible/logs/k2)**");
  assert.equal(thumbnail.url, "https://cdn.discordapp.com/emojis/111111111111111111.png");
  assert.equal(color, 0x1eff00, "the colour of the best score");
  assert.equal(image, undefined);
  assert.deepEqual(fields.map(({ name, value }) => [name, value.split("\n")]), [
    ["Serca Hard 🕘\u00a01\u00a0giờ\u00a0trước", ["-# chưa có điểm Bracketed",
      "⚪ **-** · **[G1](https://lostark.bible/logs/s1)** · 1.06B\u00a0DPS · 386M\u00a0nDPS · 1:30 · 🚌",
      "⚪ **-** · **[G2](https://lostark.bible/logs/s2)** · 1.06B\u00a0DPS · 386M\u00a0nDPS · 1:30 · 💀"]],
    ["Kazeros Hard 🕘\u00a01\u00a0ngày\u00a0trước", ["🟢 **42** · **[G2](https://lostark.bible/logs/k2)** · 925M\u00a0DPS · 1:30"]],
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
  assert.match(card(f).description, /\*\*🏆 Cao nhất\*\*\n\*\*90\*\* \*\*Serca\*\* Hard .*s0\)\*\*\n\*\*60\*\* \*\*Kazeros\*\* Hard .*k\)\*\*$/);
  assert.equal(card(f).fields[0].value, "🟣 **90** · **[G2](https://lostark.bible/logs/s4)** · 1.06B\u00a0DPS · 386M\u00a0nDPS · 1:30", "nothing is missing in this mode");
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
  assert.doesNotMatch(card(f).fields[1].value, /Bracketed/, "a missing score is not blamed on the mode");
});

test("a support run shows both scores per gate, and one line of uptimes with a figure per gate", async t => {
  withRaidLogIcons(t);
  const f = fixture({ logs: [
    logEntry("s", 1, support), logEntry("s1", 2, { ...support, gate: "G1", contributionPercentile: 0.79, percentile: 0.79, buffs: [0.9, 1, null, 0.4] }), logEntry("alone", 60, support),
  ], profile: { name: "Canameo", className: "Bard" } });
  await f.run();
  const [run, alone] = card(f).fields;
  const bar = end => ["bar75l4", "bar75m4", "bar75m4", ...end].map(emoji).join("");
  assert.deepEqual(run.value.split("\n"), [
    `${bar(["bar75m4", "barr0"])} ${emoji("score79")} / ${emoji("score79")} · **[G1](https://lostark.bible/logs/s1)** · 53.7% rCon · 1:30`,
    `${bar(["bar75m4", "barr0"])} ${emoji("score82")} / ${emoji("score91")} · **[G2](https://lostark.bible/logs/s)** · 53.7% rCon · 1:30`,
    `-# ${emoji("brand")} 100 / 93% ${emoji("atk")} 90 / 96% ${emoji("identity")} - / 80% ${emoji("hyper")} 40 / 32%`,
  ]);
  assert.equal(alone.value.split("\n").at(-1), `-# ${emoji("brand")} 93% ${emoji("atk")} 96% ${emoji("identity")} 80% ${emoji("hyper")} 32%`);
});

test("the best scores name one log per raid, highest first, and a support's pair is of that same log", async t => {
  withRaidLogIcons(t);
  const score = (contributionPercentile, percentile) => ({ ...support, contributionPercentile, percentile });
  const f = fixture({ profile: { name: "Canameo", className: "Bard" }, logs: [
    logEntry("steady", 1, { ...SERCA, ...score(0.7, 0.99) }), logEntry("tied", 2, { ...SERCA, ...score(0.9, 0.5) }), logEntry("top", 3, { ...SERCA, ...score(0.9, 0.6), gate: "G1", difficulty: "Nightmare" }),
    logEntry("k", 4, score(1, 0.97)), logEntry("none", 5, { ...HORIZON, ...score(null, 0.8) }),
  ] });
  await f.run();
  const hard = iconsIn(difficultyTag("Hard")).map(emoji).join(""), nightmare = iconsIn(difficultyTag("Nightmare")).map(emoji).join("");
  assert.deepEqual(card(f).description.split("\n\n")[1].split("\n"), [
    "**🏆 Cao nhất · perf / uptime**",
    `${emoji("score100")} / ${emoji("score97")} **Kazeros** ${hard} **[G2](https://lostark.bible/logs/k)**`,
    `${emoji("score90")} / ${emoji("score60")} **Serca** ${nightmare} **[G1](https://lostark.bible/logs/top)**`,
  ]);
});

test("the raid menu shows each raid's best score as its icon, then its uptime, log count and age", async t => {
  const logs = [
    logEntry("s", 1, { ...SERCA, ...support }), logEntry("k", 30, { percentile: 0.42, normalizedPercentile: 0.6 }), logEntry("k2", 60, { percentile: 0.4, normalizedPercentile: 0.5 }),
    logEntry("h", 90, { ...HORIZON, percentile: null, normalizedPercentile: 0.9 }), logEntry("p", 95, { raidKey: "p", raidLabel: "Act 4", ...support, percentile: null }),
  ];
  const f = fixture({ logs, hasMore: true });
  await f.run();
  const entries = () => control(f, "raid").options.map(({ label, emoji: { name }, description = "" }) => [name, label, description.replaceAll("\u00a0", " ")]);
  const older = ["Tải thêm log cũ hơn", "Thêm 25 log mỗi lần, tối đa 250"];
  assert.deepEqual(entries(), [
    ["⚔️", "Tất cả raid · 5 log", ""],
    ["🟣", "Serca", "🛡️ uptime 91 · 📜 1 log · 🕘 1 giờ trước"], ["🟢", "Kazeros", "📜 2 log · 🕘 1 ngày trước"],
    ["⚪", "Horizon", "chưa có điểm · 📜 1 log · 🕘 3 ngày trước"], ["🟣", "Act 4", "🛡️ uptime - · 📜 1 log · 🕘 3 ngày trước"],
    ["⏬", ...older],
  ]);
  withRaidLogIcons(t);
  await f.click(f.owner("raid", "__all"));
  assert.deepEqual(entries().map(([name]) => name.replace("_a1b2c3", "")), ["ui_all", "score82", "score42", "ui_none", "score82", "ui_older"]);
  await f.click(f.owner("mode"));
  assert.deepEqual(entries().map(([name]) => name.replace("_a1b2c3", "")), ["ui_all", "score82", "score60", "score90", "score82", "ui_older"], "a dealer's follows the mode");
});

test("every button has its drawn icon, and a default emoji until that is uploaded", async t => {
  const DRAWN = { picker: "ui_back", prev: "ui_prev", next: "ui_next", refresh: "ui_refresh", mode: "ui_mode", search: "ui_search", recent_open: "clock" };
  const DEFAULTS = { picker: "↩️", prev: "◀️", next: "▶️", refresh: "🔄", mode: "🔀", search: "🔎", recent_open: "🕘" };
  const buttons = async () => {
    const f = fixture({ accounts: [{ accountName: "Main", characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1760 }] }], logs: [logEntry("a", 1)] });
    await f.open();
    const read = () => f.payload.components.flatMap(row => row.toJSON().components).filter(({ emoji: icon }) => icon).map(({ custom_id, emoji: icon }) => [custom_id.split(":").at(-1), icon]);
    const opening = read();
    await f.click(f.owner("character", "0"));
    return Object.fromEntries([...opening, ...read()]);
  };
  assert.deepEqual(Object.fromEntries(Object.entries(await buttons()).map(([action, icon]) => [action, icon.name])), DEFAULTS);
  withRaidLogIcons(t);
  // Discord may check a component's emoji, so it goes out under its real name.
  assert.deepEqual(Object.fromEntries(Object.entries(await buttons()).map(([action, icon]) => [action, [icon.name, icon.id]])),
    Object.fromEntries(Object.entries(DRAWN).map(([action, name]) => [action, [`${name}_a1b2c3`, idOf(name)]])));
});

test("the class branch and the difficulty get their icons, and stay plain text without one", async t => {
  const names = { Hard: 2, Nightmare: 3, "Level 3": 2, "Extreme Nightmare": 5 };
  assert.equal(difficultyTag("Nightmare"), "Nightmare", "before the upload");
  withRaidLogIcons(t);
  for (const [difficulty, pieces] of Object.entries(names)) assert.equal(iconsIn(difficultyTag(difficulty)).filter(name => name.startsWith("tag_")).length, pieces, difficulty);
  RAID_LOG_EMOJI_MAP.tag_hard2 = "";
  assert.equal(difficultyTag("Hard"), "Hard", "one piece still uploading");
  for (const other of ["Inferno", "constructor", ""]) assert.equal(difficultyTag(other), other);
  for (const spec of ["Wind Fury", "Night's Edge", "Ultimate Skill: Taijutsu", "Esoteric Skill Enhancement", "Order of the Emperor", "Supreme Art", "Energy Overflow"]) assert.match(iconsIn(getSpecEmoji(spec))[0], /^spec_/, spec);
  assert.deepEqual([getSpecEmoji("Princess"), getSpecEmoji("")], ["", ""]);

  const f = fixture({ logs: [logEntry("n", 1, { ...SERCA, difficulty: "Nightmare" }), logEntry("old", 50, { raidKey: "x", raidLabel: "Vykas", difficulty: "Inferno" })] });
  await f.run();
  assert.ok(card(f).description.includes(`**Aeromancer** · ${emoji("spec_wind_fury")} Wind Fury\n`));
  assert.deepEqual(card(f).fields.map(({ name }) => name), [
    `Serca ${[1, 2, 3].map(piece => emoji(`tag_nightmare${piece}`)).join("")} ${emoji("clock")}\u00a01\u00a0giờ\u00a0trước`, `Vykas Inferno ${emoji("clock")}\u00a02\u00a0ngày\u00a0trước`]);
});

test("every icon file has a name the upload accepts and Discord allows", t => {
  for (const name of ICONS) {
    assert.ok(isRaidLogIcon(name), name);
    assert.ok(name.length + "_a1b2c3".length <= 32, `${name} is too long for an emoji name`);
  }
  const tags = ["Solo", "Normal", "Hard", "Nightmare", "Level 1", "Level 2", "Level 3", "Extreme Normal", "Extreme Hard", "Extreme Nightmare"];
  withRaidLogIcons(t);
  const used = tags.flatMap(tag => iconsIn(difficultyTag(tag)));
  assert.deepEqual(used.sort(), ICONS.filter(name => name.startsWith("tag_")).sort(), "every piece of every tag is a file, and no other");
  assert.deepEqual(ICONS.filter(name => name.startsWith("score")).sort(), Array.from({ length: 101 }, (_, score) => `score${score}`).sort(), "every score is a file");
  assert.deepEqual(ICONS.filter(name => name.startsWith("ui_")).sort(), ["all", "back", "mode", "next", "none", "older", "prev", "refresh", "search"].map(name => `ui_${name}`));
});

test("figures Bible left out read -, and an unknown boss keeps its own name", async () => {
  const f = fixture({ profile: { name: "Qiylyn" }, logs: [
    logEntry("bare", 1, { raidKey: "boss-1", raidLabel: "Unknown boss", gate: "", difficulty: "", spec: "", itemLevel: null, combatPower: null,
      dps: null, ndps: null, percentile: null, normalizedPercentile: null }),
    logEntry("bareSupport", 2, { rContribution: 0.5, buffs: null, percentile: null }),
    logEntry("holes", 3, { ...support, percentile: null, buffs: [null, 0.9, 0.8, null] }),
  ] });
  await f.run();
  const { description, fields, thumbnail } = card(f);
  assert.match(description, /^-# server NA\n\n/);
  assert.equal(thumbnail, undefined);
  assert.equal(fields[0].name, "Unknown boss 🕘\u00a01\u00a0giờ\u00a0trước");
  assert.deepEqual(fields[0].value.split("\n"), ["-# chưa có điểm Bracketed", "⚪ **-** · **[Log](https://lostark.bible/logs/bare)** · -\u00a0DPS · 1:30"]);
  assert.equal(fields[1].value.split("\n").length, 1, "no uptime line without uptimes");
  assert.equal(fields[2].value.split("\n")[1], "-# Brand 90% Atk - Identity 80% Hyper -");
});

test("a bar fills by quarters, and the tier's dot stands in until every segment is uploaded", t => {
  assert.equal(scoreBar(93), "🟣");
  withRaidLogIcons(t);
  const names = percent => iconsIn(scoreBar(percent));
  assert.deepEqual(names(100), ["bar99l4", "bar99m4", "bar99m4", "bar99m4", "bar99r4"]);
  assert.deepEqual(names(57), ["bar50l4", "bar50m4", "bar50m3", "barm0", "barr0"]);
  assert.deepEqual(names(0), ["bar0l1", "barm0", "barm0", "barm0", "barr0"], "a ranked log never looks unranked");
  assert.deepEqual(names(null), ["barl0", "barm0", "barm0", "barm0", "barr0"]);
  const used = new Set([null, ...Array(101).keys()].flatMap(percent => {
    assert.equal(names(percent).length, 5, `${percent} has every icon`);
    return names(percent);
  }));
  assert.deepEqual(ICONS.filter(name => name.startsWith("bar") && !used.has(name)), [], "no icon is uploaded without a use");
});

test("the fullest card stays inside Discord's limits in every language", async t => {
  withRaidLogIcons(t);
  withClassIcons(t, { Bard: "<:devil_hunter_female_a1b2c3:1234567890123456789>" });
  const raids = [SERCA, HORIZON, { raidKey: "belgardin", raidLabel: "Belgardin" }, { raidKey: "armoche", raidLabel: "Act 4" }, {}];
  const logs = Array.from({ length: 40 }, (_, i) => logEntry(String(i).padStart(32, "a"), i, { ...raids[Math.floor(i / 2) % 5], ...support, gate: i % 2 ? "G1" : "G2",
    difficulty: "Extreme Nightmare", spec: "Desperate Salvation", character: "Abcdefghijklmnop", className: "Bard", duration: 754_000, isDead: true, isBus: true }));
  const accounts = [{ accountName: "Main", characters: [{ name: "Abcdefghijklmnop", class: "Bard", itemLevel: 1760 }] }];
  const recent = { entries: logs.slice(0, 25), private: Array(12).fill("Abcdefghijklmnop"), characters: 24, capped: true, timedOut: true };
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, logs, accounts, profile: { name: "Abcdefghijklmnop", className: "Bard" }, hasMore: true });
    f.recentResult = recent;
    await f.open();
    // Discord.js itself refuses a field or description over its limit, but not the embed's total.
    for (const [action, value, fieldCount] of [["recent_open", undefined, 4], ["picker"], ["character", "0", 4]]) {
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
    ["__all", "Tất cả raid · 10 log", true], ["kazeros", "Kazeros", false], ["serca", "Serca", false]]);
  await f.click(f.owner("next"));
  await f.click(f.owner("raid", "serca"));
  assert.deepEqual(linkedLogs(f), ["serca"]);
  assert.deepEqual(options().filter(option => option.default).map(option => option.value), ["serca"]);
  assert.deepEqual([...card(f).description.matchAll(/\*\*(\w+)\*\* Hard/g)].map(match => match[1]), ["Kazeros", "Serca"], "the best scores still cover every raid");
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
