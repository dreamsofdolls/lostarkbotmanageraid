"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MessageFlags } = require("discord.js");
const { RaidLogError } = require("../bot/services/raid-log/errors");
const { createRaidInteractionRouter } = require("../bot/app/interaction-router-registry");
const { fixture, logEntry, control, card, linkedLogs, eventCount, noticeText, lastNotice, withClassIcons } = require("./helpers/raid-log-fixture");

// Nine runs on three pages, so both arrows have somewhere to go.
const LOGS = Array.from({ length: 9 }, (_, i) => logEntry(`l${i}`, i * 24));
const flat = rows => rows.flatMap(row => row.toJSON().components);
const pageOf = f => card(f).footer.text.match(/\d+/)[0];

test("the caller's click is acknowledged before the privacy check, and an old card's control is stale", async () => {
  const f = fixture({ logs: LOGS });
  await f.run();
  const old = f.owner("next");
  f.events.length = 0;
  await f.click(old);
  assert.deepEqual(f.events, ["ack-update", "edit", "verify", "edit"]);
  assert.equal(pageOf(f), "2");
  await f.click(old);
  assert.match(lastNotice(f), /Bảng vừa được cập nhật/);
  assert.equal(f.events.at(-1)[1].flags, MessageFlags.Ephemeral);
});

test("other members cannot use any control, ask Bible or change the message", async () => {
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, logs: LOGS, hasMore: true });
    await f.run();
    await f.click(f.owner("next"));
    const before = JSON.stringify(f.payload);
    f.events.length = 0;
    const attempts = [["picker"], ["prev"], ["next"], ["refresh"], ["mode"], ["raid", "kazeros"], ["raid", "__all"], ["raid", "__more"]];
    for (const [action, value] of attempts) {
      await f.click(f.component(action, value));
      const [event, payload] = f.events.at(-1);
      assert.equal(event, "reply");
      assert.equal(payload.flags, MessageFlags.Ephemeral);
      assert.match(noticeText(payload), { vi: /không phải của cậu/, en: /isn't yours/, jp: /あなたのものではありません/ }[lang]);
      assert.match(noticeText(payload), /<@author>/);
    }
    assert.equal(f.events.length, attempts.length);
    assert.equal(JSON.stringify(f.payload), before);
  }
});

test("a character that is private from the start never gets a card", async () => {
  const f = fixture();
  f.openFailure = new RaidLogError("logs_private");
  await f.run();
  assert.match(lastNotice(f), /Public Log/);
  assert.equal(card(f).title, "📜 Tra log");
});

test("every control of the list ends in a lock card once the logs are private, gone or someone else's", async t => {
  withClassIcons(t, { Bard: "<:bard:1>" });
  for (const code of ["logs_private", "no_logs", "character_mismatch"]) {
    for (const [action, value] of [["next"], ["mode"], ["raid", "kazeros"], ["raid", "__more"], ["refresh"]]) {
      const f = fixture({ logs: LOGS, hasMore: true, profile: { name: "Qiylyn", className: "Bard" } });
      await f.run();
      f.verifyFailure = new RaidLogError(code);
      const click = f.owner(action, value);
      await f.click(click);
      assert.deepEqual(f.payload.components, [], `${code} ${action}`);
      assert.equal(f.payload.embeds.length, 1);
      assert.deepEqual(linkedLogs(f), []);
      assert.match(noticeText(f.payload), { logs_private: /<:bard:1> \*\*Qiylyn\*\*/, no_logs: /Chưa có log public/, character_mismatch: /không khớp/ }[code]);
      assert.equal(eventCount(f, "refresh"), action === "refresh" ? 1 : 0);
      assert.equal(eventCount(f, "verify"), action === "refresh" ? 0 : 1);
      f.verifyFailure = null;
      await f.click(click);
      assert.match(lastNotice(f), /hết hạn/, "the session is gone");
    }
  }
});

test("a passing failure keeps the card and its controls, and the same click works afterwards", async () => {
  const f = fixture({ logs: LOGS });
  await f.run();
  const next = f.owner("next");
  const before = { components: f.payload.components, card: card(f) };
  f.verifyFailure = new RaidLogError("timeout");
  await f.click(next);
  assert.deepEqual(card(f), before.card, "no waiting line is left behind");
  assert.deepEqual(f.payload.components, before.components);
  const [event, payload] = f.events.at(-1);
  assert.equal(event, "followUp");
  assert.equal(payload.flags, MessageFlags.Ephemeral);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.match(noticeText(payload), /Bible phản hồi quá lâu/);
  f.verifyFailure = null;
  // The waiting card reaches Discord and the new one does not: the session stays on the page it showed.
  f.beforeVerify = async () => { f.failEdit = true; };
  await f.click(next);
  assert.match(card(f).footer.text, /^⏳/);
  f.beforeVerify = null;
  f.failEdit = false;
  await f.click(next);
  assert.equal(pageOf(f), "2");
});

test("while a click runs the card shows waiting with every control locked, and a second click is refused", async () => {
  const f = fixture({ logs: LOGS });
  await f.run();
  const before = { ...f.payload, card: card(f) };
  let release, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.beforeVerify = () => new Promise(resolve => { release = resolve; enter(); });
  const second = f.owner("refresh");
  const pending = f.click(f.owner("next"));
  await entered;
  assert.equal(f.payload.content, null, "nothing is pushed in above the card");
  assert.deepEqual(card(f), { ...before.card, footer: { text: "⏳ Bảng tự cập nhật khi xong" } });
  assert.deepEqual(flat(f.payload.components).map(c => c.custom_id), flat(before.components).map(c => c.custom_id));
  assert.ok(flat(f.payload.components).every(c => c.disabled));
  await f.click(second);
  assert.match(lastNotice(f), /đang xử lý/);
  release();
  await pending;
  assert.equal(f.payload.content, null);
  assert.ok(flat(f.payload.components).some(c => !c.disabled));
  assert.equal(eventCount(f, "refresh"), 0);
});

test("loading older logs overlaps the privacy check, and a revoked character wins over the new page", async () => {
  const f = fixture({ logs: LOGS, hasMore: true });
  await f.run();
  f.events.length = 0;
  let release;
  f.beforeVerify = () => new Promise((resolve, reject) => { release = () => reject(new RaidLogError("logs_private")); });
  const pending = f.click(f.owner("raid", "__more"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events.filter(event => event !== "edit"), ["ack-update", "verify", "more"], "both start before either answers");
  release();
  await pending;
  assert.match(noticeText(f.payload), /không còn public/);
  assert.deepEqual(f.payload.components, []);
});

// Records when the session of the card on screen is dropped.
function watchRelease(t, f) {
  const sessionId = control(f, "next").custom_id.split(":")[1];
  const remove = Map.prototype.delete;
  const seen = { released: false };
  t.mock.method(Map.prototype, "delete", function (key) {
    if (key === sessionId) seen.released = true;
    return remove.call(this, key);
  });
  return seen;
}

test("idle expired sessions release their catalogs without another command", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ logs: LOGS, sessionMs: 100, now: () => Date.now() });
  await f.run();
  const session = watchRelease(t, f);
  t.mock.timers.tick(100);
  assert.equal(session.released, true);
  await f.click(f.owner("next"));
  assert.match(lastNotice(f), /hết hạn/);
  assert.equal(eventCount(f, "verify"), 0);
});

test("session expiry waits for active work and restarts from its successful completion", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ logs: LOGS, sessionMs: 100, now: () => Date.now() });
  await f.run();
  const session = watchRelease(t, f);
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  f.beforeVerify = async () => { enter(); await held; };
  const changing = f.click(f.owner("next"));
  await entered;
  t.mock.timers.tick(100);
  assert.equal(session.released, false);
  finish();
  await changing;
  assert.equal(session.released, false);
  t.mock.timers.tick(100);
  assert.equal(session.released, true);
});

test("a successful click renews the idle expiry and a failed one does not", async () => {
  let now = 0;
  const f = fixture({ logs: LOGS, sessionMs: 1000, now: () => now });
  await f.run();
  now = 900;
  await f.click(f.owner("next"));
  now = 1899;
  f.verifyFailure = new RaidLogError("timeout");
  await f.click(f.owner("next"));
  assert.match(lastNotice(f), /quá lâu/);
  f.verifyFailure = null;
  now = 1900;
  await f.click(f.owner("next"));
  assert.match(lastNotice(f), /hết hạn/);
  assert.equal(pageOf(f), "2");
});

test("a full session table drops the oldest panel, which answers in the clicker's cached language", async t => {
  const { clearUserLanguageCache, getUserLanguage, t: translate } = require("../bot/services/i18n");
  clearUserLanguageCache();
  t.after(() => clearUserLanguageCache());
  // An earlier command already put the clicker's language in the cache.
  await getUserLanguage("author", { userDoc: { language: "en" } });
  const f = fixture({ logs: LOGS, maxSessions: 1 });
  await f.run();
  const evicted = f.owner("next");
  await f.run();
  await f.click(evicted);
  assert.equal(f.events.at(-1)[0], "reply");
  assert.match(lastNotice(f), new RegExp(translate("raid-log.notices.expired.title", "en")));
});

test("the global router sends raid-log menus and buttons to the panel handler", async () => {
  let calls = 0;
  const router = createRaidInteractionRouter({ MessageFlags, handlers: { handleRaidLogComponent: async () => { calls++; } } });
  for (const select of [true, false]) {
    await router.handle({ customId: "raid-log:id:0:raid", isChatInputCommand: () => false, isAutocomplete: () => false,
      isStringSelectMenu: () => select, isButton: () => !select });
  }
  assert.equal(calls, 2);
});
