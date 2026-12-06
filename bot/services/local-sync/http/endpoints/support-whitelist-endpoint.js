/**
 * POST /api/local-sync/support-whitelist
 *
 * Receives extracted Hard/Nightmare support candidates from the Local Reader
 * right after a full sync succeeds, strips registered guild roster characters,
 * and forwards the remaining candidates server-to-server to LoaLogs.
 *
 * Security boundary: reportedByDiscordId is ALWAYS derived from the verified
 * Local Sync HMAC token (discordId), never trusted from the browser JSON body.
 */

"use strict";

const { createJsonSender } = require("../json");
const {
  readAuthenticatedJsonRequest,
  requireCurrentLocalSyncUser,
} = require("../request-gates");

const MAX_BODY_BYTES = 64 * 1024;
const MAX_CANDIDATES = 64;

/**
 * Build the `POST /api/local-sync/support-whitelist` handler.
 * @param {object} deps
 * @param {object} deps.User - User model
 * @param {{ isConfigured: () => boolean, forwardCandidates: Function }} deps.forwarder
 * @param {Console} [deps.log]
 * @returns {(req: object, res: object) => Promise<void>}
 */
function createSupportWhitelistEndpoint({
  User,
  forwarder,
  log = console,
}) {
  if (!User) throw new Error("[support-whitelist-endpoint] User model required");
  if (!forwarder || typeof forwarder.forwardCandidates !== "function") {
    throw new Error("[support-whitelist-endpoint] forwarder required");
  }
  const send = createJsonSender({ methods: "POST, OPTIONS" });

  return async function handleSupportWhitelist(req, res) {
    const request = await readAuthenticatedJsonRequest({
      req,
      res,
      send,
      maxBodyBytes: MAX_BODY_BYTES,
    });
    if (!request) return;

    const { token, discordId, payload, scopeExplicit, body } = request;
    if (payload?.scope === "solo") {
      send(res, 403, { ok: false, error: "solo scope does not submit party support logs" });
      return;
    }

    const candidates = body?.candidates;
    if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES) {
      send(res, 400, { ok: false, error: `candidates must be an array of at most ${MAX_CANDIDATES} items` });
      return;
    }

    let userDoc;
    try {
      userDoc = await User.findOne({ discordId })
        .select("autoManageEnabled localSyncEnabled lastLocalSyncToken lastLocalSyncTokenExpAt")
        .lean();
    } catch (err) {
      log.error("[support-whitelist-endpoint] user read failed:", err?.message || err);
      send(res, 500, { ok: false, error: "state read failed" });
      return;
    }

    if (!requireCurrentLocalSyncUser({
      userDoc,
      token,
      payload,
      scopeExplicit,
      res,
      send,
    })) return;

    const weekKey = typeof body?.weekKey === "string" ? body.weekKey.trim().slice(0, 32) : "";
    const result = await forwarder.forwardCandidates({
      source: "local",
      weekKey,
      // Always use the server-verified token owner, never any client-supplied id.
      reportedByDiscordId: discordId,
      candidates,
    });

    send(res, 200, {
      ok: true,
      forwarded: Number(result?.forwarded) || 0,
      skippedGuildMembers: Number(result?.skippedGuildMembers) || 0,
      capReached: result?.capReached === true || result?.reason === "daily_user_cap",
      ...(result?.reason ? { reason: result.reason } : {}),
    });
  };
}

module.exports = {
  createSupportWhitelistEndpoint,
};
