"use strict";

const { tPick } = require("../i18n");

/**
 * How a manual roster refresh reads to the person who pressed it:
 * "updated" when Bible returned a changed roster, "noUpdate" when the refresh
 * ran (or was skipped) without changing it, "missing" for anything else
 * (no such user or roster).
 * @param {{status?: string}|null} result - runManualRosterRefresh's result
 * @returns {"updated"|"noUpdate"|"missing"}
 */
const REFRESH_OUTCOME_BY_STATUS = Object.freeze({
  updated: "updated",
  attempted: "noUpdate",
  skipped: "noUpdate",
});

function rosterRefreshOutcome(result) {
  const status = result?.status;
  return status && Object.hasOwn(REFRESH_OUTCOME_BY_STATUS, status)
    ? REFRESH_OUTCOME_BY_STATUS[status]
    : "missing";
}

/**
 * The notice a surface shows after a manual roster refresh.
 * @param {object} result - runManualRosterRefresh's result
 * @param {string} lang
 * @param {Record<"updated"|"noUpdate"|"missing", {kind: string, title: string, description: string, tip?: string}>} notices
 *   the surface's notice kind and translation keys per outcome (titles and
 *   descriptions may be variant pools)
 * @param {object} vars - description variables
 * @returns {{kind: string, title: string, description: string, tip?: string}}
 */
function buildRosterRefreshNotice(result, lang, notices, vars) {
  const notice = notices[rosterRefreshOutcome(result)];
  return {
    kind: notice.kind,
    title: tPick(notice.title, lang),
    description: tPick(notice.description, lang, vars),
    ...(notice.tip && { tip: tPick(notice.tip, lang) }),
  };
}

module.exports = {
  buildRosterRefreshNotice,
};
