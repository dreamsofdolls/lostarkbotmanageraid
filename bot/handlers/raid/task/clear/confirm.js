"use strict";

const { t, getUserLanguage } = require("../../../../services/i18n");
const { resolveEditableTaskWriteAccess, revalidateTaskWriteAccess } = require("../write-access");
const { buildSaveFailedNotice } = require("../write-handler");
const {
  NoticeKind,
  formatCharacterLabel,
  getCharacterClass,
  getCharacterName,
} = require("../../../../utils/raid/common/shared");
const {
  findCharacterInUser,
  ensureSideTasks,
  countByReset,
} = require("../../../../utils/raid/tasks/side-tasks");

function createClearResult(characterName) {
  return {
    outcome: "cleared",
    resolvedCharName: characterName,
    resolvedCharClass: "",
    removedCount: 0,
    removedDailyCount: 0,
    removedWeeklyCount: 0,
  };
}

function applyClearConfirmed(userDoc, route, result) {
  if (!userDoc) {
    result.outcome = "no-roster";
    return false;
  }

  const found = findCharacterInUser(
    userDoc,
    route.characterName,
    route.hasRoster ? route.rosterName : null
  );
  if (!found) {
    result.outcome = "no-character";
    return false;
  }

  result.resolvedCharName = getCharacterName(found.character);
  result.resolvedCharClass = getCharacterClass(found.character);
  const sideTasks = ensureSideTasks(found.character);
  result.removedCount = sideTasks.length;
  result.removedDailyCount = countByReset(sideTasks, "daily");
  result.removedWeeklyCount = countByReset(sideTasks, "weekly");
  if (sideTasks.length === 0) return false;
  found.character.sideTasks = [];
  return true;
}

function buildClearConfirmNotice(result, lang) {
  // The character was there when the prompt was built, so a miss now means
  // the prompt went stale.
  if (result.outcome === "no-roster" || result.outcome === "no-character") {
    return {
      kind: NoticeKind.EXPIRED,
      title: t("raid-task.clear.confirmFailedCharacterTitle", lang),
      description: t("raid-task.clear.confirmFailedCharacterDescription", lang),
      tip: t("raid-task.clear.confirmFailedCharacterTip", lang),
    };
  }

  return {
    kind: NoticeKind.DONE,
    title: t("raid-task.clear.successTitle", lang),
    description: t("raid-task.clear.successDescription", lang, {
      taskCount: result.removedCount,
      characterName: formatCharacterLabel(result.resolvedCharName, result.resolvedCharClass),
      dailyCount: result.removedDailyCount,
      weeklyCount: result.removedWeeklyCount,
    }),
    tip: t("raid-task.clear.successTip", lang),
  };
}

function buildClearSaveFailedNotice(lang) {
  return buildSaveFailedNotice("raid-task.save.clearFailedDescription", lang);
}

async function resolveClearConfirmAccess({
  interaction,
  route,
  executorId,
  lang,
  resolveTaskWriteTarget,
  editViewOnlyShareNotice,
}) {
  if (!route.hasRoster) return { ok: true, discordId: executorId };
  return resolveEditableTaskWriteAccess({
    executorId,
    rosterName: route.rosterName,
    commandName: "clear-confirm",
    resolveTaskWriteTarget,
    denyViewOnly: (writeTarget) => editViewOnlyShareNotice(interaction, writeTarget, lang),
  });
}

function createClearConfirmHandler({
  User,
  saveWithRetry,
  resolveTaskWriteTarget,
  canEditAccount = null,
  editTaskNotice,
  editViewOnlyShareNotice,
  editShareRefusalNotice,
}) {
  return async function handleClearConfirmButton(interaction, route) {
    const executorId = interaction.user.id;
    await interaction.deferUpdate();
    const lang = await getUserLanguage(executorId, { UserModel: User });
    const access = await resolveClearConfirmAccess({
      interaction,
      route,
      executorId,
      lang,
      resolveTaskWriteTarget,
      editViewOnlyShareNotice,
    });
    if (!access.ok) return;

    const result = createClearResult(route.characterName);
    try {
      await saveWithRetry(async () => {
        const isShared = access.discordId !== executorId;
        const useLightweightCheck = isShared && typeof canEditAccount === "function";
        const recheckPromise = isShared
          ? Promise.resolve().then(() => (
              useLightweightCheck
                ? canEditAccount(executorId, access.discordId)
                : resolveTaskWriteTarget(executorId, route.rosterName)
            ))
          : null;
        const [userDoc, currentCheck] = await Promise.all([
          User.findOne({ discordId: access.discordId }),
          recheckPromise,
        ]);
        if (!await revalidateTaskWriteAccess({
          access,
          executorId,
          rosterName: route.rosterName,
          canEditAccount: useLightweightCheck ? () => currentCheck : null,
          resolveTaskWriteTarget: !useLightweightCheck && recheckPromise ? () => currentCheck : resolveTaskWriteTarget,
          denyShareRefusal: (target) => editShareRefusalNotice(interaction, target, lang),
        })) {
          result.outcome = "auth-lost";
          return;
        }
        if (applyClearConfirmed(userDoc, route, result)) {
          await userDoc.save();
        }
      });
    } catch (error) {
      console.error("[raid-task clear] save failed:", error?.message || error);
      await editTaskNotice(interaction, buildClearSaveFailedNotice(lang)).catch(() => {});
      return;
    }

    if (result.outcome !== "auth-lost") {
      await editTaskNotice(interaction, buildClearConfirmNotice(result, lang)).catch(() => {});
    }
  };
}

function createClearCancelHandler({
  User,
  editTaskNotice,
}) {
  return async function handleClearCancelButton(interaction) {
    await interaction.deferUpdate();
    const lang = await getUserLanguage(interaction.user.id, { UserModel: User });
    await editTaskNotice(interaction, {
      kind: NoticeKind.DONE,
      title: t("raid-task.clear.cancelledTitle", lang),
      description: t("raid-task.clear.cancelledDescription", lang),
    }).catch(() => {});
  };
}

module.exports = {
  createClearCancelHandler,
  createClearConfirmHandler,
};
