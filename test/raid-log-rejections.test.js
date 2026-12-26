"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder, MessageFlags } = require("discord.js");
const { buildRaidLogNotice } = require("../bot/handlers/raid/log/notices");
const { fixture, logEntry, card, eventCount, noticeText } = require("./helpers/raid-log-fixture");

const SESSION_MS = 1000;
const LOGS = Array.from({ length: 13 }, (_, i) => logEntry(`l${i}`, i * 24));
const pageOf = f => card(f).footer.text.match(/\d+/)[0];

// Title and description the vi notice card for a refusal code carries.
const expectedNotice = code => noticeText({ embeds: [buildRaidLogNotice(code, { EmbedBuilder, lang: "vi", owner: "<@author>" })] });

// A refused click answers with one ephemeral notice and nothing else: no acknowledgement, no privacy check, no edit.
async function assertRejection(f, interaction, code) {
  const before = f.events.length;
  await f.click(interaction);
  assert.equal(f.events.length, before + 1, `${code}: only a reply`);
  const [event, payload] = f.events.at(-1);
  assert.equal(event, "reply", code);
  assert.equal(payload.flags, MessageFlags.Ephemeral, code);
  assert.equal(noticeText(payload), expectedNotice(code), code);
}

// Runs `body` while `action` is held inside its privacy check, so the panel is busy.
async function whileBusy(f, action, body) {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  f.beforeVerify = async () => { enter(); await held; };
  const working = f.click(action);
  await entered;
  try {
    await body();
  } finally {
    f.beforeVerify = null;
    finish();
    await working;
  }
}

test("the five refusal notices are distinct cards", () => {
  const codes = ["expired", "invalid_selection", "owner_only", "panel_busy", "stale"];
  assert.equal(new Set(codes.map(expectedNotice)).size, codes.length);
});

test("each refusal code answers its own ephemeral notice and leaves the panel alone", async () => {
  let now = 0;
  const f = fixture({ logs: LOGS, sessionMs: SESSION_MS, now: () => now });
  await f.run();
  const before = JSON.stringify(f.payload);

  // No session: nothing else can be read from it.
  await assertRejection(f, f.owner("next", undefined, { customId: "raid-log:missing:0:next" }), "expired");
  for (const overrides of [{ guildId: "other" }, { channelId: "other" }, { message: { id: "other" } }, { message: undefined }]) {
    await assertRejection(f, f.owner("next", undefined, overrides), "invalid_selection");
  }
  await assertRejection(f, f.component("next"), "owner_only");
  // A control the card does not offer, a disabled one and a forged value.
  await assertRejection(f, f.owner("tab_next"), "invalid_selection");
  await assertRejection(f, f.owner("prev"), "invalid_selection");
  // The search box belongs to the picker, whatever card its answer names.
  await assertRejection(f, f.owner("next", undefined, { customId: f.owner("next").customId.replace(/next$/, "submit") }), "invalid_selection");
  for (const value of ["forged", "__next", "__more", undefined]) await assertRejection(f, f.owner("raid", value), "invalid_selection");
  assert.equal(JSON.stringify(f.payload), before);

  // An older card of the same panel is stale once another action moved the revision.
  const old = f.owner("next");
  await f.click(f.owner("raid", "kazeros"));
  await assertRejection(f, old, "stale");

  now = SESSION_MS;
  await assertRejection(f, f.owner("next"), "expired");
  assert.equal(eventCount(f, "verify"), 1);
});

test("a busy panel refuses the owner as busy and others as not theirs, whatever the revision", async () => {
  const f = fixture({ logs: LOGS });
  await f.run();
  const old = f.owner("next");
  await f.click(old);
  const held = f.owner("next");
  const mine = f.owner("next");
  const other = f.component("next");

  await whileBusy(f, held, async () => {
    await assertRejection(f, mine, "panel_busy");
    await assertRejection(f, other, "owner_only");
    await assertRejection(f, old, "panel_busy");
  });
  assert.equal(pageOf(f), "3");
});

test("when several refusals apply the first in order wins", async () => {
  let now = 0;
  const f = fixture({ logs: LOGS, sessionMs: SESSION_MS, now: () => now });
  await f.run();
  const old = f.owner("next");
  await f.click(old);

  // Wrong user, stale revision: the user check comes first.
  await assertRejection(f, f.component("next", undefined, { customId: old.customId }), "owner_only");
  // Wrong channel and wrong user: the location check comes first.
  await assertRejection(f, f.component("next", undefined, { channelId: "other" }), "invalid_selection");
  // Expired, wrong channel and wrong user: expiry comes first.
  now = SESSION_MS;
  await assertRejection(f, f.component("next", undefined, { channelId: "other" }), "expired");
  await assertRejection(f, f.component("next"), "expired");
});

test("a click that passes every check runs its action, up to the last tick before expiry", async () => {
  let now = 0;
  const f = fixture({ logs: LOGS, sessionMs: SESSION_MS, now: () => now });
  await f.run();
  now = SESSION_MS - 1;
  f.events.length = 0;
  await f.click(f.owner("next"));
  assert.deepEqual(f.events.slice(0, 3), ["ack-update", "edit", "verify"]);
  assert.equal(pageOf(f), "2");
});
