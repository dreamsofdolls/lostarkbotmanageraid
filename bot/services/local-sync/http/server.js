/**
 * services/local-sync/http/server.js
 * Node-builtin HTTP server hosting the local-sync web companion +
 * JSON API. Stays Express-free by exposing
 * `apiHandlers` as a `<METHOD> <pathname>` lookup so callers can wire
 * additional endpoints without a router. Sandboxed to `webDir` (path
 * traversal rejected before disk read) and bound to 0.0.0.0 so the
 * Railway load balancer can reach it.
 */

"use strict";

const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs/promises");
const zlib = require("node:zlib");
const { promisify } = require("node:util");
const { SECURITY_HEADERS } = require("./security-headers");

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);

const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const STATIC_CACHE_MAX_ENTRIES = 128;
const STATIC_COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".wasm"]);

/**
 * Minimal HTTP server for the local-sync web companion. Built on Node's
 * built-in http module to avoid an Express dependency. It serves the
 * companion assets and dispatches exact method/path API handlers supplied
 * by the composition root.
 *
 * Listens on `process.env.PORT || 3000` (Railway provides PORT in prod).
 * Bound to 0.0.0.0 so Railway's load balancer can reach it; do not bind
 * to 127.0.0.1 or the deploy will appear "unhealthy" because no public
 * traffic can land.
 *
 * Sandboxed to the `webDir` argument - any path traversal attempt
 * (`../../etc/passwd`) is rejected before disk access by resolving the path
 * and verifying that it remains within webDir.
 */

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
};

function pickMime(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function isCompressibleFile(filePath) {
  return COMPRESSIBLE_EXTS.has(path.extname(filePath).toLowerCase());
}

function selectPreferredEncoding(acceptEncodingHeader) {
  const weights = new Map();
  for (const part of String(acceptEncodingHeader || "").toLowerCase().split(",")) {
    const tokens = part.trim().split(";").map((t) => t.trim()).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0];
    let q = 1;
    for (const param of tokens.slice(1)) {
      if (param.startsWith("q=")) {
        const parsed = Number(param.slice(2));
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    weights.set(name, q);
  }
  if ((weights.get("br") || 0) > 0) return "br";
  if ((weights.get("gzip") || 0) > 0) return "gzip";
  return null;
}

function createStaticFileReader() {
  const cache = new Map();

  function remember(key, entry) {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= STATIC_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, entry);
  }

  async function readFromRoot(rootDir, relPath) {
    if (!relPath) return { error: "not_found" };
    const root = path.resolve(rootDir);
    const resolved = path.resolve(rootDir, relPath);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      return { error: "forbidden" };
    }
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) return { error: "not_found" };
      const cached = cache.get(resolved);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        remember(resolved, cached);
        return cached;
      }
      const data = await fs.readFile(resolved);
      const entry = {
        data,
        mime: pickMime(resolved),
        compressible: isCompressibleFile(resolved) && data.byteLength >= STATIC_COMPRESS_MIN_BYTES,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        brPromise: null,
        gzipPromise: null,
      };
      remember(resolved, entry);
      return entry;
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "EISDIR") return { error: "not_found" };
      return { error: "read_failed", detail: err.message };
    }
  }

  async function readStatic(webDir, requestPath) {
    // Strip the /sync prefix and normalize. Empty / "/" / "/index" all map
    // to index.html so the user can land on bare /sync without a 404.
    let rel = requestPath.replace(/^\/sync\/?/, "");
    if (rel === "" || rel === "index") rel = "index.html";
    // The pathname is not percent-decoded, so `..%2F` stays a literal file name
    // under webDir. readFromRoot rejects any resolved path outside webDir.
    return readFromRoot(webDir, rel);
  }

  const ENCODING_CODECS = Object.freeze({
    br: Object.freeze({
      cacheKey: "brPromise",
      encode: (data) => brotliCompressAsync(data, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      }),
    }),
    gzip: Object.freeze({
      cacheKey: "gzipPromise",
      encode: (data) => gzipAsync(data, { level: 6 }),
    }),
  });

  async function compressPayload(entry, encoding) {
    const codec = entry.compressible && encoding && Object.hasOwn(ENCODING_CODECS, encoding)
      ? ENCODING_CODECS[encoding]
      : null;
    if (!codec) return { body: entry.data, encoding: null };
    if (!entry[codec.cacheKey]) {
      entry[codec.cacheKey] = codec.encode(entry.data).catch((err) => {
        entry[codec.cacheKey] = null;
        throw err;
      });
    }
    return { body: await entry[codec.cacheKey], encoding };
  }

  return { readFromRoot, readStatic, compressPayload };
}

const STATIC_ERROR_RESPONSES = Object.freeze({
  forbidden: Object.freeze({ status: 403, body: "forbidden" }),
  not_found: Object.freeze({ status: 404, body: "not found" }),
});
const FALLBACK_STATIC_ERROR = Object.freeze({ status: 500, body: "server error" });

async function sendStaticFileResponse(req, res, result, cacheControl, compressPayload) {
  if (result.error) {
    const response = Object.hasOwn(STATIC_ERROR_RESPONSES, result.error)
      ? STATIC_ERROR_RESPONSES[result.error]
      : FALLBACK_STATIC_ERROR;
    res.writeHead(response.status, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end(response.body);
    return;
  }
  const preferred = result.compressible
    ? selectPreferredEncoding(req.headers?.["accept-encoding"])
    : null;
  const { body, encoding } = await compressPayload(result, preferred);
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": result.mime,
    "Cache-Control": cacheControl,
    "Content-Length": String(body.byteLength),
    ...(result.compressible ? { Vary: "Accept-Encoding" } : {}),
    ...(encoding ? { "Content-Encoding": encoding } : {}),
  };
  res.writeHead(200, headers);
  res.end(body);
}

function getEnvPort(fallback = 3000) {
  const raw = Number(process.env.PORT);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return fallback;
}

/**
 * Start the HTTP server. Returns `{ server, stop }` so the bot entry
 * point can graceful-shutdown alongside the Discord client. `apiHandlers`
 * is a map keyed by exact `<METHOD> <pathname>` strings.
 */
function startLocalSyncHttpServer({
  port = getEnvPort(),
  webDir,
  classIconsDir = null,
  waSqliteDir = null,
  apiHandlers = {},
  log = console,
  shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS,
} = {}) {
  if (!webDir) {
    throw new Error("[local-sync/http-server] webDir is required");
  }
  // Directories served under /sync from a root of their own, each read relative to its prefix. A mount
  // without a configured root is skipped, and these are tried before the general /sync mount below.
  const staticMounts = [
    // Static class icons used by the web preview. Kept outside webDir so
    // Discord emoji bootstrap and web companion share one asset source.
    { prefix: "/sync/class-icons/", root: classIconsDir, cacheControl: "public, max-age=86400" },
    // Self-host the pinned wa-sqlite package. The Local Reader handles a
    // user-selected encounters.db file, so executable CDN code must not
    // share its page context or gain access to the file/token.
    { prefix: "/sync/vendor/wa-sqlite/", root: waSqliteDir, cacheControl: "public, max-age=31536000, immutable" },
  ].filter(({ root }) => root);
  const staticFiles = createStaticFileReader();
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || "/", "http://localhost").pathname;
      // Health probe - Railway pings this to detect "service ready".
      // Returns an empty 200 response to minimize probe overhead.
      if (req.method === "GET" && (pathname === "/" || pathname === "/health")) {
        res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("ok");
        return;
      }
      // API handlers use exact `<METHOD> <pathname>` lookup; keep this
      // deliberately small and router-free.
      const apiKey = `${req.method} ${pathname}`;
      if (typeof apiHandlers[apiKey] === "function") {
        await apiHandlers[apiKey](req, res);
        return;
      }
      const mount = staticMounts.find(({ prefix }) => pathname.startsWith(prefix));
      if (req.method === "GET" && mount) {
        const result = await staticFiles.readFromRoot(mount.root, pathname.slice(mount.prefix.length));
        await sendStaticFileResponse(req, res, result, mount.cacheControl, staticFiles.compressPayload);
        return;
      }
      // Static path: only serve under /sync/*. Anything else falls through to 404.
      if (req.method === "GET" && pathname.startsWith("/sync")) {
        const result = await staticFiles.readStatic(webDir, pathname);
        await sendStaticFileResponse(req, res, result, "public, max-age=300", staticFiles.compressPayload);
        return;
      }
      res.writeHead(404, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (err) {
      console.error("[local-sync/http-server] request handler threw:", err?.message || err);
      try {
        res.writeHead(500, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("server error");
      } catch {
        // Headers already sent or socket closed - nothing to do.
      }
    }
  });
  let readySettled = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  server.on("error", (err) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(err);
      return;
    }
    log.error("[local-sync/http-server] runtime server error:", err?.message || err);
  });
  server.listen(port, "0.0.0.0", () => {
    const address = server.address();
    const actualPort = address && typeof address === "object" ? address.port : port;
    readySettled = true;
    log.log(`[local-sync/http-server] listening on 0.0.0.0:${actualPort} (webDir=${webDir})`);
    resolveReady({ port: actualPort });
  });
  let stopPromise = null;
  return {
    server,
    ready,
    stop() {
      if (stopPromise) return stopPromise;
      if (!server.listening) return Promise.resolve();

      const graceMs = Number.isFinite(shutdownGraceMs) && shutdownGraceMs >= 0
        ? shutdownGraceMs
        : DEFAULT_SHUTDOWN_GRACE_MS;
      stopPromise = new Promise((resolve, reject) => {
        let forceTimer = null;
        const finish = (err) => {
          if (forceTimer) clearTimeout(forceTimer);
          if (err) reject(err);
          else resolve();
        };

        try {
          server.close(finish);
          // Idle keep-alive sockets do not need the full grace window.
          server.closeIdleConnections?.();
          forceTimer = setTimeout(() => {
            server.closeAllConnections?.();
          }, graceMs);
          forceTimer.unref?.();
        } catch (err) {
          finish(err);
        }
      });
      return stopPromise;
    },
  };
}

module.exports = {
  startLocalSyncHttpServer,
};
