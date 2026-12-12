"use strict";

const JSON5 = require("json5");
const { isSupportClass } = require("../../models/Class");
const { splitPlayerLabel } = require("./source");

const MAX_ENCOUNTER_LENGTH = 8 * 1024 * 1024;

/**
 * Runs in the page. Svelte embeds public encounter data as an object literal,
 * not JSON. Extract only that object; never execute the bootstrap script.
 * @param {number} maxLength maximum accepted inline script length
 * @returns {string|null} embedded encounter literal
 */
function readEncounterLiteral(maxLength) {
  for (const script of document.querySelectorAll("script:not([src])")) {
    const source = script.textContent || "";
    if (source.length > maxLength || !source.includes("kit.start(")) continue;
    const match = /\bencounterInfo:\s*\{/.exec(source);
    if (!match) continue;
    const start = match.index + match[0].lastIndexOf("{");
    let depth = 0;
    let quote = "";
    let escaped = false;
    let comment = "";
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = "";
      } else if (comment === "line") {
        if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") comment = "";
      } else if (comment === "block") {
        if (char === "*" && source[index + 1] === "/") { comment = ""; index++; }
      } else if (char === "/" && source[index + 1] === "/") {
        comment = "line";
        index++;
      } else if (char === "/" && source[index + 1] === "*") {
        comment = "block";
        index++;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return source.slice(start, index + 1);
    }
  }
  return null;
}

function syntaxError() {
  return new SyntaxError("Invalid embedded encounter data");
}

const CHAR = Object.freeze({
  TAB: 9,
  LF: 10,
  VT: 11,
  FF: 12,
  CR: 13,
  SPACE: 32,
  DOUBLE_QUOTE: 34,
  SINGLE_QUOTE: 39,
  STAR: 42,
  COMMA: 44,
  SLASH: 47,
  ZERO: 48,
  ONE: 49,
  NINE: 57,
  COLON: 58,
  UPPER_A: 65,
  UPPER_F: 70,
  LBRACKET: 91,
  BACKSLASH: 92,
  RBRACKET: 93,
  LOWER_A: 97,
  LOWER_F: 102,
  LOWER_U: 117,
  LOWER_X: 120,
  LBRACE: 123,
  RBRACE: 125,
  LS: 0x2028,
  PS: 0x2029,
});

const ASCII_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const BARE_INT = /^(?:0|[1-9]\d*)$/;
const JSON5_PRIMITIVE = /^(?:true|false|null|undefined|[+-]?(?:Infinity|NaN|0[xX][0-9a-fA-F]+|(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|-?(?:0|[1-9]\d*)n)$/;
const DEVALUE_VOID_ZERO = /^void\s+0$/;
const DEVALUE_DATE_ARG = /^(?:NaN|[+-]?(?:0|[1-9]\d*)(?:\.\d+)?)$/;
const DEVALUE_BIGINT_ARG = /^-?(?:0|[1-9]\d*)$/;

const ASCII_WHITESPACE_CODES = new Set([CHAR.SPACE, CHAR.TAB, CHAR.LF, CHAR.CR, CHAR.VT, CHAR.FF]);
const LINE_TERMINATOR_CODES = new Set([CHAR.LF, CHAR.CR, CHAR.LS, CHAR.PS]);
const VALUE_DELIMITER_CODES = new Set([CHAR.COMMA, CHAR.RBRACE, CHAR.RBRACKET, CHAR.SLASH]);

function isWhitespace(source, index) {
  const code = source.charCodeAt(index);
  if (code <= CHAR.SPACE) return ASCII_WHITESPACE_CODES.has(code);
  if (code < 128) return false;
  return /[\s\u00a0\ufeff]/u.test(source[index]);
}

function isLineTerminator(code) {
  return LINE_TERMINATOR_CODES.has(code);
}

function isHexDigit(code) {
  return (code >= CHAR.ZERO && code <= CHAR.NINE)
    || (code >= CHAR.UPPER_A && code <= CHAR.UPPER_F)
    || (code >= CHAR.LOWER_A && code <= CHAR.LOWER_F);
}

// Keep large non-support payloads as source ranges. JSON5 parses only the
// identity and contribution scalars needed for the public figures.
function skipTrivia(source, start, limit) {
  let index = start;
  while (index < limit) {
    if (isWhitespace(source, index)) { index++; continue; }
    if (source.charCodeAt(index) !== CHAR.SLASH) break;
    const next = source.charCodeAt(index + 1);
    if (next === CHAR.SLASH) {
      index += 2;
      while (index < limit && !isLineTerminator(source.charCodeAt(index))) index++;
      continue;
    }
    if (next === CHAR.STAR) {
      const end = source.indexOf("*/", index + 2);
      if (end < 0 || end >= limit) throw syntaxError();
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function quotedEnd(source, start, limit) {
  const quote = source.charCodeAt(start);
  for (let index = start + 1; index < limit; index++) {
    const code = source.charCodeAt(index);
    if (code === quote) return index + 1;
    if (code === CHAR.LF || code === CHAR.CR) throw syntaxError();
    if (code === CHAR.BACKSLASH) {
      index++;
      if (index >= limit) throw syntaxError();
      const escaped = source.charCodeAt(index);
      const nextCode = source.charCodeAt(index + 1);
      if ((escaped >= CHAR.ONE && escaped <= CHAR.NINE)
        || (escaped === CHAR.ZERO && nextCode >= CHAR.ZERO && nextCode <= CHAR.NINE)) {
        throw syntaxError();
      }
      if (escaped === CHAR.LOWER_X || escaped === CHAR.LOWER_U) {
        const digits = escaped === CHAR.LOWER_X ? 2 : 4;
        for (let offset = 1; offset <= digits; offset++) {
          if (!isHexDigit(source.charCodeAt(index + offset))) throw syntaxError();
        }
        index += digits;
      } else if (escaped === CHAR.CR && nextCode === CHAR.LF) index++;
    }
  }
  throw syntaxError();
}

function compositeEnd(source, start, limit) {
  const closing = [source.charCodeAt(start) === CHAR.LBRACE ? CHAR.RBRACE : CHAR.RBRACKET];
  for (let index = start + 1; index < limit; index++) {
    const code = source.charCodeAt(index);
    if (code === CHAR.DOUBLE_QUOTE || code === CHAR.SINGLE_QUOTE) {
      index = quotedEnd(source, index, limit) - 1;
      continue;
    }
    if (code === CHAR.SLASH) {
      const next = source.charCodeAt(index + 1);
      if (next === CHAR.SLASH || next === CHAR.STAR) {
        index = skipTrivia(source, index, limit) - 1;
        continue;
      }
    }
    if (code === CHAR.LBRACE || code === CHAR.LBRACKET) {
      closing.push(code === CHAR.LBRACE ? CHAR.RBRACE : CHAR.RBRACKET);
    } else if (code === CHAR.RBRACE || code === CHAR.RBRACKET) {
      if (closing.pop() !== code) throw syntaxError();
      if (!closing.length) return index + 1;
    }
  }
  throw syntaxError();
}

function isValueDelimiter(source, index, limit) {
  if (index >= limit) return true;
  const ch = source.charCodeAt(index);
  return VALUE_DELIMITER_CODES.has(ch) || isWhitespace(source, index);
}

// Argument rules of the one-argument calls devalue.uneval emits.
const DATE_ARGUMENT = Object.freeze({ bare: DEVALUE_DATE_ARG, quoted: () => true });
const BIGINT_ARGUMENT = Object.freeze({
  bare: DEVALUE_BIGINT_ARG,
  quoted: (text) => {
    const value = JSON5.parse(text);
    return typeof value === "string" && DEVALUE_BIGINT_ARG.test(value);
  },
});

/**
 * End index of a one-argument call whose opening parenthesis sits just
 * before argStart. Throws unless the argument fits the rule and the call
 * closes on a value delimiter.
 * @param {string} source - embedded payload text
 * @param {number} argStart - index just after the opening parenthesis
 * @param {number} limit - end of the range being read
 * @param {{bare: RegExp, quoted: Function}} rule - accepted bare and quoted arguments
 * @returns {number} index just after the closing parenthesis
 */
function callArgumentEnd(source, argStart, limit, { bare, quoted }) {
  const start = skipTrivia(source, argStart, limit);
  const code = source.charCodeAt(start);
  let end;
  if (code === CHAR.DOUBLE_QUOTE || code === CHAR.SINGLE_QUOTE) {
    end = quotedEnd(source, start, limit);
    if (!quoted(source.slice(start, end))) throw syntaxError();
  } else {
    end = start;
    while (end < limit && source.charAt(end) !== ")" && !isWhitespace(source, end)) end++;
    if (!bare.test(source.slice(start, end))) throw syntaxError();
  }
  const closeAt = skipTrivia(source, end, limit);
  if (source.charAt(closeAt) !== ")" || !isValueDelimiter(source, closeAt + 1, limit)) throw syntaxError();
  return closeAt + 1;
}

function readDevalueSpecialEnd(source, index, limit) {
  // SvelteKit devalue.uneval emits `void 0`, `new Date(...)`, and `BigInt(...)`.
  if (source.startsWith("void", index) && index + 4 < limit && isWhitespace(source, index + 4)) {
    const zeroAt = skipTrivia(source, index + 4, limit);
    if (source.charCodeAt(zeroAt) === CHAR.ZERO && isValueDelimiter(source, zeroAt + 1, limit)) {
      return zeroAt + 1;
    }
    throw syntaxError();
  }
  if (source.startsWith("new", index) && index + 3 < limit && isWhitespace(source, index + 3)) {
    const ctorAt = skipTrivia(source, index + 3, limit);
    if (!source.startsWith("Date", ctorAt)) throw syntaxError();
    const openAt = skipTrivia(source, ctorAt + 4, limit);
    if (source.charAt(openAt) !== "(") throw syntaxError();
    return callArgumentEnd(source, openAt + 1, limit, DATE_ARGUMENT);
  }
  if (source.startsWith("BigInt(", index)) return callArgumentEnd(source, index + 7, limit, BIGINT_ARGUMENT);
  return -1;
}

function valueEnd(source, start, limit, validated = false) {
  const index = skipTrivia(source, start, limit);
  const code = source.charCodeAt(index);
  if (code === CHAR.DOUBLE_QUOTE || code === CHAR.SINGLE_QUOTE) return quotedEnd(source, index, limit);
  if (code === CHAR.LBRACE || code === CHAR.LBRACKET) return compositeEnd(source, index, limit);
  const specialEnd = readDevalueSpecialEnd(source, index, limit);
  if (specialEnd !== -1) return specialEnd;
  let end = index;
  while (end < limit && !isValueDelimiter(source, end, limit)) end++;
  if (end === index) throw syntaxError();
  if (!validated) {
    const token = source.slice(index, end);
    // Accept JSON5 primitives plus bare devalue deduplication identifiers
    // (for example `desc:a` inside SvelteKit's inline IIFE payload).
    if (!JSON5_PRIMITIVE.test(token) && !ASCII_IDENT.test(token)) throw syntaxError();
  }
  return end;
}

function propertyName(source, start, limit) {
  const first = source.charCodeAt(start);
  if (first === CHAR.DOUBLE_QUOTE || first === CHAR.SINGLE_QUOTE) {
    const end = quotedEnd(source, start, limit);
    return { name: JSON5.parse(source.slice(start, end)), end };
  }
  let end = start;
  while (end < limit) {
    const ch = source.charCodeAt(end);
    if (ch === CHAR.COLON || ch === CHAR.SLASH || isWhitespace(source, end)) break;
    end++;
  }
  if (end === start) throw syntaxError();
  const bareName = source.slice(start, end);
  if (ASCII_IDENT.test(bareName) || BARE_INT.test(bareName)) return { name: bareName, end };
  const holder = JSON5.parse("{" + bareName + ":null}");
  return { name: Object.keys(holder)[0], end };
}

function validateValue(source, start, limit) {
  let index = skipTrivia(source, start, limit);
  const opening = source.charCodeAt(index);
  if (opening === CHAR.DOUBLE_QUOTE || opening === CHAR.SINGLE_QUOTE) return quotedEnd(source, index, limit);
  if (opening !== CHAR.LBRACE && opening !== CHAR.LBRACKET) return valueEnd(source, index, limit, false);
  const closing = opening === CHAR.LBRACE ? CHAR.RBRACE : CHAR.RBRACKET;
  index = skipTrivia(source, index + 1, limit);
  while (index < limit && source.charCodeAt(index) !== closing) {
    if (opening === CHAR.LBRACE) {
      const property = propertyName(source, index, limit);
      index = skipTrivia(source, property.end, limit);
      if (source.charCodeAt(index++) !== CHAR.COLON) throw syntaxError();
    }
    index = validateValue(source, index, limit);
    index = skipTrivia(source, index, limit);
    if (source.charCodeAt(index) === closing) return index + 1;
    if (source.charCodeAt(index++) !== CHAR.COMMA) throw syntaxError();
    index = skipTrivia(source, index, limit);
  }
  if (source.charCodeAt(index) !== closing) throw syntaxError();
  return index + 1;
}

function objectProperties(source, range) {
  const start = skipTrivia(source, range.start, range.end);
  if (source.charCodeAt(start) !== CHAR.LBRACE) return null;
  const end = source.charCodeAt(range.end - 1) === CHAR.RBRACE ? range.end : compositeEnd(source, start, range.end);
  if (end !== range.end && skipTrivia(source, end, range.end) !== range.end) throw syntaxError();
  const properties = new Map();
  let index = skipTrivia(source, start + 1, end - 1);
  while (index < end - 1) {
    const property = propertyName(source, index, end - 1);
    index = skipTrivia(source, property.end, end - 1);
    if (source.charCodeAt(index++) !== CHAR.COLON) throw syntaxError();
    const valueStart = skipTrivia(source, index, end - 1);
    const valueFinish = valueEnd(source, valueStart, end - 1, true);
    properties.set(property.name, { start: valueStart, end: valueFinish });
    index = skipTrivia(source, valueFinish, end - 1);
    if (index === end - 1) break;
    if (source.charCodeAt(index++) !== CHAR.COMMA) throw syntaxError();
    index = skipTrivia(source, index, end - 1);
  }
  return properties;
}

function arrayValues(source, range) {
  const start = skipTrivia(source, range.start, range.end);
  if (source.charCodeAt(start) !== CHAR.LBRACKET) return null;
  const end = source.charCodeAt(range.end - 1) === CHAR.RBRACKET ? range.end : compositeEnd(source, start, range.end);
  if (end !== range.end && skipTrivia(source, end, range.end) !== range.end) throw syntaxError();
  const values = [];
  let index = skipTrivia(source, start + 1, end - 1);
  while (index < end - 1) {
    const valueFinish = valueEnd(source, index, end - 1, true);
    values.push({ start: index, end: valueFinish });
    index = skipTrivia(source, valueFinish, end - 1);
    if (index === end - 1) break;
    if (source.charCodeAt(index++) !== CHAR.COMMA) throw syntaxError();
    index = skipTrivia(source, index, end - 1);
  }
  return values;
}

function parseRange(source, range) {
  const raw = source.slice(range.start, range.end).trim();
  if (raw === "undefined" || DEVALUE_VOID_ZERO.test(raw)) return undefined;
  if (ASCII_IDENT.test(raw) && !JSON5_PRIMITIVE.test(raw)) return undefined;
  if (raw.startsWith("new") || raw.startsWith("BigInt(") || /^-?(?:0|[1-9]\d*)n$/.test(raw)) return undefined;
  return JSON5.parse(raw);
}

function collectionValues(source, range) {
  const properties = objectProperties(source, range);
  return properties ? [...properties.values()] : arrayValues(source, range);
}

function buffedDamage(source, skillRange) {
  const skills = collectionValues(source, skillRange);
  if (!skills) return NaN;
  let total = 0;
  for (const range of skills) {
    const contributionRange = objectProperties(source, range)?.get("rdpsContributed");
    if (!contributionRange) continue;
    const contributionObject = objectProperties(source, contributionRange);
    const contributionArray = contributionObject ? null : arrayValues(source, contributionRange);
    const contributionPrimitive = contributionObject || contributionArray ? null : parseRange(source, contributionRange);
    for (const type of [1, 3, 5]) {
      const valueRange = contributionObject?.get(String(type)) ?? contributionArray?.[type];
      const contribution = valueRange ? parseRange(source, valueRange) : (contributionPrimitive?.[type] ?? 0);
      total += typeof contribution === "number" && contribution >= 0 ? contribution : NaN;
    }
  }
  return total;
}

/**
 * @param {string} literal embedded public encounter object
 * @param {{ logId: string, summary: string, players: object[] }} options capture identity and players
 * @returns {Map<string, number>} buffed-damage percentages keyed by player slot
 */
function supportSharesFromEncounter(literal, { logId, summary, players }) {
  if (typeof literal !== "string" || literal.length > MAX_ENCOUNTER_LENGTH) return new Map();
  const validatedEnd = validateValue(literal, 0, literal.length);
  if (skipTrivia(literal, validatedEnd, literal.length) !== literal.length) throw syntaxError();
  // The displayed total includes Esther damage when Bible's setting is on.
  // encounterDamageStats.totalDamageDealt alone would inflate bD% in that case.
  const total = Number(/Total DMG:\s*([\d,]+)(?=\s|$)/.exec(summary || "")?.[1]?.replace(/,/g, ""));
  if (!(total > 0) || !Number.isFinite(total)) return new Map();
  const root = objectProperties(literal, { start: 0, end: literal.length });
  if (!root?.has("id") || !root.has("encounter") || parseRange(literal, root.get("id")) !== logId) return new Map();
  const encounter = objectProperties(literal, root.get("encounter"));
  const entities = encounter?.has("entityList") && arrayValues(literal, encounter.get("entityList"));
  if (!entities) return new Map();
  const normalizeClass = value => String(value || "").replace(/\s/g, "").toLowerCase();
  const targets = players.filter(entry => isSupportClass(entry.className)).map(player => ({
    player, name: splitPlayerLabel(player.label).name,
    className: normalizeClass(player.className), matches: 0, skills: null,
  }));
  for (const range of entities) {
    const entity = objectProperties(literal, range);
    if (!entity?.has("entityType") || !entity.has("name") || !entity.has("class")) continue;
    const type = parseRange(literal, entity.get("entityType"));
    const name = parseRange(literal, entity.get("name"));
    const className = normalizeClass(parseRange(literal, entity.get("class")));
    const matches = type === "PLAYER"
      ? targets.filter(target => target.name === name && target.className === className) : [];
    if (!matches.length) continue;
    for (const target of matches) {
      target.matches++;
      target.skills = entity.get("skills") ?? null;
    }
  }
  const shares = new Map();
  for (const { player, matches, skills: skillRange } of targets) {
    // Anonymous supports can share an entity id. Public name + class must
    // identify exactly one entity; never guess a slot or reveal hidden names.
    if (matches !== 1 || !skillRange) continue;
    const buffed = buffedDamage(literal, skillRange);
    // Bible sums rDPS categories 1/3/5 across the support's skills and rounds
    // the player total to one decimal. Missing contributions stay unavailable.
    if (buffed > 0 && Number.isFinite(buffed)) {
      shares.set(player.id, Number((buffed / total * 100).toFixed(1)));
    }
  }
  return shares;
}

async function readSupportShares(page, options) {
  const literal = await page.evaluate(readEncounterLiteral, MAX_ENCOUNTER_LENGTH);
  try {
    return supportSharesFromEncounter(literal, options);
  } catch (error) {
    options.log.warn(`[raid-log] embedded support metrics unavailable: ${error.message}`);
    return new Map();
  }
}

module.exports = { readSupportShares, readEncounterLiteral, supportSharesFromEncounter, MAX_ENCOUNTER_LENGTH };
