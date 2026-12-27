const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { HELP_ICON_EMOJI_MAP, getHelpIcon } = require("../bot/models/HelpIcon");
const { RAID_LOG_EMOJI_MAP } = require("../bot/models/RaidLogEmoji");
const {
  bootstrapHelpEmoji,
  bootstrapRaidLogEmoji,
  bootstrapEmojiFolder,
  getEmojiAssetDirs,
} = require("../bot/services/discord/emoji-bootstrap");

test("emoji bootstrap resolves icon folders from the repo root assets directory", () => {
  const dirs = getEmojiAssetDirs();

  assert.equal(path.basename(dirs.rootAssetsDir), "assets");
  assert.ok(fs.existsSync(path.join(dirs.classIconsDir, "bard.png")));
  assert.ok(fs.existsSync(path.join(dirs.artistIconsDir, "shy.png")));
  assert.ok(fs.existsSync(path.join(dirs.raidLogIconsDir, "brand.png")));
  assert.doesNotMatch(dirs.classIconsDir.replace(/\\/g, "/"), /\/bot\/assets\//);
  assert.doesNotMatch(dirs.artistIconsDir.replace(/\\/g, "/"), /\/bot\/assets\//);
});

test("generic emoji bootstrap uploads canonical art once and maps aliases to its id", async () => {
  const dirs = getEmojiAssetDirs();
  const postedNames = [];
  const client = {
    application: { id: "app-1" },
    rest: {
      get: async () => [],
      delete: async () => undefined,
      post: async (_route, { body }) => {
        postedNames.push(body.name);
        return { id: "emoji-1", name: body.name };
      },
    },
  };
  const emojiMap = {};

  const result = await bootstrapEmojiFolder(client, {
    namespace: "test-emoji",
    iconsDir: dirs.classIconsDir,
    emojiMap,
    resolveDisplayKey: (fileBase) => (
      ["soulmaster", "force_master"].includes(fileBase) ? fileBase : null
    ),
    aliasGroups: [["soulmaster", "force_master"]],
    mutationDelayMs: 0,
  });

  assert.equal(postedNames.length, 1);
  assert.match(postedNames[0], /^soulmaster_[0-9a-f]{6}$/);
  assert.equal(result.uploaded, 1);
  assert.equal(result.aliasResolved, 1);
  assert.equal(result.total, 2);
  assert.equal(emojiMap.soulmaster, emojiMap.force_master);
});

test("the help bootstrap uploads every icon of its folder", async (t) => {
  t.after(() => { for (const name of Object.keys(HELP_ICON_EMOJI_MAP)) delete HELP_ICON_EMOJI_MAP[name]; });
  let nextId = 0;
  const client = { application: { id: "app-1" }, rest: {
    get: async () => [],
    delete: async () => assert.fail("nothing to delete"),
    post: async (_route, { body }) => ({ id: String(nextId += 1), name: body.name }),
  } };

  const result = await bootstrapHelpEmoji(client);

  assert.deepEqual([result.uploaded, result.skipped], [fs.readdirSync(getEmojiAssetDirs().helpIconsDir).length, 0]);
  assert.match(getHelpIcon("home"), /^<:help_home_[0-9a-f]{6}:\d+>$/);
});

test("the raid-log bootstrap reuses every uploaded icon and leaves the other emojis alone", async (t) => {
  const files = fs.readdirSync(getEmojiAssetDirs().raidLogIconsDir);
  const crypto = require("node:crypto");
  const uploaded = files.map((file, index) => {
    const hash = crypto.createHash("md5").update(fs.readFileSync(path.join(getEmojiAssetDirs().raidLogIconsDir, file))).digest("hex").slice(0, 6);
    return { id: String(index), name: `${path.parse(file).name}_${hash}` };
  });
  t.after(() => { for (const name of Object.keys(RAID_LOG_EMOJI_MAP)) delete RAID_LOG_EMOJI_MAP[name]; });
  const refuse = async () => assert.fail("nothing to upload or delete");
  const client = { application: { id: "app-1" }, rest: {
    get: async () => [...uploaded, { id: "class", name: "bard_a1b2c3" }, { id: "face", name: "shy_a1b2c3" }], post: refuse, delete: refuse,
  } };

  const result = await bootstrapRaidLogEmoji(client);

  assert.deepEqual([result.reused, result.orphans, result.skipped], [files.length, 0, 0]);
  assert.match(RAID_LOG_EMOJI_MAP.bar75m4, /^<:bar75m4_[0-9a-f]{6}:\d+>$/);
  assert.match(RAID_LOG_EMOJI_MAP.brand, /^<:brand_/);
});

test("an oversized replacement keeps the uploaded emoji instead of deleting it", async (t) => {
  const os = require("node:os");
  const iconsDir = fs.mkdtempSync(path.join(os.tmpdir(), "emoji-oversize-"));
  t.after(() => fs.rmSync(iconsDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(iconsDir, "big.png"), Buffer.alloc(256 * 1024 + 1));
  const deleted = [];
  const posted = [];
  const client = {
    application: { id: "app-1" },
    rest: {
      get: async () => [{ id: "old-1", name: "big_aaaaaa" }],
      delete: async (route) => { deleted.push(route); },
      post: async (_route, { body }) => { posted.push(body.name); return { id: "new-1", name: body.name }; },
    },
  };
  const emojiMap = {};

  const result = await bootstrapEmojiFolder(client, {
    namespace: "test-emoji",
    iconsDir,
    emojiMap,
    resolveDisplayKey: (fileBase) => (fileBase === "big" ? "big" : null),
    mutationDelayMs: 0,
  });

  assert.deepEqual(deleted, []);
  assert.deepEqual(posted, []);
  assert.equal(emojiMap.big, "<:big_aaaaaa:old-1>");
  // The refresh failed, and the emoji kept in use still counts as active.
  assert.equal(result.failed, 1);
  assert.equal(result.reused, 1);
});
