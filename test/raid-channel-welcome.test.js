"use strict";

process.env.RAID_MANAGER_ID = "test-manager";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder } = require("discord.js");
const { ARTIST_EMOJI_MAP } = require("../bot/models/ArtistEmoji");
const { RAID_LOG_EMOJI_MAP } = require("../bot/models/RaidLogEmoji");
const {
  RAID_BOARD_MENU_ID,
  buildRaidChannelWelcomeComponents,
  createRaidChannelEmbedBuilders,
} = require("../bot/services/raid/channel-monitor/channel-monitor-embeds");
const { parseRaidMessage } = require("../bot/services/raid/channel-monitor/channel-monitor-parser");
const { UI } = require("../bot/utils/raid/common/shared");

// Chosen, not measured: what fits one look on a phone. The rest is in the menu.
const BOARD_LIMIT = 600;
const { buildRaidChannelWelcomeEmbed } = createRaidChannelEmbedBuilders({ EmbedBuilder, UI });
const board = (lang) => buildRaidChannelWelcomeEmbed(lang).toJSON();
const textOf = ({ title, description, footer, fields }) => [title, description, footer.text, ...fields.flatMap(({ name, value }) => [name, value])].join("");

// The title of the board is how the bot finds a board it no longer tracks
// (channel-monitor-welcome.js), so it changes on purpose only.
const TITLES = {
  vi: "Clear xong thì báo tớ ở đây nha~",
  en: "Cleared a raid? Tell Artist here~",
  jp: "クリアしたら、こちらで教えてくださいませ～♪",
};

for (const [lang, title] of Object.entries(TITLES)) {
  test(`raid channel board (${lang}): short, under its known title, with no gap in the text`, () => {
    const embed = board(lang);
    assert.equal(embed.title, title);
    assert.ok(textOf(embed).length <= BOARD_LIMIT, `${textOf(embed).length} characters`);
    assert.doesNotMatch(textOf(embed), /\{\w+\}|welcome\./);
  });

  test(`raid channel board (${lang}): the bot reads every example and every short name on it`, () => {
    const examples = [...board(lang).description.matchAll(/^`([^`]+)`$/gm)].map(([, text]) => text);
    const parsed = examples.map((text) => parseRaidMessage(text));
    assert.equal(parsed.length, 4);
    assert.deepEqual(parsed.filter((result) => !result || result.error), []);

    const [raids, ...modes] = board(lang).fields[0].value.split("\n");
    for (const [, alias] of raids.matchAll(/`([^`]+)`/g)) assert.ok(parseRaidMessage(`${alias} hard Someone`), alias);
    for (const [, alias] of modes.join(" ").matchAll(/`([^`]+)`/g)) assert.ok(parseRaidMessage(`serca ${alias} Someone`), alias);
  });
}

test("raid channel board: its menu opens help pages in the language of the board", () => {
  const [menu] = buildRaidChannelWelcomeComponents("jp")[0].toJSON().components;
  assert.equal(menu.custom_id, RAID_BOARD_MENU_ID);
  assert.equal(menu.placeholder, "もっと見る...");
  assert.deepEqual(menu.options.map(({ value }) => value), ["post", "voice", "auto", "status", "task", "gold"]);
});

test("raid channel board: Artist's face and the difficulty tags stay within Discord's limits once uploaded", (t) => {
  t.after(() => {
    ARTIST_EMOJI_MAP.neutral = "";
    for (const name of Object.keys(RAID_LOG_EMOJI_MAP)) delete RAID_LOG_EMOJI_MAP[name];
  });
  ARTIST_EMOJI_MAP.neutral = "<:neutral_a1b2c3:123456789012345678>";
  for (const mode of ["solo", "normal", "hard", "nightmare"]) {
    for (const piece of [1, 2, 3]) RAID_LOG_EMOJI_MAP[`tag_${mode}${piece}`] = `<:tag_${mode}${piece}_a1b2c3:1234567890123456789>`;
  }
  const embed = board("en");
  assert.equal(embed.thumbnail.url, "https://cdn.discordapp.com/emojis/123456789012345678.png");
  assert.match(embed.description, /-# (<:em:\d+>){2} Serca/);
  assert.ok(embed.fields.every(({ value }) => value.length <= 1024));
});
