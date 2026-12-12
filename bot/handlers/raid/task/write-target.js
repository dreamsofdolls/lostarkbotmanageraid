"use strict";

const {
  findAccountInUser,
  resolveTaskWriteTargetFromAccessible,
} = require("../../../utils/raid/tasks/side-tasks");

function createRaidTaskWriteTargetResolver({
  loadUserForAutocomplete,
  getAccessibleAccounts,
  logger = console,
}) {
  return async function resolveTaskWriteTarget(executorId, rosterName, options = null) {
    if (!rosterName) {
      return { discordId: executorId, viaShare: false };
    }
    const onResolvedDoc = typeof options?.onResolvedDoc === "function"
      ? options.onResolvedDoc
      : null;

    try {
      const ownDoc = await loadUserForAutocomplete(executorId);
      if (findAccountInUser(ownDoc, rosterName)) {
        if (onResolvedDoc) onResolvedDoc(ownDoc);
        return { discordId: executorId, viaShare: false };
      }
    } catch (err) {
      logger.warn?.("[raid-task] own roster lookup failed:", err?.message || err);
    }

    let accessible;
    try {
      accessible = await getAccessibleAccounts(executorId, { includeOwn: false });
    } catch (err) {
      logger.warn?.("[raid-task] getAccessibleAccounts failed:", err?.message || err);
      return { discordId: executorId, viaShare: false };
    }

    const target = resolveTaskWriteTargetFromAccessible(executorId, rosterName, accessible);
    if (onResolvedDoc && target?.viaShare && Array.isArray(accessible)) {
      const matched = accessible.find(
        (entry) => entry?.ownerDiscordId === target.discordId && entry?.ownerDoc
      );
      if (matched?.ownerDoc) onResolvedDoc(matched.ownerDoc);
    }
    return target;
  };
}

module.exports = {
  createRaidTaskWriteTargetResolver,
};
