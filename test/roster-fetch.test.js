"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createRosterFetchService } = require("../bot/services/roster/fetch");

// lostark.bible renders a card only for characters it updated recently,
// while the page's data payload lists the whole roster.
function rosterPage({ cards, payload, heading = "", title = "", header = "" }) {
  const headHtml = title ? `<head><title>${title}</title></head>` : "";
  const headingHtml = heading ? `<h1>${heading}</h1>` : "";
  const cardHtml = cards.map(({ name, ilvl, cp }) =>
    `<a href="/character/NA/${name}"><div class="flex flex-row items-center gap-1 text-lg font-semibold">${name} `
    + `<span class="rounded-full">${ilvl}</span> <span class="inline-flex">${cp}</span></div></a>`).join("");
  const headerPart = header ? `header:${header},` : "";
  return `<html>${headHtml}<body>${headingHtml}${cardHtml}<script>data:{${headerPart}roster:[${payload.join(",")}]}</script></body></html>`;
}

async function fetchRoster(t, html) {
  t.mock.method(globalThis, "fetch", async () => new Response(html));
  const { fetchRosterCharacters } = createRosterFetchService({ bibleLimiter: { run: (fn) => fn() } });
  return fetchRosterCharacters("Alpha");
}

const ALPHA = '{id:1,name:"Alpha",class:"blade",ilvl:1740.8334,combatPower:{id:1,score:3264.49},combatPowerIsEstimate:true,lastUpdate:1792166510}';
const BETA = '{id:2,name:"Beta",class:"devil_hunter_female",ilvl:1722.5,combatPower:{id:1,score:2741.46},combatPowerIsEstimate:true,lastUpdate:1790173822}';
const GAMMA = '{id:3,name:"Gamma",class:"holyknight",ilvl:1710.8334,combatPower:{id:1,score:1617.64},combatPowerIsEstimate:false,lastUpdate:1792166888}';
const DELTA = '{id:4,name:"Delta",class:"warlord",ilvl:1643.5,combatPower:null,combatPowerIsEstimate:true,lastUpdate:1753335714}';

test("a roster character bible shows no card for is still fetched, in item level order", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    cards: [{ name: "Alpha", ilvl: "1740.83", cp: "≈3264.49" }, { name: "Gamma", ilvl: "1710.83", cp: "1617.64" }],
    payload: [ALPHA, BETA, GAMMA, DELTA],
  }));

  assert.deepEqual(characters.map((c) => c.charName), ["Alpha", "Beta", "Gamma", "Delta"]);
  assert.deepEqual(characters[1], { charName: "Beta", className: "Gunslinger", itemLevel: 1722.5, combatScore: "≈2741.46", cid: 2 });
  assert.equal(characters[3].className, "Gunlancer");
  assert.equal(characters[3].combatScore, "?");
});

test("a payload-only character reads its item level and CP the way its card would print them", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    cards: [{ name: "Alpha", ilvl: "1740.83", cp: "≈3264.49" }],
    payload: [
      ALPHA,
      '{id:5,name:"Epsilon",class:"infighter_male",ilvl:1730.8334,combatPower:{id:1,score:2000.456},combatPowerIsEstimate:false,lastUpdate:1781034648}',
      '{id:6,name:"Zeta",class:"warlord",ilvl:0,combatPower:null,combatPowerIsEstimate:true,lastUpdate:1781034648}',
    ],
  }));

  assert.deepEqual(characters.map((c) => [c.charName, c.itemLevel, c.combatScore]), [
    ["Alpha", 1740.83, "≈3264.49"],
    ["Epsilon", 1730.83, "2000.46"],
  ]);
});

test("a roster payload in a shape the fetch does not know falls back to the cards and is logged", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const characters = await fetchRoster(t, rosterPage({
    cards: [{ name: "Alpha", ilvl: "1740.83", cp: "≈3264.49" }],
    payload: ['{"id":2,"name":"Beta","class":"devil_hunter_female","ilvl":1722.5}'],
  }));

  assert.deepEqual(characters.map((c) => c.charName), ["Alpha"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /roster payload/);
});

// The payload id is lostark.bible's character id (the `cid` its logs API
// takes); it stays the same when the character is renamed.
test("every fetched character carries its bible character id, cards included", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    cards: [{ name: "Alpha", ilvl: "1740.83", cp: "≈3264.49" }, { name: "gamma", ilvl: "1710.83", cp: "1617.64" }],
    payload: [ALPHA, BETA, GAMMA],
  }));

  assert.deepEqual(characters.map((c) => [c.charName, c.cid]), [
    ["Alpha", 1],
    ["Beta", 2],
    ["gamma", 3],
  ]);
});

test("a roster page with no character cards still fetches no characters", async (t) => {
  assert.deepEqual(await fetchRoster(t, rosterPage({ cards: [], payload: [ALPHA, BETA] })), []);
});

const VIBE_HEADER = '{id:154142614,sn:"200000078345568",rid:49956,ilvl:1770,combatPower:{id:2,score:4626.86},maxCombatPower:{id:2,score:4626.86},estimatedMaxCombatPower:{id:2,score:4626.86},combatPowerHistory:[],world:"Vairgrys",class:"yinyangshi",level:70,rosterLevel:318,stronghold:{badges:[101],level:70,name:"2312"}}';
const SONGKANG = '{id:264316128,name:"Songkäng",class:"dimension_master",ilvl:1700,combatPower:{id:1,score:1083.2},combatPowerIsEstimate:true,lastUpdate:1796491542}';

test("a queried character omitted from roster cards and payload is recovered from the page header", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    heading: "Vibeinfinita <!--[-1--><!--]-->",
    title: "Vibeinfinita (NA) | lostark.bible",
    header: VIBE_HEADER,
    cards: [{ name: "Songkäng", ilvl: "1700", cp: "≈1083.2" }],
    payload: [SONGKANG],
  }));

  assert.deepEqual(characters, [
    { charName: "Vibeinfinita", className: "Artist", itemLevel: 1770, combatScore: "≈4626.86", cid: 154142614 },
    { charName: "Songkäng", className: "Dimensionalist", itemLevel: 1700, combatScore: "≈1083.2", cid: 264316128 },
  ]);
});

test("a header character whose bible cid is already in the roster is not duplicated", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    heading: "OldAlpha",
    header: '{id:1,ilvl:1740.8334,combatPower:{id:1,score:3264.49},maxCombatPower:{id:1,score:3264.49},estimatedMaxCombatPower:{id:1,score:3264.49},class:"blade"}',
    cards: [{ name: "Alpha", ilvl: "1740.83", cp: "≈3264.49" }],
    payload: [ALPHA],
  }));

  assert.deepEqual(characters.map((c) => [c.charName, c.cid]), [["Alpha", 1]]);
});

test("a hidden-roster page with a header but no character cards still fetches no characters", async (t) => {
  const characters = await fetchRoster(t, rosterPage({
    heading: "Vibeinfinita",
    title: "Vibeinfinita (NA) | lostark.bible",
    header: VIBE_HEADER,
    cards: [],
    payload: [],
  }));

  assert.deepEqual(characters, []);
});

// A maintenance page and a page whose shape has changed are no answer about
// the character, so neither may read as "this roster does not exist".
test("a page that carries no roster data is a failed read, not an empty roster", async (t) => {
  await assert.rejects(
    fetchRoster(t, "<html><head><title>Maintenance</title></head><body><h1>Back soon</h1></body></html>"),
    /without roster data/
  );
});

test("the page of an unknown name stays an empty roster", async (t) => {
  assert.deepEqual(await fetchRoster(t, "<html><body><h1>Character Not Found</h1><script>data:{header:void 0}</script></body></html>"), []);
});
