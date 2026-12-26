"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");
const { createRaidLogCommand } = require("../bot/handlers/raid/log");
const { createRaidInteractionRouter } = require("../bot/app/interaction-router-registry");
const { RaidLogError } = require("../bot/services/raid-log/errors");
const { getClassEmoji } = require("../bot/models/Class");
const { parseCustomEmoji } = require("../bot/utils/discord/emoji");
const { fixture, card, eventCount, noticeText, lastNotice, withClassIcons, withEmojis } = require("./helpers/raid-log-fixture");
const { ARTIST_EMOJI_MAP } = require("../bot/models/ArtistEmoji");
const { silentLog } = require("./helpers/silent-log");

const accounts = [
  { accountName: "Main roster", characters: [{ name: "Qiylyn", class: "Wardancer", itemLevel: 1760 }] },
  { accountName: "Second roster", characters: [{ name: "Altchar", class: "Artist", itemLevel: 1700 }] },
];
// The first control of each row.
const controls = f => f.payload.components.map(row => row.toJSON().components[0]);
const listed = f => card(f).title === "📜 Log của Qiylyn";

test("opening card is public, acknowledges before loading and renders only search without saved characters", async () => {
  for (const lang of ["vi", "en", "jp"]) {
    for (const saved of [[], [{ accountName: "Empty", characters: [] }]]) {
      const f = fixture({ lang, accounts: saved }); await f.open();
      assert.equal(f.events[0], "ack");
      assert.equal(eventCount(f, "load"), 1);
      assert.equal(eventCount(f, "open"), 0);
      assert.deepEqual(controls(f).map(c => c.type), [2]);
      assert.match(controls(f)[0].custom_id, /:search$/);
      assert.equal(f.payload.components[0].toJSON().components.length, 1);
      assert.equal(f.payload.flags, undefined);
      assert.deepEqual(f.payload.allowedMentions, { parse: [] });
      const { title, description, fields, footer } = card(f);
      assert.equal(title, { vi: "📜 Tra log", en: "📜 Log lookup", jp: "📜 ログ検索" }[lang]);
      assert.match(description, /🔎/);
      assert.equal(fields, undefined);
      assert.match(footer.text, /lostark\.bible/);
      assert.doesNotMatch(JSON.stringify(f.payload), /raid-log\./);
    }
  }
});

test("roster card lists saved characters with class icon, roster and item level in all locales", async t => {
  withClassIcons(t, { Wardancer: "<:wardancer:333333333333333333>" });
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, accounts }); await f.open();
    assert.deepEqual(controls(f).map(c => c.type), [2, 3]);
    assert.deepEqual(f.payload.components[0].toJSON().components.map(c => c.custom_id.split(":").at(-1)), ["search", "recent_open"]);
    const choices = controls(f)[1].options;
    assert.deepEqual(choices.map(c => c.label), ["Qiylyn", "Altchar"]);
    assert.equal(choices[0].description, { vi: "Roster Main roster · 1760", en: "Roster Main roster · 1760", jp: "ロスター Main roster · 1760" }[lang]);
    assert.deepEqual(choices[0].emoji, parseCustomEmoji(getClassEmoji("Wardancer")));
    assert.equal(choices[1].emoji, undefined);
    assert.equal(controls(f)[1].placeholder, { vi: "Chọn nhân vật trong roster", en: "Choose a roster character", jp: "ロスターのキャラクターを選択" }[lang]);
    assert.doesNotMatch(JSON.stringify(f.payload), /raid-log\.|\{\w+\}/);
  }
});

test("the opening card shows Artist and each roster as its class icons, highest item level first", async t => {
  withClassIcons(t, { Bard: "<:bard:1>", Wardancer: "<:wardancer:2>", Artist: "<:artist:3>" });
  withEmojis(t, ARTIST_EMOJI_MAP, { note: "<:note_a1b2c3:444444444444444444>" });
  const saved = [
    { accountName: "Main", characters: [
      { name: "Low", class: "Bard", itemLevel: 1700 }, { name: "Top", class: "Wardancer", itemLevel: 1775 }, { name: "Odd", class: "Unknown", itemLevel: 1710 },
    ] },
    { accountName: "Alts", characters: [{ name: "Solo", class: "Artist", itemLevel: 1640 }] },
  ];
  const expected = {
    vi: ["Cậu muốn xem log của ai nào?\n-# 4 nhân vật trong 2 roster", "-# cao nhất Top · 1775"],
    en: ["Whose logs would you like to see?\n-# Saved characters: 4 · rosters: 2", "-# highest Top · 1775"],
    jp: ["どなたのログをご覧になりますの？\n-# ロスター 2 つ、4 人", "-# 最高 Top · 1775"],
  };
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, accounts: saved }); await f.open();
    const { description, fields, thumbnail } = card(f);
    assert.equal(thumbnail.url, "https://cdn.discordapp.com/emojis/444444444444444444.png");
    assert.equal(description, expected[lang][0]);
    assert.deepEqual(fields.map(({ name }) => name), ["👤 Main", "👤 Alts"]);
    assert.deepEqual(fields[0].value.split("\n"), ["<:wardancer:2> <:bard:1>", expected[lang][1]]);
    assert.deepEqual(controls(f)[1].options.map(option => option.label), ["Low", "Top", "Odd", "Solo"], "the menu keeps the saved order");
    assert.doesNotMatch(JSON.stringify(f.payload), /raid-log\.|\{\w+\}/);
  }
});

test("the opening card stays inside Discord's limits with full rosters and says what it left out", async t => {
  withClassIcons(t, { "Shadow Hunter": `<:${"x".repeat(26)}:12345678901234567890>` });
  const accounts20 = Array.from({ length: 8 }, (_, r) => ({ accountName: `Roster number ${r} of eight`, characters: Array.from({ length: 20 }, (__, i) => ({ name: `Abcdefghijklmn${i}`, class: "Shadow Hunter", itemLevel: 1700 + i })) }));
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, accounts: accounts20 }); await f.open();
    const { title, description, footer, fields } = card(f);
    assert.equal(fields.length, 5);
    assert.deepEqual(description.match(/\d+/g).sort(), ["160", "3", "8"], "characters, rosters left to the menu, rosters");
    assert.match(fields[0].value, /> \+2\n-# .*Abcdefghijklmn19 · 1719$/);
    const total = [title, description, footer.text, ...fields.flatMap(({ name, value }) => [name, value])].join("").length;
    assert.ok(total <= 6000, `${lang}: ${total}`);
  }
});

test("without class or Artist icons the opening card still names each roster", async () => {
  const f = fixture({ accounts }); await f.open();
  assert.equal(card(f).thumbnail, undefined);
  assert.deepEqual(card(f).fields.map(({ name, value }) => [name, value]), [
    ["👤 Main roster", "-# cao nhất Qiylyn · 1760"], ["👤 Second roster", "-# cao nhất Altchar · 1700"],
  ]);
});

test("production loader queries only the invoking Discord ID and reuses that document for language", async () => {
  const reads = []; let payload;
  const User = { findOne: query => {
    reads.push(query);
    return { select: fields => {
      assert.match(fields, /language.*accounts\.accountName.*accounts\.characters\.name/);
      assert.match(fields, /accounts\.characters\.bibleSerial.*accounts\.characters\.publicLogDisabledAt/);
      assert.doesNotMatch(fields, /registeredBy|assignedRaids|localSync|tasks/);
      return { lean: async () => ({ language: "en", accounts }) };
    } };
  } };
  const handler = createRaidLogCommand({ EmbedBuilder, MessageFlags, User,
    UI: { colors: { neutral: 0x5865f2 } }, log: silentLog });
  await handler.handleRaidLogCommand({ user: { id: "caller-only" }, guildId: "g", channelId: "c",
    deferReply: async () => assert.equal(reads.length, 0),
    editReply: async value => { payload = value; return { id: "m" }; },
  });
  assert.deepEqual(reads, [{ discordId: "caller-only" }]);
  assert.match(payload.embeds[0].toJSON().description, /Whose logs/);
  assert.equal(payload.components[1].toJSON().components[0].options.length, 2);
});

test("search opens an input modal immediately, then turns the same card into the character's logs", async () => {
  const f = fixture(); await f.open(); f.events.length = 0;
  await f.click(f.owner("search"));
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0][0], "modal");
  const input = f.modal.components[0].components[0];
  assert.equal(input.custom_id, "character"); assert.equal(input.required, true); assert.equal(input.max_length, 64);
  assert.equal(f.modal.title, "Tìm log theo tên");
  await f.click(f.owner("submit", "Qiylyn"));
  assert.deepEqual(f.events.slice(1, 4), ["ack-update", "edit", ["open", "Qiylyn"]]);
  assert.ok(listed(f));
});

test("only the caller can open search, select a saved character or submit a modal", async () => {
  const f = fixture({ accounts }); await f.open(); await f.click(f.owner("search"));
  const before = f.events.length;
  for (const [action, value] of [["search"], ["character", "0"], ["submit", "Qiylyn"]]) {
    await f.click(f.component(action, value));
    assert.equal(f.events.at(-1)[0], "reply");
    assert.equal(f.events.at(-1)[1].flags, MessageFlags.Ephemeral);
    assert.match(noticeText(f.events.at(-1)[1]), /không phải của cậu/);
  }
  assert.equal(f.events.length, before + 3);
  for (const overrides of [{ channelId: "other" }, { guildId: "other" }, { message: { id: "other" } }, { message: null }]) {
    await f.click(f.owner("submit", "Qiylyn", overrides));
    assert.match(noticeText(f.events.at(-1)[1]), /không có trong/);
  }
  assert.equal(eventCount(f, "open"), 0);
});

test("saved selection reloads the caller, tolerates reordered rosters and rejects removed characters", async () => {
  const f = fixture({ accounts }); await f.open();
  f.userDoc = { accounts: [...accounts].reverse() };
  await f.click(f.owner("character", "0"));
  assert.deepEqual(f.events.filter(e => e[0] === "load"), [["load", "author"], ["load", "author"]]);
  assert.deepEqual(f.events.find(e => e[0] === "open"), ["open", "Qiylyn"]);

  const removed = fixture({ accounts }); await removed.open(); removed.userDoc = { accounts: [accounts[1]] };
  await removed.click(removed.owner("character", "0"));
  assert.equal(eventCount(removed, "open"), 0);
  assert.match(noticeText(removed.events.at(-1)[1]), /không còn trong roster/);
  assert.equal(controls(removed)[0].type, 2);
  await removed.search("Qiylyn"); assert.ok(listed(removed));
});

test("long character lists paginate within Discord limits, reject forged values and invalidate stale modals", async () => {
  const f = fixture({ accounts: [{ accountName: "Roster", characters: Array.from({ length: 50 }, (_, i) => ({ name: `Char${i}`, class: "Bard", itemLevel: 1700 })) }] });
  await f.open(); await f.click(f.owner("search")); const oldModal = f.owner("submit", "Qiylyn");
  assert.equal(controls(f)[1].options.length, 23);
  assert.equal(controls(f)[1].placeholder, "Chọn nhân vật trong roster · 1/3");
  for (const value of ["__prev", "-1", "1e0", "23", "999", "forged"]) {
    await f.click(f.owner("character", value));
    assert.match(noticeText(f.events.at(-1)[1]), /không có trong/);
  }
  await f.click(f.owner("character", "__next"));
  assert.equal(controls(f)[1].options.length, 24);
  assert.equal(controls(f)[1].options[0].label, "Char22");
  await f.click(oldModal); assert.match(noticeText(f.events.at(-1)[1]), /cập nhật/);
  await f.click(f.owner("character", "__next"));
  assert.equal(controls(f)[1].options.length, 7);
  await f.click(f.owner("character", "49"));
  assert.deepEqual(f.events.find(e => e[0] === "open"), ["open", "Char49"]);
});

test("a private character or a failed edit keeps the picker ready for another try", async () => {
  const f = fixture({ accounts }); await f.open();
  const pickerId = controls(f)[0].custom_id;
  f.openFailure = new RaidLogError("logs_private"); await f.search();
  assert.match(noticeText(f.events.at(-1)[1]), /Public Log/);
  assert.equal(f.payload.content, null); assert.equal(controls(f)[0].custom_id, pickerId);
  f.openFailure = null; f.failEdit = true; await f.search();
  assert.equal(controls(f)[0].custom_id, pickerId);
  f.failEdit = false; await f.search(); assert.ok(listed(f));
});

test("roster lookup failure keeps name search available without pretending there are no saved rosters", async () => {
  const f = fixture({ accounts }); f.loadFailure = new Error("database unavailable"); await f.open();
  assert.equal(controls(f).length, 1);
  assert.equal(f.payload.components[0].toJSON().components.length, 1);
  assert.match(f.payload.embeds[0].toJSON().description, /chưa tải được roster/);
  await f.search(); assert.ok(listed(f));
});

test("overlapping selections open the character once, and the old modal is stale after success", async () => {
  const f = fixture({ accounts }); await f.open(); await f.click(f.owner("search"));
  let release, started;
  const opening = new Promise(resolve => { started = resolve; });
  f.beforeOpen = () => new Promise(resolve => { release = resolve; started(); });
  const oldModal = f.owner("submit", "Qiylyn");
  const pending = f.click(oldModal);
  await opening;
  await f.click(f.owner("character", "0"));
  assert.match(noticeText(f.events.at(-1)[1]), /đang xử lý/);
  release(); await pending;
  assert.equal(eventCount(f, "open"), 1); assert.ok(listed(f));
  await f.click(oldModal); assert.match(noticeText(f.events.at(-1)[1]), /cập nhật/);
  assert.equal(eventCount(f, "open"), 1);
});

test("an expired modal cannot open a character", async () => {
  let now = 0; const f = fixture({ accounts, now: () => now, sessionMs: 100 });
  await f.open(); await f.click(f.owner("search"));
  now = 101; await f.click(f.owner("submit", "Qiylyn"));
  assert.match(noticeText(f.events.at(-1)[1]), /hết hạn/);
  assert.equal(eventCount(f, "open"), 0);
});

test("global router delivers raid-log search modal submissions and ignores unrelated modal IDs", async () => {
  const calls = [];
  const router = createRaidInteractionRouter({ MessageFlags, handlers: { handleRaidLogComponent: async i => calls.push(i.customId) } });
  for (const customId of ["raid-log:id:0:submit", "other:modal"]) {
    await router.handle({ customId, isChatInputCommand: () => false, isAutocomplete: () => false,
      isStringSelectMenu: () => false, isButton: () => false, isModalSubmit: () => true });
  }
  assert.deepEqual(calls, ["raid-log:id:0:submit"]);
});

test("picking a saved character shows it in the menu and locks the card until the logs open", async () => {
  const flat = rows => rows.flatMap(row => row.toJSON().components);
  const f = fixture({ accounts }); await f.open();
  const pickerControls = flat(f.payload.components);
  let release, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.beforeOpen = () => new Promise(resolve => { release = resolve; enter(); });
  const pending = f.click(f.owner("character", "1"));
  await entered;
  const waiting = flat(f.payload.components);
  assert.equal(f.payload.content, null, "nothing is pushed in above the card");
  assert.equal(card(f).title, "📜 Tra log");
  assert.equal(card(f).description, "⏳ Tớ đang lấy log của **Altchar**…\n-# Bảng tự cập nhật khi xong");
  assert.equal(card(f).fields, undefined);
  assert.deepEqual(waiting.map(c => c.custom_id), pickerControls.map(c => c.custom_id));
  assert.ok(waiting.every(c => c.disabled), "search, recent logs and the roster menu are locked");
  const menu = waiting.find(c => c.custom_id.endsWith(":character"));
  assert.deepEqual(menu.options.filter(o => o.default).map(o => o.label), ["Altchar"]);
  release();
  await pending;
  assert.equal(f.payload.content, null);
  assert.ok(flat(f.payload.components).some(c => !c.disabled), "the opened panel is live");

  // A failed open puts the picker back as it was: live, with its placeholder.
  const g = fixture({ accounts }); await g.open();
  const before = { components: g.payload.components, card: card(g) };
  g.openFailure = new RaidLogError("timeout");
  await g.click(g.owner("character", "0"));
  assert.equal(g.payload.content, null);
  assert.deepEqual(g.payload.components, before.components);
  assert.deepEqual(card(g), before.card);
  assert.ok(flat(g.payload.components).every(c => !c.disabled));
});

test("the search box names the character it is loading, and a name that cannot be one never reaches the card", async () => {
  const f = fixture({ accounts }); await f.open(); await f.click(f.owner("search"));
  let release, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.beforeOpen = () => new Promise(resolve => { release = resolve; enter(); });
  const pending = f.click(f.owner("submit", "  Qiylyn "));
  await entered;
  assert.match(card(f).description, /^⏳ Tớ đang lấy log của \*\*Qiylyn\*\*…/);
  release();
  await pending;
  assert.ok(listed(f));

  const g = fixture({ accounts }); await g.open(); await g.click(g.owner("search"));
  const before = JSON.stringify(g.payload); g.events.length = 0;
  await g.click(g.owner("submit", "[x](https://evil.example)"));
  assert.deepEqual(g.events.map(([event]) => event), ["reply"], "refused before the card changes");
  assert.match(lastNotice(g), /chưa hợp lệ/);
  assert.equal(JSON.stringify(g.payload), before);
});
