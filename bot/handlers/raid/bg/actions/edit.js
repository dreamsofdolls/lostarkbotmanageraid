"use strict";

const { t } = require("../../../../services/i18n");
const UserBackground = require("../../../../models/userBackground");
const { clearBackgroundCache } = require("../../../../services/raid/bg-loader");
const {
  NoticeKind,
  buildNoticeEmbed,
  deferEphemeralReply,
  editEmbed,
  editNotice,
} = require("../../../../utils/raid/common/shared");
const {
  RaidBgError,
  processBgAttachment,
} = require("../image-pipeline");
const {
  RAID_BG_ASSIGNMENT_MODES,
  normalizeStoredImage,
  getStoredImages,
  compactAssignmentsAfterRemove,
} = require("../library");
const {
  buildNoLibraryNotice,
  buildSaveFailedNotice,
  buildUploadErrorNotice,
} = require("../notices");
const {
  RAID_BG_BROWSER_MS,
  buildSceneBrowserPayload,
  sceneBrowserUpdatePayload,
} = require("../scene-browser");
const { saveLibrary } = require("../persistence");

async function resolveReplacement({ interaction, EmbedBuilder, replaceAttachment, lang }) {
  if (!replaceAttachment) return null;
  try {
    return await processBgAttachment(replaceAttachment);
  } catch (err) {
    if (!(err instanceof RaidBgError)) throw err;
    await editNotice(interaction, EmbedBuilder, buildUploadErrorNotice(err, lang));
    return undefined;
  }
}

function createEditBrowserRenderer({
  AttachmentBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  lang,
  getState,
}) {
  return () => {
    const { images, assignments, mode, index, variant } = getState();
    return buildSceneBrowserPayload({
      images,
      assignments,
      mode,
      index,
      variant,
      lang,
      AttachmentBuilder,
      EmbedBuilder,
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
      StringSelectMenuBuilder,
    });
  };
}

const WRITE_ACTIONS = new Set([
  "raidbg:doreplace",
  "raidbg:deleteall",
  "raidbg:dodelete",
]);

async function deferComponentIfSupported(component) {
  if (typeof component.deferUpdate !== "function" || typeof component.editReply !== "function") {
    return false;
  }
  await component.deferUpdate();
  return true;
}

function sendComponentPayload(component, payload, deferred) {
  return deferred ? component.editReply(payload) : component.update(payload);
}

function createFinalNotice({ EmbedBuilder }) {
  return (component, notice, deferred = false) => sendComponentPayload(component, {
    embeds: [buildNoticeEmbed(EmbedBuilder, notice)],
    files: [],
    attachments: [],
    components: [],
  }, deferred);
}

function createEditActionHandlers({
  interaction,
  lang,
  render,
  finalNotice,
  collector,
  getState,
  setState,
  replacement,
}) {
  const persist = async ({ images, assignments, mode }) => {
    await saveLibrary(interaction.user.id, images, assignments, mode);
    clearBackgroundCache(interaction.user.id);
  };

  const clearLibrary = async (component, deferred = false) => {
    await UserBackground.deleteOne({ discordId: interaction.user.id });
    clearBackgroundCache(interaction.user.id);
    collector.stop("done");
    await finalNotice(component, {
      kind: NoticeKind.DONE,
      title: t("raidBg.edit.clearedTitle", lang),
      description: t("raidBg.edit.clearedDescription", lang),
      tip: t("raidBg.edit.clearedTip", lang),
    }, deferred);
  };

  return {
    "raidbg:scene": async (component) => {
      setState({ index: Number(component.values?.[0]) || 0 });
      const next = render();
      await component.update(sceneBrowserUpdatePayload(next));
    },
    "raidbg:doreplace": async (component, deferred = false) => {
      const { images, assignments, mode, index } = getState();
      const nextImages = images.slice();
      nextImages[index] = replacement;
      await persist({ images: nextImages, assignments, mode });
      collector.stop("done");
      await finalNotice(component, {
        kind: NoticeKind.DONE,
        title: t("raidBg.edit.replacedTitle", lang),
        description: t("raidBg.edit.replacedDescription", lang, { index: index + 1 }),
        tip: t("raidBg.edit.replacedTip", lang),
      }, deferred);
    },
    "raidbg:deleteall": clearLibrary,
    "raidbg:dodelete": async (component, deferred = false) => {
      const { images, assignments, mode, index } = getState();
      if (images.length <= 1) {
        return clearLibrary(component, deferred);
      }

      const nextImages = images.filter((_image, idx) => idx !== index);
      const nextAssignments = compactAssignmentsAfterRemove(assignments, index, nextImages.length);
      const nextIndex = index >= nextImages.length ? nextImages.length - 1 : index;
      await persist({ images: nextImages, assignments: nextAssignments, mode });
      setState({ images: nextImages, assignments: nextAssignments, index: nextIndex });
      const next = render();
      await sendComponentPayload(component, sceneBrowserUpdatePayload(next), deferred);
    },
  };
}

async function handleEdit({ interaction, deps, lang }) {
  const {
    AttachmentBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
  } = deps;
  const replaceAttachment = interaction.options.getAttachment("image", false);
  await deferEphemeralReply(interaction);

  const bg = await UserBackground.findOne({ discordId: interaction.user.id }).lean();
  const baseImages = getStoredImages(bg);
  if (baseImages.length === 0) {
    await editNotice(interaction, EmbedBuilder, buildNoLibraryNotice(lang));
    return;
  }

  const variant = replaceAttachment ? "replace" : "delete";
  const replacement = await resolveReplacement({
    interaction,
    EmbedBuilder,
    replaceAttachment,
    lang,
  });
  if (replacement === undefined) return;

  const state = {
    images: baseImages.map(normalizeStoredImage),
    assignments: (bg.assignments || []).map((entry) => ({ ...entry })),
    mode: RAID_BG_ASSIGNMENT_MODES.has(bg?.mode) ? bg.mode : "even",
    index: 0,
    variant,
  };
  const getState = () => state;
  const setState = (patch) => Object.assign(state, patch);
  const render = createEditBrowserRenderer({
    AttachmentBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    lang,
    getState,
  });
  const payload = render();
  const message = await editEmbed(interaction, payload.embeds, sceneBrowserUpdatePayload(payload));
  if (!message?.createMessageComponentCollector) return;

  const finalNotice = createFinalNotice({ EmbedBuilder });
  const collector = message.createMessageComponentCollector({ time: RAID_BG_BROWSER_MS });
  const actionHandlers = createEditActionHandlers({
    interaction,
    lang,
    render,
    finalNotice,
    collector,
    getState,
    setState,
    replacement,
  });

  let busy = false;
  collector.on("collect", async (component) => {
    const handler = actionHandlers[component.customId];
    if (!handler) return;
    if (busy) {
      try { await component.deferUpdate?.(); } catch { /* ignore */ }
      return;
    }
    busy = true;
    let deferred = false;
    try {
      if (WRITE_ACTIONS.has(component.customId)) {
        deferred = await deferComponentIfSupported(component);
      }
      await handler(component, deferred);
    } catch (err) {
      console.error("[raid-bg] edit action failed:", err?.message || err);
      try {
        await finalNotice(component, buildSaveFailedNotice(err, lang), deferred);
      } catch { /* ignore */ }
    } finally {
      busy = false;
    }
  });
  collector.on("end", async (_collected, reason) => {
    if (reason === "done") return;
    try { await interaction.editReply({ components: [] }); } catch { /* message gone */ }
  });
}

module.exports = {
  handleEdit,
};
