/**
 * handlers/raid-status/sync/local-sync-view.js
 * Local Sync as a first-class /raid-status view
 * message. Two invariants shape this file:
 *   1. The snapshot is loaded asynchronously up front (see
 *      loadLocalSyncSnapshot) because both raid-status render paths -
 *      buildCurrentEmbeds and buildComponents - are synchronous.
 *   2. Buttons carry the STATUS_BUTTON_PREFIX namespace so the global
 *      interaction router never claims them; the raid-status collector
 *      owns every click inside its own message.
 * The DM preview surface keeps using local-sync/discord-console.js.
 */

"use strict";

const {
  applyPreviewJob,
  cancelPreviewJob,
  getLatestPreviewJob,
  getOrMintLocalSyncToken,
  getPreviewJob,
  getPreviewJobForUser,
  issueLocalSyncAccessUrl,
} = require("../../../services/local-sync");
const {
  activeScopeForUser,
  preferLatestActionableJob,
  previewSummaryForJob,
} = require("../../local-sync/discord-console");
const {
  STATUS_BUTTON_PREFIX,
  buildLocalSyncConsolePayload,
} = require("../../local-sync/discord-console-ui");
const LOCAL_SYNC_ACTIONS = Object.freeze(["apply", "cancel", "refresh", "roster"]);

/**
 * Split a `status-local:<action>:<jobId>` customId.
 * @param {string} customId
 * @returns {{action: string, jobId: string}|null} null when the id is not a local-sync action
 */
function parseLocalSyncViewCustomId(customId) {
  const id = String(customId || "");
  if (!id.startsWith(STATUS_BUTTON_PREFIX)) return null;
  const [action, jobId] = id.slice(STATUS_BUTTON_PREFIX.length).split(":");
  if (!LOCAL_SYNC_ACTIONS.includes(action) || !jobId) return null;
  return { action, jobId };
}

/**
 * Read the viewer's newest preview job plus a fresh reader URL.
 * Called from async component handlers; the result is stashed on
 * session state for the synchronous builders to read.
 * @param {object} options
 * @param {object} options.discordUser - discord.js User (id + username for token identity)
 * @param {object|null} options.userDoc - lean User document already loaded by the session
 * @param {object} options.User - Mongoose User model
 * @param {object|null} [options.PreviewModel] - injected preview model for tests
 * @param {string} options.lang
 * @param {string} [options.jobId] - load this job instead of the latest one
 * @param {boolean} [options.includeReaderUrl=false] - issue the signed reader
 *   link; pass true only when the message is visible to the viewer alone
 * @returns {Promise<{job: object|null, summary: object|null, readerUrl: string|null, activeScope: string|null}>}
 */
async function loadLocalSyncSnapshot({
  discordUser,
  userDoc,
  User,
  PreviewModel = null,
  lang,
  jobId = "",
  includeReaderUrl = false,
}) {
  const jobDeps = PreviewModel ? { PreviewModel } : {};
  const activeScope = activeScopeForUser(userDoc);
  if (!activeScope) {
    return { job: null, summary: null, readerUrl: null, activeScope: null };
  }

  const job = jobId
    ? await getPreviewJobForUser(jobId, discordUser.id, jobDeps).catch((err) => {
        console.warn("[raid-status local-sync] job lookup failed:", err?.message || err);
        return null;
      })
    : await getLatestPreviewJob(discordUser.id, jobDeps).catch((err) => {
        console.warn("[raid-status local-sync] latest job lookup failed:", err?.message || err);
        return null;
      });

  let summary = job?.projection || null;
  try {
    // Re-project against the session's User snapshot · the stored
    // projection goes stale as soon as progress moves elsewhere.
    summary = previewSummaryForJob(userDoc, job) || summary;
  } catch (err) {
    console.warn("[raid-status local-sync] re-projection failed:", err?.message || err);
  }

  // The link carries the viewer's token and Discord link buttons do not check
  // who clicks them.
  if (!includeReaderUrl) return { job, summary, readerUrl: null, activeScope };

  let readerUrl = null;
  try {
    readerUrl = await issueLocalSyncAccessUrl({
      discordId: discordUser.id,
      lang,
      UserModel: User,
      discordUser,
      userDoc,
      scope: activeScope,
      tokenProvider: getOrMintLocalSyncToken,
    });
  } catch (err) {
    console.warn("[raid-status local-sync] reader URL failed:", err?.message || err);
  }

  return { job, summary, readerUrl, activeScope };
}

function buildLocalSyncViewPayload({
  snapshot,
  lang,
  rosterFilter = null,
  StringSelectMenuBuilder = null,
  truncateText,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  UI,
  formatGold,
}) {
  return buildLocalSyncConsolePayload({
    ...snapshot,
    lang,
    buttonPrefix: STATUS_BUTTON_PREFIX,
    rosterFilter,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    truncateText,
    UI,
    formatGold,
  });
}

/**
 * Build the sync view embeds from a snapshot: the card, then the party
 * embed when an applied card reached party members.
 * @param {object} options
 * @param {object|null} options.snapshot - result of loadLocalSyncSnapshot
 * @returns {object[]} EmbedBuilder instances, empty when there is no snapshot yet
 */
function buildLocalSyncViewEmbeds(options) {
  if (!options?.snapshot) return [];
  return buildLocalSyncViewPayload(options).embeds;
}

/**
 * Build the sync view action rows from a snapshot.
 * @param {object} options
 * @param {object|null} options.snapshot - result of loadLocalSyncSnapshot
 * @param {boolean} [options.disabled] - grey out every non-link button (expired session)
 * @returns {object[]} ActionRowBuilder rows, empty when there is no snapshot
 */
function buildLocalSyncViewRows(options) {
  if (!options?.snapshot) return [];
  const { components } = buildLocalSyncViewPayload(options);
  if (!options.disabled) return components;
  // Link buttons cannot be disabled without dropping the URL, and a dead
  // session still lets the reader page open, so only customId buttons flip.
  for (const row of components) {
    for (const component of row.components || []) {
      if (component?.data?.custom_id) component.setDisabled(true);
    }
  }
  return components;
}

/**
 * Run one apply/cancel/refresh action against a preview job.
 * Ownership is enforced here because the collector only proves the
 * clicker owns the /raid-status session, not the job. Database errors
 * reject; the collector turns them into a notice for the clicker.
 * @param {object} options
 * @param {string} options.action - "apply" | "cancel" | "refresh"
 * @param {string} options.jobId
 * @param {string} options.discordId - clicker
 * @returns {Promise<{ok: boolean, reason?: string, job: object|null, applied: boolean}>}
 *   job is the owner's newer pending job when the acted-on one was superseded
 *   or expired; applied is true when the apply returned ok or left written
 *   gates in the roster, and false when nothing was persisted
 */
async function runLocalSyncViewAction({
  action,
  jobId,
  discordId,
  User,
  PreviewModel = null,
  applyRaidSetForDiscordId,
  applyRaidSetBatchForDiscordId = null,
  acquireAutoManageSyncSlot = null,
}) {
  const jobDeps = PreviewModel ? { PreviewModel } : {};
  const existing = await getPreviewJob(jobId, jobDeps);
  if (!existing) return { ok: false, reason: "missing", job: null, applied: false };
  if (existing.discordId !== discordId) {
    return { ok: false, reason: "notOwner", job: null, applied: false };
  }
  const settle = async (job, applied) => ({
    ok: true,
    job: await preferLatestActionableJob(job, discordId, jobDeps),
    applied,
  });

  if (action === "apply") {
    const outcome = await applyPreviewJob(jobId, discordId, {
      UserModel: User,
      PreviewModel,
      applyRaidSetForDiscordId,
      applyRaidSetBatchForDiscordId,
      acquireAutoManageSyncSlot,
    });
    const job = outcome?.job
      || await getPreviewJob(jobId, jobDeps).catch((err) => {
        console.warn("[raid-status local-sync] post-apply job reload failed:", err?.message || err);
        return null;
      })
      || existing;
    // A write error, a write refused for a disabled scope, and a throw after the
    // deltas were applied list the gates written in their result, those an
    // earlier attempt stored included. A throw before that has no result, so the
    // stored result of its retryable job is read, which may also come from an
    // earlier attempt.
    // `applied` can therefore be true when this click wrote nothing; the cost is
    // one reload of unchanged rosters. A busy or claim-lost outcome, or a scope
    // found disabled before any write, has no result and is not retryable: it
    // wrote nothing, whatever an earlier attempt stored.
    const written = outcome?.result || (outcome?.retryable ? job.result : null);
    return settle(job, outcome?.ok === true || written?.applied?.length > 0);
  }

  if (action === "cancel") {
    const job = await cancelPreviewJob(jobId, discordId, jobDeps)
      || await getPreviewJob(jobId, jobDeps)
      || existing;
    return settle(job, false);
  }

  const job = await getLatestPreviewJob(discordId, jobDeps) || existing;
  return settle(job, false);
}

module.exports = {
  buildLocalSyncViewEmbeds,
  buildLocalSyncViewRows,
  loadLocalSyncSnapshot,
  parseLocalSyncViewCustomId,
  runLocalSyncViewAction,
};
