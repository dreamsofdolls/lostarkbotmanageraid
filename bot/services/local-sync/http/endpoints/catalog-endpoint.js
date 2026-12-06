/**
 * services/local-sync/http/endpoints/catalog-endpoint.js
 * GET /api/local-sync/catalog handler. No auth - the catalog is public (just
 * raid/class metadata) and is shipped with a 5-min Cache-Control so
 * web companion page loads stay light.
 */

"use strict";

const { buildLocalSyncCatalog } = require("../../core/catalog");
const { createJsonSender } = require("../json");
const { guardHttpMethod } = require("../request-gates");

const send = createJsonSender({
  methods: "GET, OPTIONS",
  allowHeaders: "Content-Type",
  extraHeaders: (status) => ({
    "Cache-Control": status === 200 ? "public, max-age=300" : "no-store",
  }),
});

/**
 * Build the GET /api/local-sync/catalog handler.
 * @param {{ supportWhitelistEnabled?: boolean }} [options]
 * @returns {Function} async (req, res) handler
 */
function createCatalogEndpoint({ supportWhitelistEnabled = false } = {}) {
  const enabled = Boolean(supportWhitelistEnabled);
  return async function handleCatalog(req, res) {
    if (!guardHttpMethod({ req, res, send, method: "GET" })) return;
    send(res, 200, {
      ok: true,
      supportWhitelistEnabled: enabled,
      catalog: buildLocalSyncCatalog(),
    });
  };
}

module.exports = { createCatalogEndpoint };
