"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const User = require("../bot/models/user");
const { fixture, logEntry, control, linkedLogs } = require("./helpers/raid-log-fixture");
const { silentLog } = require("./helpers/silent-log");

const MODE_FIELD = "raidLogBracketed";
const ACCOUNTS = [{ accountName: "Main", characters: [{ name: "Qiylyn", class: "Aeromancer", itemLevel: 1775 }] }];
const RECENT = { entries: [logEntry("r1", 1, { className: "Aeromancer" })], private: [], characters: 1, capped: false, timedOut: false };

// A stored user: reads return only the selected fields, as Mongo does.
function storedUser(doc) {
  const writes = [];
  return {
    doc, writes,
    findOne: () => ({ select: fields => ({ lean: async () => Object.fromEntries(Object.entries(doc).filter(([key]) => fields.split(" ").some(field => field.split(".")[0] === key))) }) }),
    updateOne: async (...args) => { writes.push(args); Object.assign(doc, args[1].$set); },
  };
}
const modeLabel = f => control(f, "mode").label;

test("the score mode picked last opens the next card, for the list and for the recent logs", async () => {
  const user = storedUser({ discordId: "author", language: "vi", accounts: ACCOUNTS });
  const first = fixture({ User: user });
  await first.run();
  assert.equal(modeLabel(first), "Bracketed", "a caller who never picked starts as Bible does");
  await first.click(first.owner("mode"));
  assert.equal(user.doc[MODE_FIELD], false);
  assert.deepEqual(user.writes, [[{ discordId: "author" }, { $set: { [MODE_FIELD]: false } }]], "no upsert: a first roster looks for a missing document");

  const second = fixture({ User: user });
  second.recentResult = RECENT;
  await second.open();
  await second.click(second.owner("recent_open"));
  assert.equal(modeLabel(second), "Normalized");
  await second.click(second.owner("mode"));
  assert.equal(user.doc[MODE_FIELD], true);

  const third = fixture({ User: user });
  await third.run();
  assert.equal(modeLabel(third), "Bracketed");
});

test("a mode that cannot be saved still changes the card, with a warning in the log", async () => {
  const warnings = [];
  const f = fixture({ log: { ...silentLog, warn: message => warnings.push(message) } });
  await f.run();
  f.modeFailure = new Error("mongo down");
  f.events.length = 0;
  await f.click(f.owner("mode"));
  assert.equal(modeLabel(f), "Normalized");
  assert.ok(linkedLogs(f).length > 0);
  assert.equal(f.events.some(event => event[0] === "followUp"), false, "the caller sees no error");
  assert.deepEqual(warnings, ["[raid-log] score mode not saved: mongo down"]);
});

test("the user document keeps the score mode", () => {
  const path = User.schema.path(MODE_FIELD);
  assert.equal(path?.instance, "Boolean");
  assert.equal(path.defaultValue, true);
});
