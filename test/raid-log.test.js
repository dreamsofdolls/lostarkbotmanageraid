"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");
const { RaidLogError } = require("../bot/services/raid-log/errors");
const { createRaidLogCatalog } = require("../bot/services/raid-log/catalog");
const { createRaidLogCommand } = require("../bot/handlers/raid/log");
const { createRaidLogCommandDefinition } = require("../bot/handlers/commands/public-log");
const { silentLog } = require("./helpers/silent-log");
const { fixture, card, eventCount, lastNotice } = require("./helpers/raid-log-fixture");

test("the command is guild-only and has no slash options", () => {
  const data = createRaidLogCommandDefinition().toJSON();
  assert.equal(data.name, "raid-log");
  assert.equal(data.dm_permission, false);
  assert.deepEqual(data.options, []);
});

test("a search acknowledges before Bible work and shows the character's card in every language", async () => {
  for (const lang of ["vi", "en", "jp"]) {
    const f = fixture({ lang, profile: { name: "Saturnxd", className: "Deathblade" } });
    await f.open();
    f.events.length = 0;
    await f.search("saturnxd");
    assert.deepEqual(f.events.slice(1), ["ack-update", "edit", ["open", "saturnxd"], "edit"]);
    assert.match(card(f).title, /Saturnxd/);
    assert.doesNotMatch(JSON.stringify(f.payload), /raid-log\.|\{\w+\}/);
    assert.deepEqual(f.payload.allowedMentions, { parse: [] });
    assert.equal(f.payload.content, null);
  }
});

test("a failed roster lookup gives the language lookup no snapshot, a read one passes the document", async () => {
  const userDoc = { accounts: [], language: "en" };
  for (const [loadCaller, expected] of [[async () => { throw new Error("mongo down"); }, undefined], [async () => userDoc, userDoc]]) {
    const passed = [];
    const { handleRaidLogCommand } = createRaidLogCommand({
      EmbedBuilder, MessageFlags, UI: { colors: { neutral: 0x5865f2 } }, log: silentLog, loadCaller,
      resolveStoredLanguage: async (id, doc) => { passed.push(doc); return "en"; },
    });
    await handleRaidLogCommand({ user: { id: "author" }, guildId: "g", channelId: "c", deferReply: async () => {}, editReply: async () => ({ id: "m" }) });
    assert.deepEqual(passed, [expected]);
  }
});

test("a warning carries the first line of the underlying cause", async () => {
  const warnings = [];
  const f = fixture({ log: { ...silentLog, warn: message => warnings.push(message) } });
  f.openFailure = new RaidLogError("unavailable", new Error("LostArk Bible HTTP 404\n    at fetch"));
  await f.run();
  assert.deepEqual(warnings, ["[raid-log] unavailable: Raid log: unavailable (LostArk Bible HTTP 404)"]);
});

test("missing or malformed names are refused privately without asking Bible", async () => {
  const refuse = async () => assert.fail("Bible was asked");
  const logCatalog = createRaidLogCatalog({ client: { fetchBibleCharacterProfileWithLimiter: refuse, fetchBibleLogsWithLimiter: refuse } });
  for (const [name, pattern] of [[null, /Chưa có tên/], ["", /Chưa có tên/], [" ", /Chưa có tên/], ["Not A Name", /chưa hợp lệ/], ["https://localhost/", /chưa hợp lệ/]]) {
    const f = fixture({ logCatalog });
    await f.open();
    await f.search(name);
    assert.equal(f.events.at(-1)[1].flags, MessageFlags.Ephemeral);
    assert.match(lastNotice(f), pattern);
  }
});

test("every failure to open a character answers privately and keeps internal details out", async () => {
  const codes = ["busy", "timeout", "unavailable", "character_not_found", "character_mismatch", "logs_private", "no_logs"];
  for (const error of [...codes.map(code => new RaidLogError(code)), Object.assign(new Error("HTTP 429"), { status: 429 }), new Error("SECRET INTERNAL PATH")]) {
    const f = fixture();
    f.openFailure = error;
    await f.run();
    assert.equal(eventCount(f, "followUp"), 1);
    assert.equal(f.events.at(-1)[1].flags, MessageFlags.Ephemeral);
    assert.doesNotMatch(JSON.stringify(f.events.at(-1)[1]), /raid-log\.|SECRET INTERNAL PATH/);
    assert.equal(card(f).title, "📜 Tra log", "the picker stays");
  }
});
