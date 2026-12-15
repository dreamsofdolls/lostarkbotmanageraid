const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");

const { createLocalSyncApiHandlers } = require("../bot/app/local-sync-web");
const { createSupportWhitelistEndpoint } = require("../bot/services/local-sync/http/endpoints/support-whitelist-endpoint");
const { COMPANION_SCOPE, mintToken } = require("../bot/services/local-sync");

const TEST_HMAC_SECRET = "local-sync-test-secret-0123456789";

function makeReq({ method = "POST", token = "", body = null }) {
  const payload = body == null ? "" : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
  stream.method = method;
  stream.headers = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    "content-type": "application/json",
  };
  return stream;
}

function makeRes() {
  return {
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body || "";
    },
    json() {
      return this.body ? JSON.parse(this.body) : null;
    },
  };
}

function makeUserModel(doc) {
  return {
    findOne() {
      return {
        select() {
          return {
            async lean() {
              return doc;
            },
          };
        },
      };
    },
  };
}

test("support-whitelist route and catalog flag stay off unless both URL and secret are configured", async () => {
  const offHandlers = createLocalSyncApiHandlers({
    User: {},
    applyPreviewJob: async () => ({}),
    env: {},
  });
  assert.equal(offHandlers["POST /api/local-sync/support-whitelist"], undefined);

  const offCatalogRes = makeRes();
  await offHandlers["GET /api/local-sync/catalog"]({ method: "GET" }, offCatalogRes);
  assert.equal(offCatalogRes.json().supportWhitelistEnabled, false);

  const onHandlers = createLocalSyncApiHandlers({
    User: {},
    applyPreviewJob: async () => ({}),
    env: {
      LOALOGS_AUTO_WHITELIST_URL: "https://loalogs.example.up.railway.app",
      INTERNAL_API_SECRET: "shared-bridge-secret-123456",
    },
  });
  assert.equal(typeof onHandlers["POST /api/local-sync/support-whitelist"], "function");
  assert.equal(typeof onHandlers["OPTIONS /api/local-sync/support-whitelist"], "function");

  const onCatalogRes = makeRes();
  await onHandlers["GET /api/local-sync/catalog"]({ method: "GET" }, onCatalogRes);
  assert.equal(onCatalogRes.json().supportWhitelistEnabled, true);
});

test("support-whitelist endpoint derives reportedByDiscordId strictly from verified token and blocks Solo scope", async () => {
  const prevSecret = process.env.LOCAL_SYNC_TOKEN_SECRET;
  process.env.LOCAL_SYNC_TOKEN_SECRET = TEST_HMAC_SECRET;
  try {
    const fullToken = mintToken("111222333444555666", 300, null, null, COMPANION_SCOPE.full);
    const soloToken = mintToken("111222333444555666", 300, null, null, COMPANION_SCOPE.solo);

    const forwardedBatches = [];
    const forwarder = {
      isConfigured: () => true,
      async forwardCandidates(batch) {
        forwardedBatches.push(batch);
        return { forwarded: true, skippedGuildMembers: 0 };
      },
    };
    const User = makeUserModel({
      localSyncEnabled: true,
      autoManageEnabled: true,
      lastLocalSyncToken: fullToken,
      lastLocalSyncTokenExpAt: new Date(Date.now() + 60_000),
    });
    const handler = createSupportWhitelistEndpoint({ User, forwarder });

    // Spoofed reportedByDiscordId in JSON body MUST be ignored in favor of token discordId.
    const okRes = makeRes();
    await handler(
      makeReq({
        token: fullToken,
        body: {
          weekKey: "2026-12-02",
          reportedByDiscordId: "999999999999999999",
          candidates: [{ gate: "G1", support: { name: "Aurelia" } }],
        },
      }),
      okRes,
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json().ok, true);
    assert.strictEqual(okRes.json().forwarded, true);
    assert.equal(forwardedBatches.length, 1);
    assert.equal(forwardedBatches[0].reportedByDiscordId, "111222333444555666");
    assert.equal(forwardedBatches[0].source, "local");

    // Solo token must be refused before reaching the forwarder.
    const soloRes = makeRes();
    await handler(
      makeReq({
        token: soloToken,
        body: { weekKey: "2026-12-02", candidates: [] },
      }),
      soloRes,
    );
    assert.equal(soloRes.status, 403);
    assert.equal(forwardedBatches.length, 1);

    // Oversized candidate array (> 64) rejected with 400.
    const tooManyRes = makeRes();
    await handler(
      makeReq({
        token: fullToken,
        body: {
          weekKey: "2026-12-02",
          candidates: Array.from({ length: 65 }, () => ({})),
        },
      }),
      tooManyRes,
    );
    assert.equal(tooManyRes.status, 400);
  } finally {
    if (prevSecret === undefined) delete process.env.LOCAL_SYNC_TOKEN_SECRET;
    else process.env.LOCAL_SYNC_TOKEN_SECRET = prevSecret;
  }
});
