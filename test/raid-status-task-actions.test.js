"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseTaskToggleValue,
  toggleParsedSideTask,
} = require("../bot/handlers/raid-status/task/task-actions");

function makeUserModel(userDoc) {
  return {
    async findOne(query) {
      assert.equal(query.discordId, "user-1");
      return userDoc;
    },
  };
}

function makeSaveWithRetry() {
  let count = 0;
  return {
    async saveWithRetry(fn) {
      count += 1;
      return fn();
    },
    get count() {
      return count;
    },
  };
}

function makeUserDoc() {
  return {
    accounts: [
      {
        accountName: "Main",
        sharedTasks: [
          {
            taskId: "shared-1",
            name: "Event Shop",
            reset: "weekly",
            completed: false,
          },
        ],
        characters: [
          {
            name: "Aki",
            sideTasks: [
              {
                taskId: "single-1",
                name: "Una",
                reset: "daily",
                completed: false,
              },
              {
                taskId: "bulk-a",
                name: "Chaos",
                reset: "weekly",
                completed: false,
              },
            ],
          },
          {
            name: "Bao",
            sideTasks: [
              {
                taskId: "bulk-b",
                name: "Chaos",
                reset: "weekly",
                completed: false,
              },
            ],
          },
        ],
      },
    ],
    async save() {},
  };
}

function baseOptions(userDoc) {
  const save = makeSaveWithRetry();
  return {
    User: makeUserModel(userDoc),
    saveWithRetry: save.saveWithRetry,
    discordId: "user-1",
    targetAccountName: "Main",
    save,
  };
}

test("toggleParsedSideTask dispatches shared task toggles", async () => {
  const userDoc = makeUserDoc();
  const opts = baseOptions(userDoc);

  const result = await toggleParsedSideTask({
    ...opts,
    parsed: parseTaskToggleValue("shared::shared-1"),
  });

  assert.deepEqual(result, { handled: true, ok: true });
  assert.equal(opts.save.count, 1);
  assert.equal(userDoc.accounts[0].sharedTasks[0].completed, true);
});

test("toggleParsedSideTask dispatches bulk side-task toggles", async () => {
  const userDoc = makeUserDoc();
  const opts = baseOptions(userDoc);

  const result = await toggleParsedSideTask({
    ...opts,
    parsed: parseTaskToggleValue("__all__::weekly::chaos"),
  });

  assert.deepEqual(result, { handled: true, ok: true });
  assert.equal(opts.save.count, 1);
  assert.equal(userDoc.accounts[0].characters[0].sideTasks[1].completed, true);
  assert.equal(userDoc.accounts[0].characters[1].sideTasks[0].completed, true);
});

test("toggleParsedSideTask dispatches single side-task toggles", async () => {
  const userDoc = makeUserDoc();
  const opts = baseOptions(userDoc);

  const result = await toggleParsedSideTask({
    ...opts,
    parsed: parseTaskToggleValue("Aki::single-1"),
  });

  assert.deepEqual(result, { handled: true, ok: true });
  assert.equal(opts.save.count, 1);
  assert.equal(userDoc.accounts[0].characters[0].sideTasks[0].completed, true);
  assert.equal(userDoc.accounts[0].characters[1].sideTasks[0].completed, false);
});

test("toggleParsedSideTask toggles a single side task on a legacy character stored with charName", async () => {
  const userDoc = makeUserDoc();
  userDoc.accounts[0].characters.push({
    charName: "LegacyChar",
    sideTasks: [{ taskId: "legacy-1", name: "Una", reset: "daily", completed: false }],
  });
  const opts = baseOptions(userDoc);

  const result = await toggleParsedSideTask({
    ...opts,
    parsed: parseTaskToggleValue("LegacyChar::legacy-1"),
  });

  assert.deepEqual(result, { handled: true, ok: true });
  assert.equal(userDoc.accounts[0].characters[2].sideTasks[0].completed, true);
});

test("toggleParsedSideTask ignores noop and invalid parsed values", async () => {
  const userDoc = makeUserDoc();
  const opts = baseOptions(userDoc);

  assert.deepEqual(
    await toggleParsedSideTask({
      ...opts,
      parsed: { kind: "noop" },
    }),
    { handled: false, ok: false },
  );
  assert.deepEqual(
    await toggleParsedSideTask({
      ...opts,
      parsed: { kind: "invalid" },
    }),
    { handled: false, ok: false },
  );
  assert.equal(opts.save.count, 0);
});

test("toggleParsedSideTask logs handler failures and keeps collector alive", async () => {
  const errors = [];
  const result = await toggleParsedSideTask({
    User: makeUserModel(makeUserDoc()),
    saveWithRetry: async () => {
      throw new Error("mongo offline");
    },
    discordId: "user-1",
    targetAccountName: "Main",
    parsed: parseTaskToggleValue("Aki::single-1"),
    logger: {
      error: (...args) => errors.push(args),
    },
  });

  assert.equal(result.handled, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "mongo offline");
  assert.deepEqual(errors, [
    ["[raid-status side-task toggle] save failed:", "mongo offline"],
  ]);
});

// The reset scheduler ticks every 30 minutes. A click between the reset
// boundary and that tick must start from the current cycle, and must leave
// the task in a state the next tick does not clear.
const {
  dailyResetStartMs,
  weeklyResetStartMs,
} = require("../bot/utils/raid/schedule/reset-windows");

const AFTER_RESET = new Date("2026-10-14T10:01:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

test("a daily task clicked after reset, before the reset tick, is marked done for the new cycle", async () => {
  const userDoc = makeUserDoc();
  const task = userDoc.accounts[0].characters[0].sideTasks[0];
  task.completed = true;
  task.lastResetAt = dailyResetStartMs(AFTER_RESET) - DAY_MS;

  await toggleParsedSideTask({ ...baseOptions(userDoc), parsed: parseTaskToggleValue("Aki::single-1"), now: AFTER_RESET });

  assert.equal(task.completed, true, "yesterday's mark does not turn the first click into an undo");
  assert.equal(task.lastResetAt, dailyResetStartMs(AFTER_RESET), "the next reset tick sees a current task");
});

test("a bulk weekly toggle after reset starts every task from the new cycle", async () => {
  const userDoc = makeUserDoc();
  const tasks = [userDoc.accounts[0].characters[0].sideTasks[1], userDoc.accounts[0].characters[1].sideTasks[0]];
  for (const task of tasks) {
    task.completed = true;
    task.lastResetAt = weeklyResetStartMs(AFTER_RESET) - 7 * DAY_MS;
  }

  await toggleParsedSideTask({ ...baseOptions(userDoc), parsed: parseTaskToggleValue("__all__::weekly::chaos"), now: AFTER_RESET });

  for (const task of tasks) {
    assert.equal(task.completed, true);
    assert.equal(task.lastResetAt, weeklyResetStartMs(AFTER_RESET));
  }
});

test("a weekly shared task clicked after reset is marked done for the new cycle", async () => {
  const userDoc = makeUserDoc();
  const task = userDoc.accounts[0].sharedTasks[0];
  task.completed = true;
  task.lastResetAt = weeklyResetStartMs(AFTER_RESET) - 7 * DAY_MS;

  await toggleParsedSideTask({ ...baseOptions(userDoc), parsed: parseTaskToggleValue("shared::shared-1"), now: AFTER_RESET });

  assert.equal(task.completed, true);
  assert.equal(task.completedAt, AFTER_RESET.getTime());
  assert.equal(task.lastResetAt, weeklyResetStartMs(AFTER_RESET));
});

test("toggleParsedSideTask ignores retired chaos_gate and field_boss shared tasks without saving", async () => {
  const userDoc = makeUserDoc();
  let saveCalls = 0;
  userDoc.save = async () => { saveCalls += 1; };
  userDoc.accounts[0].sharedTasks.push(
    { taskId: "legacy-cg", preset: "chaos_gate", name: "Chaos Gate", reset: "scheduled", completed: false },
    { taskId: "legacy-fb", preset: "field_boss", name: "Field Boss", reset: "scheduled", completed: false },
  );
  const opts = baseOptions(userDoc);

  for (const id of ["legacy-cg", "legacy-fb"]) {
    const result = await toggleParsedSideTask({
      ...opts,
      parsed: parseTaskToggleValue(`shared::${id}`),
    });
    assert.deepEqual(result, { handled: true, ok: true });
  }
  assert.equal(saveCalls, 0);
  assert.equal(userDoc.accounts[0].sharedTasks[1].completed, false);
  assert.equal(userDoc.accounts[0].sharedTasks[2].completed, false);
});
