"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder } = require("discord.js");

const {
  attachRaidStatusComponentCollector,
} = require("../bot/handlers/raid-status/components/component-collector");

test("raid-status navigation refreshes an aged snapshot before applying the route", async () => {
  const listeners = new Map();
  const calls = [];
  const collector = {
    on(event, handler) {
      listeners.set(event, handler);
      return this;
    },
  };
  const interaction = {
    user: { id: "owner" },
    editReply: async () => {
      calls.push("edit");
      return {};
    },
  };

  attachRaidStatusComponentCollector({
    EmbedBuilder: { from: (embed) => embed },
    User: {},
    interaction,
    message: { createMessageComponentCollector: () => collector },
    lang: "en",
    sessionMs: 60_000,
    taskAutoRefreshGraceMs: 1_000,
    getAccounts: () => [],
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    buildCurrentEmbeds: () => [{}],
    buildEmbedAndCanvas: async () => {
      calls.push("render");
      return { embeds: [{}] };
    },
    buildComponents: () => [],
    componentRouteHandlers: {
      next: async () => {
        calls.push("handler");
      },
    },
    refreshStateIfStale: async () => {
      calls.push("refresh");
    },
  });

  await listeners.get("collect")({
    customId: "status:next",
    user: { id: "owner" },
    deferUpdate: async () => {
      calls.push("defer");
    },
  });

  assert.deepEqual(calls, ["defer", "refresh", "handler", "render", "edit"]);
});

test("a throwing raid-status handler is reported to the clicker instead of rejecting the listener", async () => {
  const listeners = new Map();
  const followUps = [];
  const edits = [];
  attachRaidStatusComponentCollector({
    EmbedBuilder,
    User: {},
    interaction: {
      user: { id: "owner" },
      editReply: async (payload) => {
        edits.push(payload);
        return {};
      },
    },
    message: {
      createMessageComponentCollector: () => ({
        on(event, handler) {
          listeners.set(event, handler);
          return this;
        },
      }),
    },
    lang: "en",
    sessionMs: 60_000,
    taskAutoRefreshGraceMs: 1_000,
    getAccounts: () => [],
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    buildCurrentEmbeds: () => [{}],
    buildEmbedAndCanvas: async () => ({ embeds: [{}] }),
    buildComponents: () => [],
    componentRouteHandlers: {
      next: async () => {
        throw new Error("mongo unavailable");
      },
    },
    refreshStateIfStale: async () => {},
  });

  await listeners.get("collect")({
    customId: "status:next",
    user: { id: "owner" },
    deferred: false,
    async deferUpdate() {
      this.deferred = true;
    },
    async followUp(payload) {
      followUps.push(payload);
    },
  });

  assert.equal(followUps.length, 1);
  // A failing button gets its own notice, not the Refresh progress one.
  assert.match(followUps[0].embeds[0].toJSON().title, /^❌ {2}This button did not run$/);
  assert.match(followUps[0].embeds[0].toJSON().description, /the card stays as it was/);
  assert.deepEqual(edits, []);
});

test("a raid-status click whose defer fails is logged under its label and goes no further", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const listeners = new Map();
  const steps = [];
  attachRaidStatusComponentCollector({
    EmbedBuilder,
    User: {},
    interaction: {
      user: { id: "owner" },
      editReply: async () => {
        steps.push("card edit");
        return {};
      },
    },
    message: {
      createMessageComponentCollector: () => ({
        on(event, handler) {
          listeners.set(event, handler);
          return this;
        },
      }),
    },
    lang: "en",
    sessionMs: 60_000,
    taskAutoRefreshGraceMs: 1_000,
    getAccounts: () => [],
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    buildCurrentEmbeds: () => [{}],
    buildEmbedAndCanvas: async () => ({ embeds: [{}] }),
    buildComponents: () => [],
    componentRouteHandlers: {
      next: async () => {
        steps.push("handler");
      },
    },
    refreshStateIfStale: async () => {
      steps.push("refresh");
    },
  });
  const gone = () => Promise.reject(new Error("Unknown interaction"));
  const answered = async () => {
    steps.push("answer");
  };

  await listeners.get("collect")({
    customId: "status:next", user: { id: "owner" }, deferUpdate: gone, followUp: answered,
  });
  await listeners.get("collect")({
    customId: "status:next", user: { id: "someone-else" }, deferReply: gone, editReply: answered, followUp: answered,
  });

  assert.deepEqual(steps, []);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["[raid-status component] defer failed:", "Unknown interaction"],
    ["[raid-status component] non-owner defer failed:", "Unknown interaction"],
  ]);
});

// A collector whose card and controls both name the page they were built
// for. Page 1's background is slow (a first Mongo read), page 2's is fast.
function attachPagedCollector({ backgroundMs = [0, 60, 5], refreshMs = 0 } = {}) {
  const listeners = new Map();
  const edits = [];
  const picks = [];
  const pages = ["Alpha", "Bravo", "Charlie"];
  let page = 0;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  attachRaidStatusComponentCollector({
    EmbedBuilder: class extends EmbedBuilder {
      static from(embed) {
        return { ...embed, setFooter() { this.expired = true; } };
      }
    },
    User: {},
    interaction: {
      user: { id: "owner" },
      editReply: async (payload) => {
        edits.push({
          card: payload.embeds[0].shows,
          controls: payload.components[0].page,
          disabled: payload.components[0].disabled,
        });
        return {};
      },
    },
    message: {
      createMessageComponentCollector: () => ({
        on(event, handler) {
          listeners.set(event, handler);
          return this;
        },
      }),
    },
    lang: "en",
    sessionMs: 60_000,
    taskAutoRefreshGraceMs: 1_000,
    getAccounts: () => pages.map((accountName) => ({ accountName })),
    getCurrentPage: () => page,
    getCurrentView: () => "raid",
    buildCurrentEmbeds: () => [{ shows: pages[page] }],
    buildEmbedAndCanvas: async () => {
      const embeds = [{ shows: pages[page] }];
      await sleep(backgroundMs[page]);
      return { embeds };
    },
    buildComponents: (disabled) => [{ page: pages[page], disabled }],
    componentRouteHandlers: {
      next: async () => {
        page += 1;
      },
      goldReset: () => {
        throw new Error("broken before its first await");
      },
      // Reads its page at the start, then works on.
      goldReceive: async () => {
        picks.push(pages[page]);
        await sleep(40);
        picks.push(`saved, card on ${pages[page]}`);
      },
    },
    refreshStateIfStale: () => sleep(refreshMs),
  });
  const click = () => listeners.get("collect")({
    customId: "status:next",
    user: { id: "owner" },
    deferUpdate: () => sleep(10),
  });
  return { listeners, edits, picks, click, sleep };
}

test("two quick page clicks never leave one page's card with another page's controls", async () => {
  const { edits, click, sleep } = attachPagedCollector();
  const first = click();
  await sleep(12);
  const second = click();
  await Promise.all([first, second]);

  for (const edit of edits) assert.equal(edit.card, edit.controls);
  assert.deepEqual(edits.at(-1), { card: "Charlie", controls: "Charlie", disabled: false });
});

test("presses are acted on in the order they were made, whichever acknowledgement returns first", async () => {
  const { listeners, edits, picks, click, sleep } = attachPagedCollector();
  const pick = listeners.get("collect")({
    customId: "status-gold:receive", user: { id: "owner" }, deferUpdate: () => sleep(30),
  });
  await Promise.all([pick, click()]);

  // The page turns while the pick is still being saved: only the start is waited for.
  assert.deepEqual(picks, ["Alpha", "saved, card on Bravo"]);
  assert.equal(edits.at(-1).card, "Bravo");
});

test("a press waits for the fresh snapshot the one before it reads", async () => {
  const { listeners, picks, click } = attachPagedCollector({ refreshMs: 30 });
  const turn = click();
  await listeners.get("collect")({
    customId: "status-gold:receive", user: { id: "owner" }, deferUpdate: async () => {},
  });
  await turn;

  assert.equal(picks[0], "Bravo");
});

test("a press that fails before its handler is under way does not hold back the one after it", async (t) => {
  for (const name of ["warn", "error"]) t.mock.method(console, name, () => {});
  const { listeners, edits, picks, click, sleep } = attachPagedCollector();
  const press = (customId, deferUpdate) => listeners.get("collect")({
    customId, user: { id: "owner" }, deferUpdate, deferred: true, followUp: async () => {},
  });
  const unanswered = press("status-gold:receive", () => sleep(30).then(() => { throw new Error("Unknown interaction"); }));
  const broken = press("status-gold:reset", async () => {});
  await Promise.all([unanswered, broken, click()]);

  assert.deepEqual(picks, []);
  assert.equal(edits.at(-1).card, "Bravo");
});

test("a redraw that finishes after the session ended leaves the expired card", async () => {
  const { listeners, edits, click, sleep } = attachPagedCollector({ backgroundMs: [0, 60, 60] });
  const pending = click();
  await sleep(20);
  await listeners.get("end")();
  await pending;

  assert.equal(edits.length, 1);
  assert.equal(edits[0].disabled, true);
});

test("ending raid-status runs active-session cleanup once", async () => {
  const listeners = new Map();
  let cleanupCalls = 0;
  attachRaidStatusComponentCollector({
    EmbedBuilder: { from: (embed) => ({ ...embed, setFooter() {} }) },
    User: {},
    interaction: { user: { id: "owner" }, editReply: async () => ({}) },
    message: {
      createMessageComponentCollector: () => ({
        on(event, handler) {
          listeners.set(event, handler);
          return this;
        },
      }),
    },
    lang: "en",
    sessionMs: 60_000,
    taskAutoRefreshGraceMs: 1_000,
    getAccounts: () => [],
    getCurrentPage: () => 0,
    getCurrentView: () => "raid",
    buildCurrentEmbeds: () => [{}],
    buildEmbedAndCanvas: async () => ({ embeds: [{}] }),
    buildComponents: () => [],
    componentRouteHandlers: {},
    onEnd: () => {
      cleanupCalls += 1;
    },
  });

  await listeners.get("end")();

  assert.equal(cleanupCalls, 1);
});
