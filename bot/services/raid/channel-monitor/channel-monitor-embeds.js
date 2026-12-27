/**
 * services/raid/channel-monitor/channel-monitor-embeds.js
 * Discord embed builders used by the raid text-channel monitor: the receipt
 * DM for a monitored post and the channel welcome embed.
 */

"use strict";

const { getArtistEmoji } = require("../../../models/ArtistEmoji");
const { withHelpIcon } = require("../../../models/HelpIcon");
const { customEmojiUrl } = require("../../../utils/discord/emoji");
const { HELP_COLOR, buildPageMenu, pictureVars } = require("../../help/pages");
const { t, tPick } = require("../../i18n");
const {
  formatRaidStatusLine,
  getStatusRaidsForCharacter,
} = require("../../../utils/raid/common/character");
const {
  BLANK_FIELD_VALUE,
  appendGroupFields,
  buildCharacterStatusField,
} = require("../../../utils/raid/common/changed-characters");
const { getRaidLabel, getRaidModeLabel } = require("../../../utils/raid/common/labels");
const { normalizeName } = require("../../../utils/raid/common/shared");
const {
  getAccessibleCharacterCandidates,
  uniqueNames,
} = require("./channel-monitor-characters");
const { resolveResultRaidMeta } = require("./channel-monitor-parse-validation");
const { classifyRaidChannelResult } = require("./channel-monitor-results");

const RECEIPT_TEXT_LIMIT = 200;
const RAID_BOARD_MENU_ID = "raid-board:select";
const BOARD_PAGES = ["post", "voice", "auto", "status", "task", "gold"];

/** The post as typed, on one line and safe inside a code span. */
function formatReceiptText(text) {
  // Counted by code point so the cut never splits an emoji.
  const chars = Array.from(text.replace(/\s+/g, " ").trim().replace(/`/g, "'"));
  return chars.length > RECEIPT_TEXT_LIMIT
    ? `${chars.slice(0, RECEIPT_TEXT_LIMIT - 1).join("")}…`
    : chars.join("");
}

/**
 * One outcome per character and raid of the post, plus the totals. A
 * character typed twice finds the raid already DONE on its second write;
 * this post wrote that raid, so "updated" replaces any other outcome for it.
 */
function collectReceiptOutcomes(resultGroups) {
  const byCharacter = new Map();
  const notFoundNames = [];
  for (const group of resultGroups) {
    for (const result of group.results) {
      const outcome = classifyRaidChannelResult(result);
      if (outcome === "notFound") {
        notFoundNames.push(result.charName);
        continue;
      }
      // A failed write has no displayName, only the name as typed.
      const key = normalizeName(result.displayName || result.charName);
      const raids = byCharacter.get(key) || new Map();
      if (!raids.has(group.raidMeta.raidKey) || outcome === "updated") {
        raids.set(group.raidMeta.raidKey, { raidMeta: resolveResultRaidMeta(group, result), outcome });
      }
      byCharacter.set(key, raids);
    }
  }
  const counts = { updated: 0, already: 0, ineligible: 0, errored: 0 };
  let writtenCharacterCount = 0;
  for (const raids of byCharacter.values()) {
    const outcomes = [...raids.values()].map((entry) => entry.outcome);
    for (const outcome of outcomes) counts[outcome] += 1;
    if (outcomes.includes("updated")) writtenCharacterCount += 1;
  }
  return { byCharacter, counts, writtenCharacterCount, notFoundNames: uniqueNames(notFoundNames) };
}

// Locale keys of the receipt, by whether the post reset raids or recorded clears.
const RECEIPT_COPY = Object.freeze({
  reset: Object.freeze({
    title: "text-parser.raidResetTitle",
    written: "text-parser.raidResetDescription",
    tailAlready: "text-parser.tailAlreadyReset",
    nothingNew: "text-parser.raidResetNothing",
  }),
  update: Object.freeze({
    title: "text-parser.raidUpdateTitle",
    written: "text-parser.raidUpdateDescription",
    tailAlready: "text-parser.tailAlready",
    nothingNew: "text-parser.raidUpdateNothingNew",
  }),
});

/**
 * The "see more" menu of the raid channel board. handleRaidBoardSelect
 * (handlers/meta/help.js) answers it.
 * @param {string} lang
 * @returns {import("discord.js").ActionRowBuilder[]}
 */
function buildRaidChannelWelcomeComponents(lang) {
  return [buildPageMenu({
    customId: RAID_BOARD_MENU_ID,
    placeholder: t("welcome.more", lang),
    pages: BOARD_PAGES,
    lang,
  })];
}

function createRaidChannelEmbedBuilders({ EmbedBuilder, UI }) {
  const RECEIPT_STYLE_RULES = Object.freeze([
    {
      matches: ({ counts, notFoundCount }) => counts.ineligible + counts.errored + notFoundCount > 0,
      style: () => ({ icon: UI.icons.warn, color: UI.colors.progress }),
    },
    {
      matches: ({ isReset }) => isReset,
      style: ({ counts }) => ({ icon: counts.updated > 0 ? UI.icons.reset : UI.icons.info, color: UI.colors.muted }),
    },
    {
      matches: ({ counts }) => counts.updated > 0,
      style: () => ({ icon: UI.icons.done, color: UI.colors.success }),
    },
  ]);

  function resolveReceiptStyle(counts, notFoundCount, isReset) {
    const context = { counts, notFoundCount, isReset };
    const matched = RECEIPT_STYLE_RULES.find((rule) => rule.matches(context));
    return matched ? matched.style(context) : { icon: UI.icons.info, color: UI.colors.neutral };
  }

  function buildReceiptDescription({ text, counts, writtenCharacterCount, notFoundNames, copy, lang }) {
    const lines = [t("text-parser.receiptLine", lang, { text: formatReceiptText(text) })];
    const bodyParts = [
      {
        enabled: counts.updated > 0,
        render: () => tPick(copy.written, lang, { raids: counts.updated, count: writtenCharacterCount }),
      },
      {
        enabled: counts.updated > 0 && counts.already > 0,
        render: () => t(copy.tailAlready, lang, { icon: UI.icons.info, n: counts.already }),
      },
      {
        enabled: counts.updated === 0 && counts.already > 0,
        render: () => tPick(copy.nothingNew, lang),
      },
      {
        enabled: counts.ineligible > 0,
        render: () => t("text-parser.tailIneligible", lang, { icon: UI.icons.warn, n: counts.ineligible }),
      },
      {
        enabled: counts.errored > 0,
        render: () => t("text-parser.tailErrored", lang, { icon: UI.icons.warn, n: counts.errored }),
      },
      {
        enabled: notFoundNames.length > 0,
        render: () => t("text-parser.tailNotFound", lang, {
          icon: UI.icons.warn,
          names: notFoundNames.map((name) => `\`${name}\``).join(", "),
        }),
      },
    ];
    for (const part of bodyParts) {
      if (part.enabled) lines.push(part.render());
    }
    return lines.join("\n");
  }

  function buildCharacterRows(character, raids, { afterWrite, isReset, lang }) {
    const entries = [...raids.values()];
    const isRecorded = (entry) => entry?.outcome === "updated" || entry?.outcome === "already";
    // Rows name the raid as /raid-status does, not as the post typed it; a
    // reset covers the raid, whatever mode is stored.
    const rowLabel = (raidMeta) => (isReset
      ? getRaidLabel(raidMeta.raidKey, lang)
      : getRaidModeLabel(raidMeta.raidKey, raidMeta.modeKey, lang));
    // One post cannot name two modes of one raid, and a reset's raidMeta
    // does not carry the stored mode, so rows match on raidKey.
    const statusRaids = afterWrite
      ? getStatusRaidsForCharacter(character).filter((raid) => isRecorded(raids.get(raid.raidKey)))
      : [];
    const statusRows = statusRaids.map((raid) => {
      const line = formatRaidStatusLine(raid, lang);
      return raids.get(raid.raidKey).outcome === "already"
        ? line.replace(/^\S+ /u, `${UI.icons.info} `)
        : line;
    });
    // A raid the status view leaves out (a reset on a character below the
    // raid's item level) or a roster read before the write shows the raid
    // name without progress, so no card is left without rows.
    const shownRaidKeys = new Set(statusRaids.map((raid) => raid.raidKey));
    const labelRows = entries
      .filter((entry) => isRecorded(entry) && !shownRaidKeys.has(entry.raidMeta.raidKey))
      .map(({ raidMeta, outcome }) => {
        const icon = outcome === "already" ? UI.icons.info : isReset ? UI.icons.reset : UI.icons.done;
        return `${icon} ${rowLabel(raidMeta)}`;
      });
    const skipped = entries
      .filter(({ outcome }) => outcome === "ineligible" || outcome === "errored")
      .map(({ raidMeta, outcome }) => {
        const note = outcome === "ineligible"
          ? t("text-parser.rowNeedsItemLevel", lang, { minItemLevel: raidMeta.minItemLevel })
          : t("text-parser.rowWriteFailed", lang);
        return `${UI.icons.warn} ${rowLabel(raidMeta)} · _${note}_`;
      });
    return [...statusRows, ...labelRows, ...skipped];
  }

  function buildReceiptFields(accounts, byCharacter, options) {
    const groups = [];
    const drawn = new Set();
    for (const entry of accounts) {
      const charFields = [];
      for (const character of entry.account?.characters || []) {
        const key = getAccessibleCharacterCandidates(character).find((k) => byCharacter.has(k) && !drawn.has(k));
        if (!key) continue;
        drawn.add(key);
        charFields.push(buildCharacterStatusField(character, buildCharacterRows(character, byCharacter.get(key), options)));
      }
      if (charFields.length > 0) groups.push({ accountName: entry.accountName, charFields });
    }
    const fields = [];
    for (const group of groups) {
      // Same rule as the Local Sync and Bible sync cards: a roster header
      // only when more than one roster has cards.
      const header = groups.length > 1
        ? { name: `${UI.icons.folder} ${group.accountName} (${group.charFields.length})`, value: BLANK_FIELD_VALUE, inline: false }
        : null;
      appendGroupFields(fields, header, group.charFields);
    }
    return fields;
  }

  /**
   * The receipt DM for one monitored post: what was typed, what was written,
   * and a /raid-status card per character.
   * @param {object} params
   * @param {string} params.text - the post as typed
   * @param {Array<{raidMeta: object, statusType: string, results: object[]}>} params.resultGroups
   * @param {Array<object>} params.accounts - accessible accounts, read after the write when possible
   * @param {boolean} [params.afterWrite=true] - false when the accounts predate the write;
   *   rows then name the raid without progress
   * @param {string} [params.guildName]
   * @param {string} params.lang
   * @returns {EmbedBuilder}
   */
  function buildRaidChannelReceiptEmbed({ text, resultGroups, accounts, afterWrite = true, guildName, lang }) {
    const isReset = resultGroups[0].statusType === "reset";
    const { byCharacter, counts, writtenCharacterCount, notFoundNames } = collectReceiptOutcomes(resultGroups);
    const style = resolveReceiptStyle(counts, notFoundNames.length, isReset);
    const copy = isReset ? RECEIPT_COPY.reset : RECEIPT_COPY.update;
    const embed = new EmbedBuilder()
      .setColor(style.color)
      .setTitle(`${style.icon} ${t(copy.title, lang)}`)
      .setDescription(buildReceiptDescription({ text, counts, writtenCharacterCount, notFoundNames, copy, lang }))
      .setTimestamp();
    const fields = buildReceiptFields(accounts, byCharacter, { afterWrite, isReset, lang });
    if (fields.length > 0) embed.addFields(fields);
    if (guildName) {
      embed.setFooter({ text: t("text-parser.raidUpdateFooterServer", lang, { guildName }) });
    }
    return embed;
  }

  /**
   * The board pinned in the raid channel.
   * @param {string} lang
   * @returns {EmbedBuilder}
   */
  function buildRaidChannelWelcomeEmbed(lang) {
    const text = (key) => t(`welcome.${key}`, lang, pictureVars());
    return new EmbedBuilder()
      .setColor(HELP_COLOR)
      .setTitle(withHelpIcon("post", text("title")))
      .setThumbnail(customEmojiUrl(getArtistEmoji("neutral")))
      .setDescription(["```", text("template"), "```", ...text("examples")].join("\n"))
      .addFields(
        { name: withHelpIcon("tag", text("aliasesName")), value: text("aliases").join("\n") },
        { name: withHelpIcon("start", text("startName")), value: text("start").join("\n") },
      )
      .setFooter({ text: text("footer") });
  }

  return {
    buildRaidChannelReceiptEmbed,
    buildRaidChannelWelcomeEmbed,
  };
}

module.exports = {
  RAID_BOARD_MENU_ID,
  buildRaidChannelWelcomeComponents,
  createRaidChannelEmbedBuilders,
};
