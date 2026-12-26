"use strict";

const { SlashCommandBuilder } = require("discord.js");

function createRaidLogCommandDefinition() {
  return new SlashCommandBuilder()
    .setName("raid-log")
    .setDescription("Look up a character's public raid logs on lostark.bible")
    .setDescriptionLocalizations({
      vi: "Tra log raid public của một nhân vật trên lostark.bible",
      ja: "lostark.bible でキャラクターの公開レイドログを検索",
    })
    .setDMPermission(false);
}

module.exports = { createRaidLogCommandDefinition };
