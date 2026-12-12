"use strict";

const { tPick: t, getUserLanguage } = require("../../../services/i18n");
const { resolveEditableTaskWriteAccess, revalidateTaskWriteAccess } = require("./write-access");
const { NoticeKind } = require("../../../utils/raid/common/shared");

/**
 * Notice for a /raid-task write whose save failed. The card names the action
 * in plain words; the error itself goes only to the log.
 * @param {string} descriptionKey - the action's failure sentence
 * @param {string} lang
 * @returns {{kind: string, title: string, description: string, tip: string}}
 */
function buildSaveFailedNotice(descriptionKey, lang) {
  return {
    kind: NoticeKind.FAILURE,
    title: t("raid-task.save.addFailedTitle", lang),
    description: t(descriptionKey, lang),
    tip: t("raid-task.save.failedTip", lang),
  };
}

/**
 * Shared access, retry and reply lifecycle for task additions and removals.
 * @param {object} deps - shared services for every task command.
 * @param {object} deps.User - User mongoose model.
 * @param {Function} deps.saveWithRetry - runs each write attempt with retry.
 * @param {Function} deps.dailyResetStartMs - daily reset boundary helper.
 * @param {Function} deps.weekResetStartMs - weekly reset boundary helper.
 * @param {Function} deps.resolveTaskWriteTarget - shared-roster access resolver.
 * @param {Function} deps.replyTaskNotice - sends the command's notice reply.
 * @param {Function} deps.replyViewOnlyShareNotice - sends the view-only notice
 *   when the first resolve denies a share.
 * @param {Function} deps.replyShareRefusalNotice - sends the share denial when a
 *   save attempt loses the grant: the view-only notice for a downgraded share,
 *   the removed notice for a revoked one.
 * @param {object} spec - per-command behavior.
 * @param {string} spec.commandName - command label for share and save-failure logs.
 * @param {Function} spec.readRequest - extracts the request (rosterName, ...)
 *   from the interaction and the executor's language.
 * @param {Function} [spec.buildValidationNotice] - early reply that skips the
 *   write path when the request is invalid.
 * @param {Function} spec.createResult - fresh per-attempt result object.
 * @param {Function} spec.applyToUserDoc - mutates the user doc; return true
 *   only when a save is needed.
 * @param {Function} spec.buildNotice - final reply from the attempt result.
 * @param {string} spec.saveFailedDescriptionKey - i18n key for save failures.
 * @returns {Function} async interaction handler.
 */
function createTaskMutationHandler({
  User, saveWithRetry, dailyResetStartMs, weekResetStartMs,
  resolveTaskWriteTarget, replyTaskNotice, replyViewOnlyShareNotice, replyShareRefusalNotice,
}, {
  commandName, readRequest, buildValidationNotice = () => null, createResult,
  applyToUserDoc, buildNotice, saveFailedDescriptionKey,
}) {
  return async function handleTaskMutation(interaction) {
    const executorId = interaction.user.id;
    const lang = await getUserLanguage(executorId, { UserModel: User });
    const request = readRequest(interaction, lang);
    const validationNotice = buildValidationNotice(request, lang);
    if (validationNotice) {
      await replyTaskNotice(interaction, validationNotice);
      return;
    }

    // Only shared-add exposes all_rosters, and it always targets the executor's
    // own accounts. A share grant must never expand into access to other rosters.
    let discordId = executorId;
    let access = { discordId: executorId };
    if (!request.applyAllRosters) {
      access = await resolveEditableTaskWriteAccess({
        executorId, rosterName: request.rosterName, commandName, resolveTaskWriteTarget,
        denyViewOnly: (target) => replyViewOnlyShareNotice(interaction, target, lang),
      });
      if (!access.ok) return;
      discordId = access.discordId;
    }

    const now = Date.now();
    let result;
    try {
      result = await saveWithRetry(async () => {
        // Both the document and reply data belong to this attempt. A failed save
        // must not inflate counts or trigger a redundant save on the next one.
        const attemptResult = createResult(request.rosterName);
        const recheckPromise = access.discordId !== executorId
          ? Promise.resolve().then(() => resolveTaskWriteTarget(executorId, request.rosterName))
          : null;
        const [userDoc, currentTarget] = await Promise.all([
          User.findOne({ discordId }),
          recheckPromise,
        ]);
        if (!await revalidateTaskWriteAccess({
          access,
          executorId,
          rosterName: request.rosterName,
          resolveTaskWriteTarget: recheckPromise ? () => currentTarget : resolveTaskWriteTarget,
          denyShareRefusal: (target) => replyShareRefusalNotice(interaction, target, lang),
        })) return null;
        if (applyToUserDoc(userDoc, request, attemptResult, { dailyResetStartMs, weekResetStartMs }, now)) {
          await userDoc.save();
        }
        return attemptResult;
      });
    } catch (error) {
      const logLabel = commandName === "add-single" ? "add" : commandName;
      console.error(`[raid-task ${logLabel}] save failed:`, error?.message || error);
      await replyTaskNotice(interaction, buildSaveFailedNotice(saveFailedDescriptionKey, lang));
      return;
    }
    if (result) await replyTaskNotice(interaction, buildNotice(result, request, lang));
  };
}

module.exports = { buildSaveFailedNotice, createTaskMutationHandler };
