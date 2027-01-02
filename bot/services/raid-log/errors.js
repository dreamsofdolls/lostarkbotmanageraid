"use strict";

const { BIBLE_ERROR_KIND, classifyBibleError } = require("../auto-manage/bible/error-kinds");
const { BIBLE_QUEUE_FULL_CODE, getBibleHttpStatus } = require("../auto-manage/bible/rate-limit");

const BIBLE_ERROR_CODES = new Map([
  [BIBLE_ERROR_KIND.notFound, "character_not_found"],
  [BIBLE_ERROR_KIND.publicLogOff, "logs_private"],
  [BIBLE_ERROR_KIND.rateLimit, "rate_limited"],
  [BIBLE_ERROR_KIND.blocked, "unavailable"],
]);

// The site is down, or it answered with a page this bot cannot read. HTML in
// place of the logs fails as a SyntaxError of the JSON parser.
function isBibleUnreadable(error) {
  return getBibleHttpStatus(error) >= 500
    || error instanceof SyntaxError
    || /^Could not parse bible /.test(error?.message);
}

class RaidLogError extends Error {
  constructor(code, cause) {
    super(`Raid log: ${code}`, { cause });
    this.code = code;
  }
}

function raidLogErrorCode(error) {
  if (error instanceof RaidLogError) return error.code;
  if (error?.code === BIBLE_QUEUE_FULL_CODE) return "busy";
  if (["TimeoutError", "AbortError"].includes(error?.name)) return "timeout";
  return BIBLE_ERROR_CODES.get(classifyBibleError(error))
    || (isBibleUnreadable(error) ? "unavailable" : "failed");
}

module.exports = { RaidLogError, raidLogErrorCode };
