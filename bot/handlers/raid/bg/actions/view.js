"use strict";

const UserBackground = require("../../../../models/userBackground");
const {
  deferEphemeralReply,
  editEmbed,
  editNotice,
} = require("../../../../utils/raid/common/shared");
const { getStoredImages } = require("../library");
const { buildNoLibraryNotice } = require("../notices");
const {
  RAID_BG_BROWSER_MS,
  buildSceneBrowserPayload,
  sceneBrowserUpdatePayload,
} = require("../scene-browser");
const {
  guardCollectorListener,
} = require("../../../../utils/discord/collector-listener");

const VIEW_BROWSER_ACTION_INDEX = Object.freeze({
  "raidbg:scene": ({ values }) => Number(values?.[0]) || 0,
  "raidbg:prev": ({ index }) => Math.max(0, index - 1),
  "raidbg:next": ({ index, imageCount }) => Math.min(imageCount - 1, index + 1),
});

function applyViewBrowserAction({ id, values, index, imageCount }) {
  if (!Object.hasOwn(VIEW_BROWSER_ACTION_INDEX, id)) return { handled: false, index };
  return {
    handled: true,
    index: VIEW_BROWSER_ACTION_INDEX[id]({ values, index, imageCount }),
  };
}

async function handleView({ interaction, deps, lang }) {
  const {
    AttachmentBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
  } = deps;
  await deferEphemeralReply(interaction);

  const bg = await UserBackground.findOne({ discordId: interaction.user.id }).lean();
  const images = getStoredImages(bg);
  if (images.length === 0) {
    await editNotice(interaction, EmbedBuilder, buildNoLibraryNotice(lang));
    return;
  }

  let index = 0;
  const render = () => buildSceneBrowserPayload({
    images,
    assignments: bg.assignments,
    mode: bg.mode,
    index,
    variant: "view",
    lang,
    AttachmentBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
  });
  const payload = render();
  const message = await editEmbed(interaction, payload.embeds, sceneBrowserUpdatePayload(payload));

  if (images.length < 2 || !message?.createMessageComponentCollector) return;

  const collector = message.createMessageComponentCollector({ time: RAID_BG_BROWSER_MS });
  collector.on("collect", guardCollectorListener("[raid-bg] view", async (component) => {
    const action = applyViewBrowserAction({
      id: component.customId,
      values: component.values,
      index,
      imageCount: images.length,
    });
    if (!action.handled) return;
    index = action.index;
    const next = render();
    await component.update(sceneBrowserUpdatePayload(next));
  }));
  collector.on("end", async () => {
    try { await interaction.editReply({ components: [] }); } catch { /* message gone */ }
  });
}

module.exports = {
  handleView,
};
