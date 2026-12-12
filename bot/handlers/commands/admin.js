"use strict";

const { SlashCommandBuilder, PermissionFlagsBits, ChannelType } = require("discord.js");
const {
  RAID_ANNOUNCE_ACTION_CHOICES,
} = require("../raid/announce/actions");

function createRaidChannelCommandDefinition() {
  const raidChannelCommand = new SlashCommandBuilder()
    .setName("raid-channel")
    .setDescription("Configure the raid monitor channel")
    .setDescriptionLocalizations({
      vi: "Cấu hình kênh raid monitor",
      ja: "レイドモニターチャンネルを設定",
    })
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("config")
        .setDescription("Config action to run")
        .setDescriptionLocalizations({
          vi: "Hành động cấu hình cần chạy",
          ja: "実行する設定アクション",
        })
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("Which action to run")
            .setDescriptionLocalizations({
              vi: "Chọn action để chạy",
              ja: "実行するアクションを選択",
            })
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription("Target text channel (for action=set)")
            .setDescriptionLocalizations({
              vi: "Text channel đích (cho action=set)",
              ja: "対象テキストチャンネル（action=set 用）",
            })
            .setRequired(false)
            .addChannelTypes(ChannelType.GuildText)
        )
        .addStringOption((opt) =>
          opt
            .setName("language")
            .setDescription("Broadcast language (for action=set-language)")
            .setDescriptionLocalizations({
              vi: "Ngôn ngữ broadcast (cho action=set-language)",
              ja: "配信言語（action=set-language 用）",
            })
            .setRequired(false)
            .addChoices(
              { name: "🇻🇳 Tiếng Việt", value: "vi" },
              { name: "🇯🇵 日本語", value: "jp" },
              { name: "🇬🇧 English", value: "en" },
            )
        )
    );

  return raidChannelCommand;
}

function createRaidAutoManageCommandDefinition() {
  const raidAutoManageCommand = new SlashCommandBuilder()
    .setName("raid-auto-manage")
    .setDescription("Auto-sync raid progress from lostark.bible")
    .setDescriptionLocalizations({
      vi: "Tự động đồng bộ tiến độ raid từ lostark.bible",
      ja: "lostark.bible からレイド進捗を自動同期",
    })
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName("action")
        .setDescription("on · off · sync · status · local-on · local-off · reset")
        .setDescriptionLocalizations({
          vi: "on · off · sync · status · local-on · local-off · reset",
          ja: "on · off · sync · status · local-on · local-off · reset",
        })
        .setRequired(true)
        // Autocomplete, rather than static choices, hides redundant and
        // mutex-blocked actions from the dropdown. Seven actions total
        // (bible on/off/sync, local on/off, status, reset); filter logic lives
        // in handleRaidAutoManageAutocomplete and reads both flags.
        .setAutocomplete(true)
    );

  return raidAutoManageCommand;
}

function createRaidAnnounceCommandDefinition({ announcementTypeKeys, announcementTypeEntry }) {
  const raidAnnounceCommand = new SlashCommandBuilder()
    .setName("raid-announce")
    .setDescription("[Admin] Configure Artist's channel announcements")
    .setDescriptionLocalizations({
      vi: "[Admin] Cấu hình thông báo kênh của Artist",
      ja: "[Admin] Artist のチャンネルアナウンスを設定",
    })
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName("type")
        .setDescription("Announcement type")
        .setDescriptionLocalizations({
          vi: "Loại announcement",
          ja: "アナウンスの種類",
        })
        .setRequired(true)
        .addChoices(
          // Display clean localized labels; key is the `value` under the hood.
          ...announcementTypeKeys().map((key) => ({
            name: announcementTypeEntry(key, "en").label,
            name_localizations: {
              vi: announcementTypeEntry(key, "vi").label,
              ja: announcementTypeEntry(key, "jp").label,
            },
            value: key,
          }))
        )
    )
    .addStringOption((opt) =>
      opt
        .setName("action")
        .setDescription("What to do with the selected announcement")
        .setDescriptionLocalizations({
          vi: "Làm gì với announcement đã chọn",
          ja: "選択したアナウンスへの操作",
        })
        .setRequired(true)
        // These five actions are fixed. Static choices render immediately and
        // avoid Discord's short autocomplete deadline depending on Mongo.
        .addChoices(...RAID_ANNOUNCE_ACTION_CHOICES)
    )
    .addChannelOption((opt) =>
      opt
        .setName("channel")
        .setDescription("Destination channel (required when action = Set channel override)")
        .setDescriptionLocalizations({
          vi: "Kênh đích (bắt buộc khi action = Set channel override)",
          ja: "配信先チャンネル（action = Set channel override の場合は必須）",
        })
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildText)
    );

  return raidAnnounceCommand;
}

// Administrator as the default permission keeps it out of members' command
// list; the handler still allows only the application owner.
function createRaidServerCommandDefinition() {
  return new SlashCommandBuilder()
    .setName("raid-server")
    .setDescription("Bot owner: list the servers Artist is in, or remove her from one")
    .setDescriptionLocalizations({
      vi: "Chủ bot: xem các server Artist đang ở, hoặc rút Artist khỏi một server",
      ja: "Bot owner: Artist がいるサーバーの一覧、またはサーバーから退出",
    })
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("List the servers Artist is in")
        .setDescriptionLocalizations({
          vi: "Xem các server Artist đang ở",
          ja: "Artist がいるサーバーの一覧",
        })
    )
    .addSubcommand((sub) =>
      sub
        .setName("leave")
        .setDescription("Remove Artist from a server after a confirmation")
        .setDescriptionLocalizations({
          vi: "Rút Artist khỏi một server sau khi xác nhận",
          ja: "確認のあとサーバーから Artist を退出",
        })
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Server to leave; type to search by name")
            .setDescriptionLocalizations({
              vi: "Server cần rời; gõ để tìm theo tên",
              ja: "退出するサーバー。名前で検索できます",
            })
            .setRequired(true)
            .setAutocomplete(true)
        )
    );
}

module.exports = {
  createRaidChannelCommandDefinition,
  createRaidAutoManageCommandDefinition,
  createRaidAnnounceCommandDefinition,
  createRaidServerCommandDefinition,
};
