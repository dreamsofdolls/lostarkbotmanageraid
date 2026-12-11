const test = require("node:test");
const assert = require("node:assert/strict");

const { TRANSLATIONS, SUPPORTED_LANGUAGES, DEFAULT_LANGUAGE } = require("../bot/locales");
const { normalizeLanguage, resolveLocale } = require("../bot/services/i18n");
const { DEFAULT_TTL_SEC: TOKEN_DEFAULT_TTL_SEC } = require("../bot/services/local-sync/core/tokens");
const {
  createRaidLanguageCommandDefinition,
} = require("../bot/handlers/commands/command-definitions/social");
const {
  createRaidCommandDefinitions,
} = require("../bot/handlers/commands/command-definitions");
const {
  announcementTypeEntry,
  announcementTypeKeys,
} = require("../bot/utils/raid/schedule/announcements");

function leafKeys(value, prefix = "", out = []) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      leafKeys(child, prefix ? `${prefix}.${key}` : key, out);
    }
    return out;
  }
  out.push(prefix);
  return out;
}

function flattenStrings(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) flattenStrings(item, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) flattenStrings(child, out);
  }
  return out;
}

test("first-class languages round-trip through normalizeLanguage", () => {
  const codes = SUPPORTED_LANGUAGES.map((entry) => entry.code);
  assert.deepEqual(codes, ["vi", "jp", "en"]);

  for (const code of codes) {
    assert.equal(normalizeLanguage(code), code);
    assert.equal(resolveLocale(code), code);
  }
  assert.equal(normalizeLanguage("fr"), DEFAULT_LANGUAGE);
  assert.equal(resolveLocale("fr"), DEFAULT_LANGUAGE);
});

test("locale packs keep the same leaf-key shape as vi", () => {
  const expected = new Set(leafKeys(TRANSLATIONS.vi));
  for (const [code, tree] of Object.entries(TRANSLATIONS)) {
    const actual = new Set(leafKeys(tree));
    const missing = [...expected].filter((key) => !actual.has(key));
    assert.deepEqual(missing, [], `${code} is missing locale keys`);
  }
});

test("vi raid-check filter dropdowns do not leak English state labels", () => {
  const filter = TRANSLATIONS.vi["raid-check"].filter;
  const copy = Object.values(filter).join("\n").replace(/\{[^}]+\}/g, "");

  assert.doesNotMatch(copy, /\b(?:pending|success|done|filter by|jump to)\b/i);
  assert.equal(filter.statusPending, "Chưa clear");
  assert.equal(filter.statusSuccess, "Đã xong");
  assert.equal(
    filter.rosterState,
    "{name} (Còn {pending} raid)"
  );
  assert.equal(
    filter.userPending,
    "{name} (Còn {n} raid · {supports}🛡️ {dps}⚔️)"
  );
  assert.equal(filter.raidSummary, "Raids (Còn {n} raid)");
});

test("raid-check user dropdown describes remaining raids in every language", () => {
  assert.equal(
    TRANSLATIONS.en["raid-check"].filter.userPending,
    "{name} ({n} raids remaining · {supports}🛡️ {dps}⚔️)"
  );
  assert.equal(
    TRANSLATIONS.jp["raid-check"].filter.userPending,
    "{name} (残り {n} レイド · {supports}🛡️ {dps}⚔️)"
  );
});

test("vi gold-earner hint uses the current command wording", () => {
  assert.equal(
    TRANSLATIONS.vi["raid-status"].embed.goldEarnerHint,
    "_💰 Bật gold-earner bằng `/raid-gold-earner roster:<name>`._"
  );
});

test("raid-check active sync badges are localized without ON/OFF wording", () => {
  const expected = {
    vi: {
      auto: " · 📝 Auto-sync",
      local: " · 🌐 Local-sync",
    },
    jp: {
      auto: " · 📝 自動同期",
      local: " · 🌐 ローカル同期",
    },
    en: {
      auto: " · 📝 Auto-sync",
      local: " · 🌐 Local-sync",
    },
  };

  for (const [code, values] of Object.entries(expected)) {
    const locale = TRANSLATIONS[code];
    assert.equal(locale["raid-status"].embed.autoSyncOnBadge, values.auto);
    assert.equal(locale["raid-status"].embed.localSyncOnBadge, values.local);
    assert.doesNotMatch(`${values.auto}\n${values.local}`, /BẬT|TẮT|\bON\b|\bOFF\b/);
  }
});

test("raid-check roster rollup omits aggregate and done wording in every language", () => {
  const expected = {
    vi: "🌐 Rosters: **{characters}** chars · **{completed}/{total}** raids",
    en: "🌐 Rosters: **{characters}** chars · **{completed}/{total}** raids",
    jp: "🌐 ロスター: **{characters}** キャラ · **{completed}/{total}** レイド",
  };

  for (const [code, value] of Object.entries(expected)) {
    assert.equal(TRANSLATIONS[code]["raid-check"].allMode.rollupLine, value);
    assert.doesNotMatch(value, /All accounts|done|完了/i);
  }
});

test("Solo Companion launcher copy is complete in all three first-class languages", () => {
  const keys = [
    "soloCompanionButtonLabel",
    "soloCompanionTitle",
    "soloCompanionDescription",
    "soloCompanionOpenButtonLabel",
    "soloCompanionLifetimeLabel",
    "soloCompanionLifetimeValue",
    "soloCompanionTip",
    "localReaderUnavailableTitle",
    "localReaderUnavailableDescription",
    "soloCompanionFailedTitle",
    "soloCompanionFailedDescription",
  ];

  for (const code of ["vi", "jp", "en"]) {
    const sync = TRANSLATIONS[code]["raid-status"].sync;
    for (const key of keys) {
      assert.equal(typeof sync[key], "string", `${code} is missing raid-status.sync.${key}`);
      assert.ok(sync[key].trim(), `${code} has an empty raid-status.sync.${key}`);
    }
    assert.match(sync.soloCompanionDescription, /Solo/i);
  }
});

test("Local Sync copy matches the signed-token lifecycle in every language", () => {
  const ttlMinutes = TOKEN_DEFAULT_TTL_SEC / 60;
  assert.equal(ttlMinutes, 30, "copy expectations must be reviewed when the token TTL changes");

  for (const code of ["vi", "jp", "en"]) {
    const locale = TRANSLATIONS[code];
    const statusSync = locale["raid-status"].sync;
    const autoManage = locale["raid-auto-manage"];
    const localOnHelp = locale["raid-help"].sections["raid-auto-manage"].notes.find(
      (text) => text.startsWith("**`action:local-on`")
    );

    const ttlCopy = [
      autoManage.localEnable.successDescriptionWithLink,
      localOnHelp,
    ];
    for (const text of ttlCopy) {
      assert.equal(typeof text, "string", `${code} is missing Local Sync TTL copy`);
      assert.match(text, new RegExp(String(ttlMinutes)), `${code} Local Sync TTL copy drifted`);
    }
    assert.doesNotMatch(
      localOnHelp,
      /\bDM\b/i,
      `${code} local-on help must describe its private reply instead of a DM`
    );

    assert.match(
      autoManage.redundant.localAlreadyOnDescription,
      /\/raid-status/,
      `${code} already-on guidance must expose the token rotation path`
    );
    assert.match(
      autoManage.localEnable.successDescriptionWithLink,
      /\/raid-status/,
      `${code} expired-link guidance must use /raid-status`
    );
    assert.doesNotMatch(
      autoManage.localEnable.successDescriptionWithLink,
      /action:local-on/,
      `${code} must not send enabled users through the blocked local-on gate`
    );
    assert.doesNotMatch(
      flattenStrings(locale).join("\n"),
      /\/raid-sync\b/,
      `${code} still points users to the removed /raid-sync command`
    );

    const lifecycleCopy = [
      statusSync.localNewLinkSuccessDescription,
      autoManage.localEnable.successDescription,
      autoManage.localEnable.successDescriptionWithLink,
      autoManage.localDisable.description,
    ].join("\n");
    assert.doesNotMatch(
      lifecycleCopy,
      /Phase 3|still being built|đang xây|構築中|once it's live|khi nó live|ライブになってから/,
      `${code} still describes the live companion as unfinished`
    );
    assert.doesNotMatch(
      statusSync.localNewLinkSuccessDescription,
      /old token stays valid|Token cũ vẫn còn hiệu lực|古いトークン.*有効/,
      `${code} incorrectly says a rotated token remains valid`
    );
  }
});

test("jp/en raid-channel schedule copy matches per-language quiet hours", () => {
  const enText = flattenStrings(TRANSLATIONS.en).join("\n");
  assert.match(enText, /02:00-09:00 UTC/);
  assert.match(enText, /02:00 UTC bedtime/);
  assert.match(enText, /09:00 UTC wakeup/);
  assert.doesNotMatch(enText, /03:00-08:00 UTC|03:00 UTC bedtime|08:00 UTC wakeup/);
  assert.doesNotMatch(enText, /01:00-20:00|20:00-01:00|20:00 UTC bedtime|01:00 UTC wakeup/);

  const jpText = flattenStrings(TRANSLATIONS.jp).join("\n");
  assert.match(jpText, /朝2時/);
  assert.match(jpText, /朝9時/);
  assert.doesNotMatch(jpText, /朝3時|朝8時|朝5時|朝10時|翌5時/);
});

test("/raid-language names every supported language in each description", () => {
  const command = createRaidLanguageCommandDefinition().toJSON();
  const descriptions = [command.description, ...Object.values(command.description_localizations || {})];
  for (const description of descriptions) {
    for (const { label } of SUPPORTED_LANGUAGES) {
      assert.ok(description.includes(label), `"${description}" should name ${label}`);
    }
  }
});

test("slash command defaults are English for clients outside vi and ja", () => {
  const commands = createRaidCommandDefinitions({
    announcementTypeKeys,
    announcementTypeEntry,
  }).map((command) => command.toJSON());
  // Accented Latin letters mean Vietnamese copy leaked into a default. The
  // language names and quoted input examples ('thứ 4 20:00') are the only
  // accented text a default may carry.
  const ACCENTED = /[À-ɏḀ-ỿ]/;
  const offenders = [];
  const check = (path, text) => {
    let rest = String(text || "").replace(/'[^']*'/g, "");
    for (const { label } of SUPPORTED_LANGUAGES) rest = rest.split(label).join("");
    if (ACCENTED.test(rest)) offenders.push(`${path}: ${text}`);
  };
  const walk = (node, trail) => {
    const path = [...trail, node.name];
    check(`${path.join(" > ")} [name]`, node.name);
    check(`${path.join(" > ")} [description]`, node.description);
    for (const choice of node.choices || []) {
      check(`${path.join(" > ")} choice ${choice.value}`, choice.name);
    }
    for (const option of node.options || []) walk(option, path);
  };
  for (const command of commands) walk(command, []);
  assert.deepEqual(offenders, []);

  // The Vietnamese and Japanese copy stays as the localizations.
  const roster = commands
    .find((command) => command.name === "raid-set")
    .options.find((option) => option.name === "roster");
  assert.equal(
    roster.description_localizations.vi,
    "Roster (account) chứa character - autocomplete"
  );
  assert.equal(
    roster.description_localizations.ja,
    "キャラを含むロスター（アカウント）- オートコンプリート"
  );
});

test("getUserLanguage bounds stored-language cache to prevent unbounded growth", async () => {
  const { getUserLanguage, clearUserLanguageCache } = require("../bot/services/i18n");
  clearUserLanguageCache();
  let reads = 0;
  const UserModel = {
    findOne: () => ({
      lean: async () => {
        reads += 1;
        return { language: "en" };
      },
    }),
  };

  try {
    for (let i = 0; i <= 20_000; i += 1) {
      await getUserLanguage(`u-${i}`, { UserModel });
    }
    const readsAfterFill = reads;
    await getUserLanguage("u-20000", { UserModel });
    assert.equal(reads, readsAfterFill, "most recently stored user stays cached");
    await getUserLanguage("u-0", { UserModel });
    assert.equal(reads, readsAfterFill + 1, "oldest stored user was evicted past cap");
  } finally {
    clearUserLanguageCache();
  }
});
