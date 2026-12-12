"use strict";

/**
 * Apply a field projection and lean() to a Mongoose query, each step only
 * when the query offers it. Test doubles often stub findOne without select
 * or lean, and this keeps that tolerance in one place.
 * @param {object} query Mongoose query, or a test double standing in for one.
 * @param {string|null} [fields] Projection for select(); null skips it.
 * @returns {object|Promise} The lean query, or the query as given.
 */
function selectLeanWhenSupported(query, fields = null) {
  let next = query;
  if (fields && next && typeof next.select === "function") {
    next = next.select(fields);
  }
  return next && typeof next.lean === "function" ? next.lean() : next;
}

module.exports = { selectLeanWhenSupported };
