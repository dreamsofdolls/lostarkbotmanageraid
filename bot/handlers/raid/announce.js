/**
 * handlers/raid/announce.js
 * /raid-announce: per-guild config for announcement types. Admin-only:
 * show / on / off / set-channel / clear-channel.
 */

"use strict";

const { NoticeKind, replyEmbed, replyNotice } = require("../../utils/raid/common/shared");
const { t, getUserLanguage } = require("../../services/i18n");
const {
  getRaidAnnounceActionHandler,
  isValidRaidAnnounceAction,
} = require("./announce/actions");

function hasManageGuild(interaction, PermissionFlagsBits) {
  return !!(
    interaction.memberPermissions &&
    interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)
  );
}

function buildCurrentEntry({ type, entry }) {
  return {
    entry,
    type,
    subdocKey: entry.subdocKey,
    typeLabel: entry.label,
    overridable: entry.channelOverridable,
  };
}

/**
 * Build the /raid-announce command handler.
 * @param {object} deps - injected dependencies; every key is also forwarded
 *   to the show, toggle and channel action handlers
 * @param {Function} deps.EmbedBuilder - discord.js EmbedBuilder
 * @param {object} deps.PermissionFlagsBits - discord.js permission flags (ManageGuild gates the command)
 * @param {object} deps.User - Mongoose User model, read for the caller's language
 * @param {object} deps.GuildConfig - Mongoose GuildConfig model
 * @param {Function} deps.announcementTypeEntry - resolves an announcement type key to its catalog entry
 * @param {Function} deps.getAnnouncementsConfig - reads the per-type announcement config from a guild document
 * @returns {{handleRaidAnnounceCommand: Function}} handler wired into
 *   commands.js dispatch
 */
function createRaidAnnounceCommand(deps) {
  const {
    EmbedBuilder,
    PermissionFlagsBits,
    User,
    GuildConfig,
    announcementTypeEntry,
    getAnnouncementsConfig,
  } = deps;

  async function handleRaidAnnounceCommand(interaction) {
    const guildId = interaction.guildId;
    const lang = await getUserLanguage(interaction.user.id, { UserModel: User });
    const replyAnnounceNotice = (options) =>
      replyNotice(interaction, EmbedBuilder, options);
    const replyAnnounceEmbed = (embed) => replyEmbed(interaction, embed);

    if (!guildId) {
      await replyAnnounceNotice({
        kind: NoticeKind.GUARD,
        title: t("raid-announce.auth.serverOnlyTitle", lang),
        description: t("raid-announce.auth.serverOnlyDescription", lang),
        tip: t("raid-announce.auth.serverOnlyTip", lang),
      });
      return;
    }
    if (!hasManageGuild(interaction, PermissionFlagsBits)) {
      await replyAnnounceNotice({
        kind: NoticeKind.GUARD,
        title: t("raid-announce.auth.manageGuildTitle", lang),
        description: t("raid-announce.auth.manageGuildDescription", lang),
        tip: t("raid-announce.auth.manageGuildTip", lang),
      });
      return;
    }

    const type = interaction.options.getString("type", true);
    const action = interaction.options.getString("action", true);
    if (!isValidRaidAnnounceAction(action)) {
      await replyAnnounceNotice({
        kind: NoticeKind.INPUT,
        title: t("raid-announce.invalid.actionTitle", lang),
        description: t("raid-announce.invalid.actionDescription", lang, { action }),
        tip: t("raid-announce.invalid.actionTip", lang),
      });
      return;
    }

    const entry = announcementTypeEntry(type, lang);
    if (!entry) {
      await replyAnnounceNotice({
        kind: NoticeKind.INPUT,
        title: t("raid-announce.invalid.typeTitle", lang),
        description: t("raid-announce.invalid.typeDescription", lang, { type }),
        tip: t("raid-announce.invalid.typeTip", lang),
      });
      return;
    }

    const existing = await GuildConfig.findOne({ guildId }).lean();
    const currentEntry = buildCurrentEntry({ type, entry });
    const current = getAnnouncementsConfig(existing)[entry.subdocKey];
    const actionHandler = getRaidAnnounceActionHandler(action);
    await actionHandler({
      ...deps,
      action,
      channel: interaction.options.getChannel("channel", false),
      current,
      currentEntry,
      existing,
      guildId,
      interaction,
      lang,
      replyAnnounceEmbed,
      replyAnnounceNotice,
      type,
    });
  }

  return {
    handleRaidAnnounceCommand,
  };
}

module.exports = {
  createRaidAnnounceCommand,
};
