"use strict";

/**
 * Resolve the write target for one task command, denying view-only share
 * grants before any document is loaded.
 * @param {object} args
 * @param {string} args.executorId - Discord id running the command.
 * @param {string} args.rosterName - targeted roster name.
 * @param {string} args.commandName - command label used in share logs.
 * @param {Function} args.resolveTaskWriteTarget - shared-roster access resolver.
 * @param {Function} args.denyViewOnly - sends the first-resolve view-only reply
 *   for the denied write target.
 * @param {string} [args.logKind="share-write"] - log label for share writes.
 * @param {Function} [args.logger=console.log] - log sink.
 * @returns {Promise<{ok: boolean, writeTarget: object, discordId: string}>}
 *   `ok: false` means the denial reply was already sent; stop the command.
 */
async function resolveEditableTaskWriteAccess({
  executorId,
  rosterName,
  commandName,
  resolveTaskWriteTarget,
  denyViewOnly,
  onResolvedDoc = null,
  logKind = "share-write",
  logger = console.log,
}) {
  const writeTarget = typeof onResolvedDoc === "function"
    ? await resolveTaskWriteTarget(executorId, rosterName, { onResolvedDoc })
    : await resolveTaskWriteTarget(executorId, rosterName);
  if (writeTarget.viaShare && !writeTarget.canEdit) {
    if (typeof denyViewOnly === "function") await denyViewOnly(writeTarget);
    return { ok: false, writeTarget, discordId: writeTarget.discordId };
  }

  const discordId = writeTarget.discordId;
  if (writeTarget.viaShare) {
    logger(
      `[raid-task] ${logKind} executor=${executorId} owner=${discordId} cmd=${commandName} roster=${rosterName}`,
    );
  }
  return { ok: true, writeTarget, discordId };
}

/**
 * Recheck the original shared owner on every save attempt, without retargeting
 * a write.
 * @param {object} args
 * @param {{discordId: string, writeTarget?: object}} args.access - result of the
 *   first resolve; `writeTarget` is the shared target the write was granted on.
 * @param {string} args.executorId - Discord id running the command.
 * @param {string} args.rosterName - targeted roster name.
 * @param {Function} args.resolveTaskWriteTarget - shared-roster access resolver.
 * @param {Function} args.denyShareRefusal - sends the refusal reply for the
 *   original write target. The reply must tell a revoked share from a
 *   downgraded one; the resolver's fallback to the executor cannot.
 * @returns {Promise<boolean>} true while the original owner's edit grant stands;
 *   false means the refusal reply was already sent.
 */
async function revalidateTaskWriteAccess({
  access, executorId, rosterName, resolveTaskWriteTarget, canEditAccount = null, denyShareRefusal,
}) {
  if (access.discordId === executorId) return true;
  if (typeof canEditAccount === "function") {
    if (await canEditAccount(executorId, access.discordId)) return true;
    await denyShareRefusal(access.writeTarget);
    return false;
  }
  const current = await resolveTaskWriteTarget(executorId, rosterName);
  if (current.discordId === access.discordId && current.viaShare && current.canEdit) return true;
  // A removed grant falls back to the executor in the resolver. It must never
  // authorize the already-loaded owner's document or redirect this command.
  await denyShareRefusal(access.writeTarget);
  return false;
}

/**
 * Load the owner's document for one write attempt and recheck a shared grant
 * beside it, so the recheck adds no round trip. Owner writes skip the
 * recheck; a shared write uses canEditAccount when it is wired, otherwise
 * the full resolver.
 * @param {object} args
 * @param {Function} args.loadDoc - reads the owner's document for this attempt.
 * @param {object} args.access - write access from the first resolve.
 * @param {string} args.executorId - Discord id running the command.
 * @param {string} args.rosterName - targeted roster name.
 * @param {Function} args.resolveTaskWriteTarget - shared-roster access resolver.
 * @param {Function|null} [args.canEditAccount] - lightweight edit-grant check.
 * @param {Function} args.denyShareRefusal - sends the refusal reply.
 * @returns {Promise<{userDoc: object|null}|null>} the loaded document, or null
 *   when the grant is gone and the refusal reply was already sent.
 */
async function loadDocWithShareRecheck({
  loadDoc, access, executorId, rosterName, resolveTaskWriteTarget, canEditAccount = null, denyShareRefusal,
}) {
  const isShared = access.discordId !== executorId;
  const lightweight = isShared && typeof canEditAccount === "function";
  const recheck = isShared
    ? Promise.resolve().then(() => (
        lightweight
          ? canEditAccount(executorId, access.discordId)
          : resolveTaskWriteTarget(executorId, rosterName)
      ))
    : null;
  const [userDoc, current] = await Promise.all([loadDoc(), recheck]);
  const allowed = await revalidateTaskWriteAccess({
    access,
    executorId,
    rosterName,
    canEditAccount: lightweight ? () => current : null,
    resolveTaskWriteTarget: !lightweight && recheck ? () => current : resolveTaskWriteTarget,
    denyShareRefusal,
  });
  return allowed ? { userDoc } : null;
}

module.exports = { resolveEditableTaskWriteAccess, revalidateTaskWriteAccess, loadDocWithShareRecheck };
