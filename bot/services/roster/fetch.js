"use strict";

const { getClassName } = require("../../models/Class");
const { parseItemLevel } = require("../../utils/raid/common/shared");
const {
  createBibleHttpError,
} = require("../auto-manage/bible/rate-limit");
const {
  BIBLE_ORIGIN,
  BIBLE_REGION,
  BIBLE_REQUEST_TIMEOUT_MS,
} = require("../bible-endpoint");

let cachedJsdom = null;

function loadJsdom() {
  if (!cachedJsdom) {
    const { JSDOM, VirtualConsole } = require("jsdom");
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (err) => {
      if (err?.message?.includes("Could not parse CSS stylesheet")) return;
      console.error("[jsdom]", err);
    });
    cachedJsdom = { JSDOM, virtualConsole };
  }
  return cachedJsdom;
}

function createRosterFetchService({ bibleLimiter }) {
  function unescapeJsonLike(value) {
    return String(value || "").replace(/\\(["\\/bfnrt])/g, (_, ch) => {
      switch (ch) {
        case "b": return "\b";
        case "f": return "\f";
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        default: return ch;
      }
    });
  }

  function extractRosterClassMapFromHtml(html) {
    const rosterClassMap = new Map();
    const regex = /name:\s*"((?:[^"\\]|\\.)*)"\s*,\s*class:\s*"((?:[^"\\]|\\.)*)"/g;

    let match;
    while ((match = regex.exec(html)) !== null) {
      const charName = unescapeJsonLike(match[1]);
      const className = unescapeJsonLike(match[2]);
      if (!charName || !className) continue;
      rosterClassMap.set(charName, className);
    }

    return rosterClassMap;
  }

  // One character of the page's `roster:[...]` data payload, in the key order
  // lostark.bible serialises it. If that order changes, nothing matches and
  // the fetch falls back to the rendered cards alone.
  // Its `id` is bible's character id (the `cid` of the logs API), which a
  // rename keeps, so the refresh can follow a renamed character by it.
  const ROSTER_PAYLOAD_ENTRY = /\{id:(\d+),name:"((?:[^"\\]|\\.)*)",class:"((?:[^"\\]|\\.)*)",ilvl:([\d.]+),combatPower:(?:null|\{id:\d+,score:([\d.]+)\}),combatPowerIsEstimate:(true|false)/g;

  // The cards print item level and CP rounded to two decimals, trailing
  // zeros dropped ("1722.5"); payload records are read the same way.
  function roundPayloadNumber(value) {
    return Number(Number(value).toFixed(2));
  }

  function extractRosterPayloadFromHtml(html) {
    const start = html.indexOf("roster:[");
    if (start < 0) return [];
    // Entries hold objects but no arrays, so the first ']' closes the list.
    const end = html.indexOf("]", start);
    const payload = html.slice(start, end < 0 ? html.length : end);
    const entries = [...payload.matchAll(ROSTER_PAYLOAD_ENTRY)];
    // A payload that lists characters but matches nothing means bible
    // changed its shape, and stale alts silently drop out again.
    if (entries.length === 0 && /\bname"?\s*:/.test(payload)) {
      console.warn("[roster] roster payload found but no character matched its expected shape");
    }
    return entries.map(([, cid, name, classId, ilvl, score, estimate]) => ({
      charName: unescapeJsonLike(name),
      className: getClassName(unescapeJsonLike(classId)),
      itemLevel: roundPayloadNumber(ilvl),
      combatScore: score ? `${estimate === "true" ? "≈" : ""}${roundPayloadNumber(score)}` : "?",
      cid: Number(cid),
    }));
  }

  const HEADER_BLOCK_MARKER = "header:{";
  const MAX_HEADER_BLOCK_CHARS = 65_536;
  const BIBLE_TITLE_NAME_RE = /^(.+?)\s*\([A-Z]{2,3}\)\s*\|\s*lostark\.bible$/i;

  // Slice the balanced `header:{...}` literal in linear time so header-only
  // fields (id, ilvl, class, combatPower) never bleed across into `roster:[...]`.
  function extractHeaderBlock(html) {
    const start = html.indexOf(HEADER_BLOCK_MARKER);
    if (start < 0) return "";
    const openBrace = start + HEADER_BLOCK_MARKER.length - 1;
    const limit = Math.min(html.length, openBrace + MAX_HEADER_BLOCK_CHARS);
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = openBrace; i < limit; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") depth += 1;
      if (ch === "}" && --depth === 0) return html.slice(openBrace, i + 1);
    }
    return "";
  }

  function extractPageCharacterName(document) {
    const heading = document?.querySelector?.("h1");
    if (heading) {
      const h1Name = [...heading.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent.trim())
        .find((text) => text.length > 0);
      if (h1Name) return h1Name;
    }
    const titleText = document?.querySelector?.("title")?.textContent?.trim() || "";
    const match = titleText.match(BIBLE_TITLE_NAME_RE);
    return match ? match[1].trim() : "";
  }

  // Recover the queried character from the page's own `header:{...}` payload
  // when lostark.bible renders a visible roster that omits the queried character.
  function extractPageHeaderCharacter(html, document) {
    const charName = extractPageCharacterName(document);
    if (!charName) return null;
    const headerBlock = extractHeaderBlock(html);
    if (!headerBlock) return null;

    const ilvlMatch = headerBlock.match(/\bilvl:([\d.]+)/);
    const itemLevel = ilvlMatch ? roundPayloadNumber(ilvlMatch[1]) : 0;
    if (!Number.isFinite(itemLevel) || itemLevel <= 0) return null;

    const cidMatch = headerBlock.match(/^\{\s*id:(\d+)/);
    const classMatch = headerBlock.match(/\bclass:"((?:[^"\\]|\\.)*)"/);
    const scoreMatch =
      headerBlock.match(/\bmaxCombatPower:\{id:\d+,score:([\d.]+)\}/) ||
      headerBlock.match(/\bcombatPower:\{id:\d+,score:([\d.]+)\}/);
    const isEstimate = /\bestimatedMaxCombatPower:\{/.test(headerBlock);
    const combatScore = scoreMatch
      ? `${isEstimate ? "≈" : ""}${roundPayloadNumber(scoreMatch[1])}`
      : "?";

    return {
      charName,
      className: getClassName(classMatch ? unescapeJsonLike(classMatch[1]) : ""),
      itemLevel,
      combatScore,
      ...(cidMatch ? { cid: Number(cidMatch[1]) } : {}),
    };
  }

  function insertByItemLevel(characters, listed, listedCids, record) {
    const key = String(record?.charName || "").toLowerCase();
    if (!key || listed.has(key) || !(record.itemLevel > 0)) return;
    if (record.cid != null && listedCids.has(record.cid)) return;
    listed.add(key);
    if (record.cid != null) listedCids.add(record.cid);
    const at = characters.findIndex((character) => character.itemLevel < record.itemLevel);
    characters.splice(at < 0 ? characters.length : at, 0, record);
  }

  // lostark.bible renders a card only for characters it updated recently, so
  // an alt not refreshed for a few weeks is in the payload alone, and on some
  // rosters the queried character sits only in `header:{...}`. Missing records
  // are inserted by item level. A page with no cards (hidden or missing roster)
  // stays empty. Cards take their bible character id from the payload record.
  function mergeRosterPayload(characters, html, document) {
    if (characters.length === 0) return characters;
    const payload = extractRosterPayloadFromHtml(html);
    const cidByName = new Map(payload.map((record) => [record.charName.toLowerCase(), record.cid]));
    const listed = new Set();
    const listedCids = new Set();
    for (const character of characters) {
      const key = character.charName.toLowerCase();
      listed.add(key);
      if (cidByName.has(key)) {
        character.cid = cidByName.get(key);
        listedCids.add(character.cid);
      }
    }
    for (const record of payload) {
      insertByItemLevel(characters, listed, listedCids, record);
    }
    const headerCharacter = extractPageHeaderCharacter(html, document);
    if (headerCharacter) {
      insertByItemLevel(characters, listed, listedCids, headerCharacter);
    }
    return characters;
  }

  // The data of a page holds a roster, a profile (a hidden roster), or an empty
  // header (an unknown name). A page with none of these answers nothing about
  // the character: a maintenance page, or one whose shape has changed.
  const ROSTER_PAGE_DATA = /\bheader:(?:\{|void 0|null)|\broster:\[/;

  async function fetchRosterCharacters(seedCharacterName) {
    return bibleLimiter.run(() => fetchRosterCharactersRaw(seedCharacterName));
  }

  async function fetchRosterCharactersRaw(seedCharacterName) {
    const targetUrl = `${BIBLE_ORIGIN}/character/${BIBLE_REGION}/${encodeURIComponent(seedCharacterName)}/roster`;
    const response = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
      signal: AbortSignal.timeout(BIBLE_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw createBibleHttpError(
        `LostArk Bible HTTP ${response.status}`,
        response
      );
    }

    const html = await response.text();
    const { JSDOM, virtualConsole } = loadJsdom();
    const { document } = new JSDOM(html, { virtualConsole }).window;
    const rosterClassMap = extractRosterClassMapFromHtml(html);
    const links = document.querySelectorAll(`a[href^="/character/${BIBLE_REGION}/"]`);

    const characters = [];
    for (const link of links) {
      const headerDiv = link.querySelector(".text-lg.font-semibold");
      if (!headerDiv) continue;

      const charName = [...headerDiv.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent.trim())
        .find((text) => text.length > 0);

      if (!charName) continue;

      const spans = headerDiv.querySelectorAll("span");
      const itemLevelRaw = spans[0]?.textContent.trim() ?? "0";
      const combatScore = spans[1]?.textContent.trim() ?? "?";
      const itemLevel = parseItemLevel(itemLevelRaw);
      if (!Number.isFinite(itemLevel) || itemLevel <= 0) continue;

      characters.push({
        charName,
        className: getClassName(rosterClassMap.get(charName) ?? ""),
        itemLevel,
        combatScore,
      });
    }

    if (characters.length === 0 && !ROSTER_PAGE_DATA.test(html)) {
      throw new Error("lostark.bible returned a page without roster data");
    }
    return mergeRosterPayload(characters, html, document);
  }

  return {
    fetchRosterCharacters,
    fetchRosterCharactersRaw,
    extractRosterClassMapFromHtml,
  };
}

module.exports = {
  createRosterFetchService,
};
