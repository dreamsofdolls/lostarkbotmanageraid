"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  AttachmentBuilder,
  EmbedBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} = require("discord.js");

const COMPONENT_DEPS = { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder };
const { createCanvas, loadImage } = require("@napi-rs/canvas");

const UserBackground = require("../bot/models/userBackground");
const bgLoader = require("../bot/services/raid/bg-loader");
const raidBgModule = require("../bot/handlers/raid/bg");
const { createRaidBgCommand } = raidBgModule;

function makeUserModel(language = "en", accountNames = ["Roster A"]) {
  const doc = {
    language,
    accounts: accountNames.map((accountName) => ({ accountName })),
  };
  return {
    findOne: () => ({
      select: () => ({
        lean: async () => doc,
      }),
      lean: async () => doc,
    }),
  };
}

function makePngBuffer(width = 1600, height = 900, color = "#223344") {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer("image/png");
}

function makeSvgBuffer(width = 800, height = 600, color = "#223344") {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${color}"/></svg>`
  );
}

function insertPngChunkBeforeIdat(buffer, type, data) {
  const idatTypeOffset = buffer.indexOf(Buffer.from("IDAT", "ascii"));
  assert.notEqual(idatTypeOffset, -1, "test PNG should contain IDAT");
  const insertOffset = idatTypeOffset - 4;
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(0, 8 + data.length);
  return Buffer.concat([
    buffer.subarray(0, insertOffset),
    chunk,
    buffer.subarray(insertOffset),
  ]);
}

function arrayBufferFromBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function makeAttachment(buffer, overrides = {}) {
  return {
    url: overrides.url || "https://cdn.example/original.png",
    name: overrides.name || "background.png",
    contentType: Object.prototype.hasOwnProperty.call(overrides, "contentType")
      ? overrides.contentType
      : "image/png",
    size: overrides.size ?? buffer.length,
  };
}

function makeCollectorHarness() {
  const handlers = {};
  const collector = {
    on(event, handler) {
      handlers[event] = handler;
      return collector;
    },
    stop(reason) {
      Promise.resolve(handlers.end?.([], reason)).catch(() => {});
    },
  };
  return {
    handlers,
    message: { createMessageComponentCollector: () => collector },
  };
}

function makeSetOptions(attachments, mode = null, action = null) {
  const byName = new Map();
  for (let i = 0; i < attachments.length; i += 1) {
    byName.set(i === 0 ? "image" : `image_${i + 1}`, attachments[i]);
  }
  return {
    getSubcommand: () => "set",
    getAttachment: (name, required = false) => {
      const attachment = byName.get(name) || null;
      if (!attachment && required) {
        throw new Error(`Missing required test attachment: ${name}`);
      }
      return attachment;
    },
    getString: (name) => (name === "action" ? action : mode),
  };
}

test("raid-bg PNG sanitizer strips unsafe metadata chunks before decode", async () => {
  const png = makePngBuffer(800, 600);
  const withCabx = insertPngChunkBeforeIdat(
    png,
    "caBX",
    Buffer.from("c2pa metadata placeholder"),
  );

  assert.equal(
    raidBgModule.__test.detectMime({ contentType: "application/octet-stream" }, withCabx),
    "image/png",
  );

  const stripped = raidBgModule.__test.stripPngAncillaryChunks(withCabx);
  assert.ok(stripped.length < withCabx.length);
  assert.equal(stripped.indexOf(Buffer.from("caBX", "ascii")), -1);

  const decoded = await loadImage(stripped);
  assert.equal(decoded.width, 800);
  assert.equal(decoded.height, 600);
});

test("raid-bg detectMime trusts the bytes first, then the declared type without its parameters", () => {
  const { detectMime } = raidBgModule.__test;
  const svg = makeSvgBuffer();
  const xmlSvg = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
  const unknown = Buffer.from("not an image");

  for (const [buffer, mime] of [
    [svg, "image/svg+xml"],
    [xmlSvg, "image/svg+xml"],
    [makePngBuffer(8, 8), "image/png"],
    [jpeg, "image/jpeg"],
    [webp, "image/webp"],
  ]) {
    assert.equal(detectMime({ contentType: "image/gif" }, buffer), mime);
    assert.equal(detectMime({ contentType: null }, buffer), mime);
  }

  // Sniffing wins over what the client declared.
  assert.equal(detectMime({ contentType: "image/png" }, svg), "image/svg+xml");
  assert.equal(detectMime({ contentType: "image/jpeg" }, makePngBuffer(8, 8)), "image/png");
  assert.equal(detectMime({ contentType: "image/png" }, webp), "image/webp");

  // Unknown bytes fall back to the declared type, lower-cased and without parameters.
  assert.equal(detectMime({ contentType: "image/gif" }, unknown), "image/gif");
  assert.equal(detectMime({ contentType: "IMAGE/PNG; charset=x" }, unknown), "image/png");
  assert.equal(detectMime({ contentType: "application/octet-stream" }, unknown), "");
  assert.equal(detectMime({ contentType: null }, unknown), "");
  assert.equal(detectMime({}, unknown), "");
  assert.equal(detectMime({ contentType: "image/gif" }, Buffer.alloc(0)), "image/gif");
});

test("raid-bg set normalizes uploads to a wide embed image", async (t) => {
  const png = makePngBuffer(800, 1200);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(png),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-1" },
    options: makeSetOptions([
      makeAttachment(png, {
        url: "https://cdn.example/original.png",
        name: "background.png",
      }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  // The resize pipeline always re-encodes to JPEG, so the stored buffer
  // and mime should reflect the post-resize state regardless of source.
  assert.equal(savedUpdate.$set.discordId, "user-1");
  assert.equal(savedUpdate.$set.mode, "even");
  assert.equal(savedUpdate.$set.images.length, 1);
  assert.equal(savedUpdate.$set.images[0].mime, "image/jpeg");
  assert.ok(Buffer.isBuffer(savedUpdate.$set.images[0].imageData));
  assert.ok(savedUpdate.$set.images[0].imageData.length > 0);
  assert.ok(savedUpdate.$set.images[0].imageData.length <= 2 * 1024 * 1024);
  assert.equal(savedUpdate.$set.images[0].originalFilename, "background.png");
  assert.equal(savedUpdate.$set.images[0].width, 1600);
  assert.equal(savedUpdate.$set.images[0].height, 900);
  assert.equal(savedUpdate.$set.images[0].originalWidth, 800);
  assert.equal(savedUpdate.$set.images[0].originalHeight, 1200);
  const storedImage = await loadImage(savedUpdate.$set.images[0].imageData);
  assert.equal(storedImage.width, 1600);
  assert.equal(storedImage.height, 900);
  assert.deepEqual(savedUpdate.$set.assignments, [
    { accountName: "Roster A", accountKey: "roster a", imageIndex: 0 },
  ]);
  assert.equal(savedUpdate.$unset.imageData, "");
  assert.match(edits[0].embeds[0].data.title, /tucked away|Background/i);
});

test("raid-bg set accepts SVG uploads with generic mime and stores them as JPEG", async (t) => {
  const svg = makeSvgBuffer(800, 600);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(svg),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-svg" },
    options: makeSetOptions([
      makeAttachment(svg, {
        url: "https://cdn.example/background.svg",
        name: "background.svg",
        contentType: "application/octet-stream",
      }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.equal(savedUpdate.$set.images.length, 1);
  assert.equal(savedUpdate.$set.images[0].mime, "image/jpeg");
  assert.equal(savedUpdate.$set.images[0].originalMime, "image/svg+xml");
  assert.equal(savedUpdate.$set.images[0].originalWidth, 800);
  assert.equal(savedUpdate.$set.images[0].originalHeight, 600);
  assert.match(edits[0].embeds[0].data.title, /tucked away|Background/i);
});

test("raid-bg set can distribute multiple images across owned rosters", async (t) => {
  const pngA = makePngBuffer(1600, 900, "#112233");
  const pngB = makePngBuffer(1600, 900, "#445566");
  const buffers = new Map([
    ["https://cdn.example/a.png", pngA],
    ["https://cdn.example/b.png", pngB],
  ]);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async (url) => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(buffers.get(url)),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en", ["Roster A", "Roster B", "Roster C"]),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-multi" },
    options: makeSetOptions([
      makeAttachment(pngA, { url: "https://cdn.example/a.png", name: "a.png" }),
      makeAttachment(pngB, { url: "https://cdn.example/b.png", name: "b.png" }),
    ], "even"),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.equal(savedUpdate.$set.images.length, 2);
  assert.deepEqual(savedUpdate.$set.assignments.map((entry) => entry.imageIndex), [0, 1, 0]);
  assert.deepEqual(savedUpdate.$set.assignments.map((entry) => entry.accountKey), [
    "roster a",
    "roster b",
    "roster c",
  ]);
  assert.match(edits[0].embeds[0].data.fields[0].value, /2/);
});

test("raid-bg set counts shared rosters in the viewer's own image pool", async (t) => {
  const pngA = makePngBuffer(1600, 900, "#112233");
  const pngB = makePngBuffer(1600, 900, "#445566");
  const buffers = new Map([
    ["https://cdn.example/a.png", pngA],
    ["https://cdn.example/b.png", pngB],
  ]);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async (url) => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(buffers.get(url)),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en", ["Own Roster"]),
    getAccessibleAccounts: async () => [
      { accountName: "Own Roster", ownerDiscordId: "viewer", isOwn: true },
      { accountName: "Shared Roster", ownerDiscordId: "owner-a", isOwn: false },
    ],
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "viewer" },
    options: makeSetOptions([
      makeAttachment(pngA, { url: "https://cdn.example/a.png", name: "a.png" }),
      makeAttachment(pngB, { url: "https://cdn.example/b.png", name: "b.png" }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.equal(savedUpdate.$set.discordId, "viewer");
  assert.equal(savedUpdate.$set.images.length, 2);
  assert.deepEqual(savedUpdate.$set.assignments.map((entry) => entry.accountKey), [
    "own roster",
    "shared roster",
  ]);
  // Count now shows scenes / library cap (6), not / roster count.
  assert.match(edits[0].embeds[0].data.fields[0].value, /2\/6/);
});

test("raid-bg set saves more images than roster count (library decoupled from rosters)", async (t) => {
  const pngA = makePngBuffer(1600, 900, "#112233");
  const pngB = makePngBuffer(1600, 900, "#445566");
  const buffers = new Map([
    ["https://cdn.example/a.png", pngA],
    ["https://cdn.example/b.png", pngB],
  ]);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async (url) => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(buffers.get(url)),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en", ["Only Roster"]),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-decoupled" },
    options: makeSetOptions([
      makeAttachment(pngA, { url: "https://cdn.example/a.png", name: "a.png" }),
      makeAttachment(pngB, { url: "https://cdn.example/b.png", name: "b.png" }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  // Library no longer caps by roster count: 2 scenes save even with 1 roster.
  assert.equal(savedUpdate.$set.images.length, 2);
  // The single roster maps to scene #1; scene #2 is a spare.
  assert.deepEqual(savedUpdate.$set.assignments.map((entry) => entry.imageIndex), [0]);
});

test("raid-bg set action:extend appends the upload to the existing library", async (t) => {
  const existingPng = makePngBuffer(1600, 900, "#111111");
  const newPng = makePngBuffer(1600, 900, "#222222");
  const originalFetch = global.fetch;
  const originalFindOne = UserBackground.findOne;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async () => ({ ok: true, arrayBuffer: async () => arrayBufferFromBuffer(newPng) });
  UserBackground.findOne = () => ({
    lean: async () => ({
      mode: "even",
      images: [
        { imageData: existingPng, width: 1600, height: 900, originalFilename: "old.png", mime: "image/jpeg", sizeBytes: existingPng.length },
      ],
      assignments: [{ accountName: "Roster A", accountKey: "roster a", imageIndex: 0 }],
    }),
  });
  let savedUpdate = null;
  UserBackground.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { _id: "doc-1", ...update.$set };
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOne = originalFindOne;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en", ["Roster A", "Roster B"]),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-extend" },
    options: makeSetOptions(
      [makeAttachment(newPng, { url: "https://cdn.example/new.png", name: "new.png" })],
      null,
      "extend",
    ),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  // existing 1 + new 1 = 2 scenes, old kept first.
  assert.equal(savedUpdate.$set.images.length, 2);
  assert.deepEqual(savedUpdate.$set.images.map((image) => image.originalFilename), ["old.png", "new.png"]);
});

test("raid-bg set rejects under-min-dim uploads without writing to the database", async (t) => {
  const tinyPng = makePngBuffer(400, 300);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(tinyPng),
  });
  let persisted = false;
  UserBackground.findOneAndUpdate = async () => {
    persisted = true;
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-2" },
    options: makeSetOptions([
      makeAttachment(tinyPng, {
        url: "https://cdn.example/tiny.png",
        name: "tiny.png",
      }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.equal(persisted, false);
  assert.match(edits[0].embeds[0].data.description, /too tiny|400x300/i);
});

test("raid-bg set rejects oversized downloaded bytes even when attachment.size lies", async (t) => {
  const hugeBuffer = Buffer.alloc(8 * 1024 * 1024 + 1, 0xff);
  const originalFetch = global.fetch;
  const originalUpsert = UserBackground.findOneAndUpdate;
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(hugeBuffer),
  });
  let persisted = false;
  UserBackground.findOneAndUpdate = async () => {
    persisted = true;
  };
  t.after(() => {
    global.fetch = originalFetch;
    UserBackground.findOneAndUpdate = originalUpsert;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-oversize" },
    options: makeSetOptions([
      makeAttachment(hugeBuffer, {
        url: "https://cdn.example/oversize.png",
        name: "oversize.png",
        size: 1,
      }),
    ]),
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.equal(persisted, false);
  assert.match(edits[0].embeds[0].data.description, /chunky|8\.0 MB/i);
});

test("raid-bg view returns 'no background yet' when the collection is empty", async (t) => {
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    lean: async () => null,
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-3" },
    options: { getSubcommand: () => "view" },
    deferReply: async () => {},
    editReply: async (payload) => edits.push(payload),
  });

  assert.match(edits[0].embeds[0].data.title, /no background/i);
  assert.equal(edits[0].files, undefined);
});

test("raid-bg view renders a single-scene browser (image + scene dropdown + pager)", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    lean: async () => ({
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "stored-a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "stored-b.png" },
      ],
      assignments: [
        { accountName: "Roster A", accountKey: "roster a", imageIndex: 0 },
        { accountName: "Roster B", accountKey: "roster b", imageIndex: 1 },
      ],
      updatedAt: new Date(),
    }),
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-4" },
    options: { getSubcommand: () => "view" },
    deferReply: async () => {},
    // No createMessageComponentCollector on the return -> handler renders the
    // first frame and returns (no live collector needed for this assertion).
    editReply: async (payload) => { edits.push(payload); return payload; },
  });

  const payload = edits[0];
  // One scene shown as the embed image (not N stacked preview embeds).
  assert.equal(payload.embeds.length, 1);
  assert.equal(payload.embeds[0].data.image.url, "attachment://raid-bg-scene.jpg");
  assert.equal(payload.files.length, 1);
  const customIds = payload.components.flatMap((row) => row.components.map((c) => c.data.custom_id));
  assert.ok(customIds.includes("raidbg:scene"), "scene dropdown present");
  assert.ok(customIds.includes("raidbg:prev") && customIds.includes("raidbg:next"), "pager present");
});

test("raid-bg view clears stale attachments when paging scenes", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    lean: async () => ({
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "stored-a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "stored-b.png" },
      ],
      assignments: [],
      updatedAt: new Date(),
    }),
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
  });

  const harness = makeCollectorHarness();
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-view-page" },
    options: { getSubcommand: () => "view" },
    deferReply: async () => {},
    editReply: async () => harness.message,
  });

  assert.equal(typeof harness.handlers.collect, "function");
  let updatePayload = null;
  await harness.handlers.collect({
    customId: "raidbg:next",
    update: async (payload) => { updatePayload = payload; },
  });

  assert.deepEqual(updatePayload.attachments, []);
  assert.equal(updatePayload.files.length, 1);
  assert.equal(updatePayload.files[0].name, "raid-bg-scene.jpg");
  assert.deepEqual(updatePayload.files[0].attachment, pngB, "next advances to scene 2");

  let prevPayload = null;
  await harness.handlers.collect({
    customId: "raidbg:prev",
    update: async (payload) => { prevPayload = payload; },
  });
  assert.deepEqual(prevPayload.files[0].attachment, pngA, "prev returns to scene 1");

  let selectPayload = null;
  await harness.handlers.collect({
    customId: "raidbg:scene",
    values: ["1"],
    update: async (payload) => { selectPayload = payload; },
  });
  assert.deepEqual(selectPayload.files[0].attachment, pngB, "scene select jumps to scene 2");

  let ignoredCalled = false;
  await harness.handlers.collect({
    customId: "constructor",
    update: async () => { ignoredCalled = true; },
  });
  assert.equal(ignoredCalled, false, "unknown or inherited action keys are ignored");
});

test("raid-bg view logs a failed scene page instead of crashing the bot", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    lean: async () => ({
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "stored-a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "stored-b.png" },
      ],
      assignments: [],
      updatedAt: new Date(),
    }),
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
  });
  const errors = [];
  t.mock.method(console, "error", (...args) => { errors.push(args); });

  const harness = makeCollectorHarness();
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-view-expired" },
    options: { getSubcommand: () => "view" },
    deferReply: async () => {},
    editReply: async () => harness.message,
  });

  const unknownInteraction = Object.assign(new Error("Unknown interaction"), { code: 10062 });
  // An unhandled rejection here would reach process-lifecycle and exit the bot.
  await harness.handlers.collect({
    customId: "raidbg:next",
    update: async () => { throw unknownInteraction; },
  });

  assert.equal(errors.length, 1);
  assert.equal(errors[0].at(-1), unknownInteraction);
});

test("raid-bg edit (no image) opens the delete picker", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    lean: async () => ({
      _id: "doc-existing",
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "b.png" },
      ],
      assignments: [
        { accountName: "Roster A", accountKey: "roster a", imageIndex: 0 },
        { accountName: "Roster B", accountKey: "roster b", imageIndex: 1 },
      ],
      updatedAt: new Date(),
    }),
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-edit-del" },
    options: { getSubcommand: () => "edit", getAttachment: () => null },
    deferReply: async () => {},
    editReply: async (payload) => { edits.push(payload); return payload; },
  });

  const customIds = edits[0].components.flatMap((row) => row.components.map((c) => c.data.custom_id));
  assert.ok(customIds.includes("raidbg:scene"), "scene picker present");
  assert.ok(customIds.includes("raidbg:dodelete"), "delete-this button present");
  assert.ok(customIds.includes("raidbg:deleteall"), "delete-all button present");
  assert.ok(!customIds.includes("raidbg:doreplace"), "no replace button in delete mode");
});

test("raid-bg edit delete-all clears stale scene attachments", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  const originalDeleteOne = UserBackground.deleteOne;
  let deleteFilter = null;
  UserBackground.findOne = () => ({
    lean: async () => ({
      _id: "doc-existing",
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "b.png" },
      ],
      assignments: [],
      updatedAt: new Date(),
    }),
  });
  UserBackground.deleteOne = async (filter) => {
    deleteFilter = filter;
    return { deletedCount: 1 };
  };
  t.after(() => {
    UserBackground.findOne = originalFindOne;
    UserBackground.deleteOne = originalDeleteOne;
    bgLoader.clearBackgroundCache();
  });

  const harness = makeCollectorHarness();
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-edit-delete-all" },
    options: { getSubcommand: () => "edit", getAttachment: () => null },
    deferReply: async () => {},
    editReply: async () => harness.message,
  });

  assert.equal(typeof harness.handlers.collect, "function");
  let updatePayload = null;
  await harness.handlers.collect({
    customId: "raidbg:deleteall",
    update: async (payload) => { updatePayload = payload; },
  });

  assert.deepEqual(deleteFilter, { discordId: "user-edit-delete-all" });
  assert.deepEqual(updatePayload.files, []);
  assert.deepEqual(updatePayload.attachments, []);
  assert.deepEqual(updatePayload.components, []);
});

test("compactAssignmentsAfterRemove reindexes assignments after a slot is removed", () => {
  const { compactAssignmentsAfterRemove } = raidBgModule.__test;
  const assignments = [
    { accountName: "A", accountKey: "a", imageIndex: 0 },
    { accountName: "B", accountKey: "b", imageIndex: 1 },
    { accountName: "C", accountKey: "c", imageIndex: 2 },
  ];
  // Drop image index 1 (2 scenes remain): the >1 index shifts down, the ==1
  // index clamps into range.
  const out = compactAssignmentsAfterRemove(assignments, 1, 2);
  assert.deepEqual(out.map((entry) => entry.imageIndex), [0, 1, 1]);
});

test("raid-bg edit (with image) validates the new upload then opens the replace picker", async (t) => {
  const stored = makePngBuffer(1200, 720, "#112233");
  const incoming = makePngBuffer(1600, 900, "#445566");
  const originalFindOne = UserBackground.findOne;
  const originalFetch = global.fetch;
  UserBackground.findOne = () => ({
    lean: async () => ({
      _id: "doc-existing",
      mode: "even",
      images: [{ imageData: stored, width: 1200, height: 720, originalFilename: "old.png" }],
      assignments: [{ accountName: "Roster A", accountKey: "roster a", imageIndex: 0 }],
      updatedAt: new Date(),
    }),
  });
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => arrayBufferFromBuffer(incoming),
  });
  t.after(() => {
    UserBackground.findOne = originalFindOne;
    global.fetch = originalFetch;
    bgLoader.clearBackgroundCache();
  });

  const edits = [];
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-edit-rep" },
    options: {
      getSubcommand: () => "edit",
      getAttachment: () => makeAttachment(incoming, { url: "https://cdn.example/new.png", name: "new.png" }),
    },
    deferReply: async () => {},
    editReply: async (payload) => { edits.push(payload); return payload; },
  });

  const customIds = edits[0].components.flatMap((row) => row.components.map((c) => c.data.custom_id));
  assert.ok(customIds.includes("raidbg:doreplace"), "replace button present");
  assert.ok(!customIds.includes("raidbg:deleteall"), "no delete controls in replace mode");
});

test("bg-loader cache returns the same buffer on subsequent calls", async (t) => {
  const png = makePngBuffer(1600, 900);
  const ts = new Date();
  const originalFindOne = UserBackground.findOne;
  let metaCalls = 0;
  let dataCalls = 0;
  UserBackground.findOne = (_filter) => ({
    select: (proj) => ({
      lean: async () => {
        if (String(proj).includes("imageData")) {
          dataCalls += 1;
          return {
            images: [
              { imageData: png },
            ],
            assignments: [
              { accountName: "Roster A", accountKey: "roster a", imageIndex: 0 },
            ],
            mode: "even",
            updatedAt: ts,
          };
        }
        metaCalls += 1;
        return { updatedAt: ts };
      },
    }),
  });
  bgLoader.clearBackgroundCache();
  t.after(() => {
    UserBackground.findOne = originalFindOne;
    bgLoader.clearBackgroundCache();
  });

  const first = await bgLoader.loadBackgroundBuffer("cache-user", { accountName: "Roster A" });
  const second = await bgLoader.loadBackgroundBuffer("cache-user", { accountName: "Roster A" });

  assert.ok(Buffer.isBuffer(first));
  assert.equal(first, second);
  assert.equal(dataCalls, 1);
  assert.equal(metaCalls, 1, "only a cached buffer needs a separate version probe");
});

test("bg-loader selects the assigned image for the requested roster", async (t) => {
  const pngA = makePngBuffer(1600, 900, "#112233");
  const pngB = makePngBuffer(1600, 900, "#445566");
  const ts = new Date();
  const originalFindOne = UserBackground.findOne;
  UserBackground.findOne = () => ({
    select: (proj) => ({
      lean: async () => {
        if (String(proj).includes("imageData")) {
          return {
            images: [
              { imageData: pngA },
              { imageData: pngB },
            ],
            assignments: [
              { accountName: "Roster A", accountKey: "roster a", imageIndex: 0 },
              { accountName: "Roster B", accountKey: "roster b", imageIndex: 1 },
            ],
            mode: "even",
            updatedAt: ts,
          };
        }
        return { updatedAt: ts };
      },
    }),
  });
  bgLoader.clearBackgroundCache();
  t.after(() => {
    UserBackground.findOne = originalFindOne;
    bgLoader.clearBackgroundCache();
  });

  const selected = await bgLoader.loadBackgroundBuffer("owner-user", { accountName: "Roster B" });

  assert.equal(selected, pngB);
});

test("bg-loader shares overlapping Mongo reads across rosters and rechecks later requests", async (t) => {
  const images = [Buffer.from('image-a'), Buffer.from('image-b')];
  let version = 1;
  const reads = { meta: 0, data: 0 };
  t.mock.method(UserBackground, 'findOne', () => ({
    select: (projection) => ({ lean: async () => {
      const data = projection.includes('imageData');
      reads[data ? 'data' : 'meta'] += 1;
      await Promise.resolve();
      return data ? {
        updatedAt: version,
        images: images.map(imageData => ({ imageData })),
        assignments: [
          { accountKey: 'roster a', imageIndex: 0 },
          { accountKey: 'roster b', imageIndex: 1 },
        ],
      } : { updatedAt: version };
    } }),
  }));
  bgLoader.clearBackgroundCache();
  t.after(() => bgLoader.clearBackgroundCache());

  const buffers = await Promise.all([
    bgLoader.loadBackgroundBuffer('shared-user', { accountName: 'Roster A' }),
    bgLoader.loadBackgroundBuffer('shared-user', { accountName: 'Roster B' }),
  ]);
  assert.deepEqual(buffers, images);
  assert.deepEqual(reads, { meta: 0, data: 1 });

  version = 2;
  images[0] = Buffer.from('new-image-a');
  assert.equal(await bgLoader.loadBackgroundBuffer('shared-user', { accountName: 'Roster A' }), images[0]);
  assert.deepEqual(reads, { meta: 1, data: 2 });
});

test("bg-loader keeps owner reads isolated and retries after a failed read", async (t) => {
  let fail = true;
  const reads = [];
  t.mock.method(UserBackground, 'findOne', ({ discordId }) => ({
    select: (projection) => ({ lean: async () => {
      reads.push({ discordId, projection });
      if (fail && discordId === 'owner-a') throw new Error('temporary read failure');
      return projection.includes('imageData')
        ? { updatedAt: 1, imageData: Buffer.from(discordId) }
        : { updatedAt: 1 };
    } }),
  }));
  bgLoader.clearBackgroundCache();
  t.after(() => bgLoader.clearBackgroundCache());
  const [failed, other] = await Promise.all([
    bgLoader.loadBackgroundBuffer('owner-a'),
    bgLoader.loadBackgroundBuffer('owner-b'),
  ]);
  assert.equal(failed, null);
  assert.equal(other.toString(), 'owner-b');
  fail = false;
  assert.equal((await bgLoader.loadBackgroundBuffer('owner-a')).toString(), 'owner-a');
  assert.equal(reads.filter(read => read.discordId === 'owner-a' && read.projection.includes('imageData')).length, 2);
});

test("bg-loader cold reads do not probe metadata and never retain a deleted image", async t => {
  const reads = [];
  let doc = { updatedAt: 1, imageData: Buffer.from('legacy-image') };
  t.mock.method(UserBackground, 'findOne', () => ({ select: projection => ({ lean: async () => {
    reads.push(projection);
    return doc;
  } }) }));
  bgLoader.clearBackgroundCache();
  t.after(() => bgLoader.clearBackgroundCache());
  assert.equal((await bgLoader.loadBackgroundBuffer('cold-user')).toString(), 'legacy-image');
  assert.equal(reads.length, 1);
  assert.ok(reads[0].includes('imageData'));
  doc = null;
  assert.equal(await bgLoader.loadBackgroundBuffer('cold-user'), null);
  assert.equal(reads.at(-1), 'updatedAt');
  doc = { updatedAt: 2, imageData: Buffer.from('replacement') };
  assert.equal((await bgLoader.loadBackgroundBuffer('cold-user')).toString(), 'replacement');
  assert.equal(reads.length, 3);
});

test("bg-loader respects invalidation while a cached image version probe is pending", async t => {
  let doc = { updatedAt: 1, imageData: Buffer.from('old-image') };
  let releaseMeta;
  let metaStarted;
  const started = new Promise(resolve => { metaStarted = resolve; });
  t.mock.method(UserBackground, 'findOne', () => ({ select: projection => ({ lean: () => {
    if (projection === 'updatedAt') {
      metaStarted();
      return new Promise(resolve => { releaseMeta = resolve; });
    }
    return Promise.resolve(doc);
  } }) }));
  bgLoader.clearBackgroundCache();
  t.after(() => bgLoader.clearBackgroundCache());
  await bgLoader.loadBackgroundBuffer('updated-owner');
  const pending = bgLoader.loadBackgroundBuffer('updated-owner');
  await started;
  bgLoader.clearBackgroundCache('updated-owner');
  doc = { updatedAt: 2, imageData: Buffer.from('new-image') };
  releaseMeta({ updatedAt: 1 });
  assert.equal((await pending).toString(), 'new-image');
});

test("raid-bg edit defers before DB write, skips racing end editReply on done, and preserves state on persist failure", async (t) => {
  const pngA = makePngBuffer(1200, 720, "#112233");
  const pngB = makePngBuffer(1200, 720, "#445566");
  const originalFindOne = UserBackground.findOne;
  const originalUpsert = UserBackground.findOneAndUpdate;
  const originalDeleteOne = UserBackground.deleteOne;
  const events = [];
  let failUpsert = true;
  UserBackground.findOne = () => ({
    lean: async () => ({
      _id: "doc-existing",
      mode: "even",
      images: [
        { imageData: pngA, width: 1200, height: 720, originalFilename: "a.png" },
        { imageData: pngB, width: 1200, height: 720, originalFilename: "b.png" },
      ],
      assignments: [],
      updatedAt: new Date(),
    }),
  });
  UserBackground.findOneAndUpdate = async () => {
    events.push("upsert");
    if (failUpsert) throw new Error("mongo unavailable");
    return {};
  };
  UserBackground.deleteOne = async () => {
    events.push("deleteOne");
    return { deletedCount: 1 };
  };
  t.after(() => {
    UserBackground.findOne = originalFindOne;
    UserBackground.findOneAndUpdate = originalUpsert;
    UserBackground.deleteOne = originalDeleteOne;
    bgLoader.clearBackgroundCache();
  });

  const harness = makeCollectorHarness();
  let interactionEditsAfterInit = 0;
  let initialEditDone = false;
  const command = createRaidBgCommand({
    User: makeUserModel("en"),
    AttachmentBuilder,
    EmbedBuilder,
    MessageFlags,
    ...COMPONENT_DEPS,
  });

  await command.handleRaidBgCommand({
    guild: { id: "guild-1" },
    user: { id: "user-edit-race" },
    options: { getSubcommand: () => "edit", getAttachment: () => null },
    deferReply: async () => {},
    editReply: async () => {
      if (initialEditDone) interactionEditsAfterInit += 1;
      initialEditDone = true;
      return harness.message;
    },
  });

  // 1) Failed delete must defer before upsert, editReply with failure, and keep both images in state.
  let failedReply = null;
  await harness.handlers.collect({
    customId: "raidbg:dodelete",
    deferUpdate: async () => { events.push("defer-1"); },
    editReply: async (payload) => { events.push("editReply-1"); failedReply = payload; },
    update: async () => { throw new Error("must not call update after deferUpdate"); },
  });
  assert.deepEqual(events.slice(0, 3), ["defer-1", "upsert", "editReply-1"]);
  assert.ok(failedReply?.embeds?.length);

  // 2) After failed delete, switching scene still sees both images (state was not mutated early).
  let scenePayload = null;
  await harness.handlers.collect({
    customId: "raidbg:scene",
    values: ["1"],
    update: async (payload) => { scenePayload = payload; },
  });
  assert.ok(scenePayload?.embeds?.length);

  // 3) Clear all defers before deleteOne and collector.stop("done") does not race interaction.editReply.
  let clearedReply = null;
  await harness.handlers.collect({
    customId: "raidbg:deleteall",
    deferUpdate: async () => { events.push("defer-2"); },
    editReply: async (payload) => { events.push("editReply-2"); clearedReply = payload; },
    update: async () => { throw new Error("must not call update after deferUpdate"); },
  });
  await Promise.resolve();
  assert.deepEqual(events.slice(3), ["defer-2", "deleteOne", "editReply-2"]);
  assert.deepEqual(clearedReply.components, []);
  assert.equal(interactionEditsAfterInit, 0);
});

test("raid-bg scene browser caps a long assigned list inside one embed field", () => {
  const { buildSceneBrowserPayload } = require("../bot/handlers/raid/bg/scene-browser");
  const { t } = require("../bot/services/i18n");
  const names = Array.from({ length: 120 }, (_, index) => `Rostername${String(index).padStart(3, "0")}`);
  const payload = buildSceneBrowserPayload({
    images: [{ imageData: Buffer.alloc(10), width: 10, height: 10 }],
    assignments: names.map((accountName) => ({ accountName, imageIndex: 0 })),
    mode: "even", index: 0, variant: "view", lang: "en",
    AttachmentBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  });
  const field = payload.embeds[0].toJSON().fields.find((entry) => entry.name === t("raidBg.browse.assignedLabel", "en"));
  assert.ok(field.value.length <= 1024, `${field.value.length} chars`);
  const shown = (field.value.match(/`Rostername\d{3}`/g) || []).length;
  assert.ok(shown > 0 && shown < names.length, `${shown} shown`);
  assert.ok(field.value.endsWith(t("raidBg.browse.assignedMore", "en", { count: names.length - shown })), field.value.slice(-40));
});
