"use strict";

/**
 * handlers/meta/help.js
 * /raid-help, its menu, and the "see more" menu of the raid channel board.
 * The pages themselves are services/help/pages.js.
 */

const { MessageFlags } = require("discord.js");
const User = require("../../models/user");
const { buildHelpEmbed, buildHelpMenu } = require("../../services/help/pages");
const { getUserLanguage, resolveLocale } = require("../../services/i18n");
const { customIdPart } = require("../../utils/discord/custom-id");

const helpPayload = (pageKey, lang) => ({
  embeds: [buildHelpEmbed(pageKey, lang)],
  components: [buildHelpMenu(lang)],
});

/**
 * @param {object} [deps]
 * @param {(discordId: string) => Promise<string>} [deps.resolveStoredLanguage] the viewer's saved language
 */
function createRaidHelpCommand({
  resolveStoredLanguage = (discordId) => getUserLanguage(discordId, { UserModel: User }),
} = {}) {
  async function handleRaidHelpCommand(interaction) {
    const requested = interaction.options.getString("language");
    const lang = resolveLocale(requested || await resolveStoredLanguage(interaction.user.id));
    await interaction.reply({ ...helpPayload(undefined, lang), flags: MessageFlags.Ephemeral });
  }

  async function handleRaidHelpSelect(interaction) {
    const lang = resolveLocale(customIdPart(interaction.customId, 2));
    await interaction.update(helpPayload(interaction.values?.[0], lang));
  }

  /**
   * A page picked on the channel board: answered to the picker alone, in
   * their language. The board is sent again first, which clears its menu;
   * Discord sends nothing when the same entry is picked twice in a row.
   */
  async function handleRaidBoardSelect(interaction) {
    await interaction.update({ components: interaction.message.components });
    const lang = resolveLocale(await resolveStoredLanguage(interaction.user.id));
    await interaction.followUp({ ...helpPayload(interaction.values?.[0], lang), flags: MessageFlags.Ephemeral });
  }

  return { handleRaidHelpCommand, handleRaidHelpSelect, handleRaidBoardSelect };
}

module.exports = { createRaidHelpCommand };
