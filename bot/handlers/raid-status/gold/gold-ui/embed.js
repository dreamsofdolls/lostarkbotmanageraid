"use strict";

const { pack2Columns } = require("../../../../utils/raid/common/shared");
const {
  GOLD_EARNER_CAP_PER_ACCOUNT,
  GOLD_RAID_CAP_PER_CHARACTER,
  summarizeAccountGold,
  summarizeGlobalGold,
} = require("../../../../utils/raid/common/character");
const {
  GOLD_RECEIVE_ICON,
  RAID_HIDDEN_ICON,
  RAID_SHOWN_ICON,
  localizedRaidLabel,
  rawGoldTotal,
} = require("../gold-formatting");
const { sameCharacterName } = require("../../state/character-filter");

const PAGE_CHAR_CAP = 11;
const GOLD_EDIT_MARK = "✏️";
// Ten lines keep the card short and stay under a field's 1024 characters even
// with the longest class icon. The menu lists the ones left out.
const OTHERS_SHOWN = 10;

function createGoldViewEmbedBuilder({
  EmbedBuilder,
  UI,
  getClassEmoji,
  getCharacterName,
  truncateText,
  formatGold,
  getAccounts,
  getCurrentPage,
  getRaidsFor,
  getGoldSubView = () => "gold",
  lang,
  t,
  filterState,
}) {
  const {
    earnerChoicesOnPage,
    goldCharactersOnPage,
    resolveGoldCharSelection,
    visibilityCharactersOnPage,
    resolveVisibilityCharSelection,
  } = filterState;

  function goldBoundTail(gold) {
    const totalBound = Number(gold?.totalBound) || 0;
    if (totalBound <= 0) return "";
    const earnedBound = Number(gold?.earnedBound) || 0;
    return t("raid-status.embed.goldBoundTail", lang, {
      bound: `${formatGold(earnedBound)} / ${formatGold(totalBound)}`,
    });
  }

  // Pending-mode tail for the gold view. Reuses the raid-view marker string so
  // both surfaces read the same "-> {mode} (sau reset)" vocabulary. Only shows
  // when a change is queued (raid ran this week so modeKey was not flipped yet).
  function goldPendingTail(raid) {
    if (!raid.pendingModeKey || raid.pendingModeKey === raid.modeKey) return "";
    const { getRaidSpecificModeLabel } = require("../../../../utils/raid/common/labels");
    const modeLabel = getRaidSpecificModeLabel(raid.raidKey, raid.pendingModeKey, lang)
      || raid.pendingModeKey;
    return ` ${t("raid-status.raidView.pendingModeMark", lang, { mode: modeLabel })}`;
  }

  function formatGoldRaidLine(raid) {
    const label = localizedRaidLabel(raid, lang);
    const pendingTail = goldPendingTail(raid);
    if (!raid.goldReceives) {
      // Not receiving. The leading lock only means roster-bound gold; an
      // unbound raid outside the cap stays neutral so lock never doubles as
      // an "excluded" marker.
      let reason;
      if (raid.goldDisabled) reason = t("raid-status.goldView.manualOff", lang);
      else if (raid.goldExcludedReason === "bound") reason = t("raid-status.goldView.autoBound", lang);
      else reason = t("raid-status.goldView.outsideCap", lang, { cap: GOLD_RAID_CAP_PER_CHARACTER });
      const icon = raid.goldBound ? UI.icons.lock : UI.icons.pending;
      return `${icon} ${label} - ${reason}${pendingTail}`;
    }

    // Receiving raids keep the gold icon as the leading marker. Bound gold
    // gets a lock next to the amount so forced bound slots still read as gold.
    const rank = Number(raid.goldSlotRank) || 0;
    const slot = rank > 0 ? `#${rank} ` : "";
    const goldStr = formatGold(rawGoldTotal(raid));
    const amount = raid.goldBound ? `${UI.icons.lock} ${goldStr}` : goldStr;
    return `${GOLD_RECEIVE_ICON} ${slot}${label} - ${amount}${pendingTail}`;
  }

  function buildCharacterField(character, selectedNames, { countLabel, lines }) {
    const name = getCharacterName(character);
    const classIcon = getClassEmoji(character.class || character.className);
    // The pencil marks the characters the dropdowns below will edit.
    const editMark = selectedNames.some((selected) => sameCharacterName(selected, name))
      ? `${GOLD_EDIT_MARK} `
      : "";
    const namePrefix = `${editMark}${classIcon ? `${classIcon} ` : ""}`;
    const itemLevel = Number(character.itemLevel) || 0;
    const header = `${namePrefix}${name} \u00B7 ${itemLevel} \u00B7 ${countLabel}`;
    return {
      name: truncateText(header, 256),
      value: truncateText(lines.join("\n"), 1024),
      inline: true,
    };
  }

  function buildGoldCharacterField(character, selectedNames) {
    const raids = getRaidsFor(character);
    const counted = raids.filter((raid) => raid.goldReceives).length;
    const lines = raids.length === 0
      ? [`${UI.icons.lock} ${t("raid-status.embed.notEligible", lang)}`]
      : raids.map(formatGoldRaidLine);
    return buildCharacterField(character, selectedNames, {
      countLabel: `${counted}/${GOLD_RAID_CAP_PER_CHARACTER}`,
      lines,
    });
  }

  function formatVisibilityRaidLine(raid) {
    const label = localizedRaidLabel(raid, lang);
    if (!raid.hidden) return `${RAID_SHOWN_ICON} ${label}`;
    return `${RAID_HIDDEN_ICON} ~~${label}~~`;
  }

  function buildVisibilityCharacterField(character, selectedNames) {
    const raids = getRaidsFor(character);
    const visibleCount = raids.filter((raid) => !raid.hidden).length;
    const lines = raids.length === 0
      ? [`${UI.icons.lock} ${t("raid-status.embed.notEligible", lang)}`]
      : raids.map(formatVisibilityRaidLine);
    return buildCharacterField(character, selectedNames, {
      countLabel: `${visibleCount}/${raids.length}`,
      lines,
    });
  }

  function appendCharacterFields(embed, fields) {
    const visibleFields = fields.length <= PAGE_CHAR_CAP
      ? pack2Columns(fields)
      : fields.map((field) => ({ ...field, inline: false }));
    const fieldBudget = fields.length > PAGE_CHAR_CAP && fields.length > 25 ? 24 : 25;
    embed.addFields(...visibleFields.slice(0, fieldBudget));
    if (fields.length > PAGE_CHAR_CAP && fields.length > fieldBudget) {
      embed.addFields({
        name: "...",
        value: t("raid-status.goldView.moreCharacters", lang, { n: fields.length - fieldBudget }),
        inline: false,
      });
    }
  }

  // "Page 1/2", or nothing for a member with one roster.
  function pageFooter() {
    const total = getAccounts().length;
    return total > 1
      ? t("raid-status.taskView.footerPage", lang, { current: getCurrentPage() + 1, total })
      : "";
  }

  function buildVisibilityViewEmbed(account) {
    const accountName = String(account?.accountName || t("raid-status.filter.unnamedRoster", lang));
    const chars = visibilityCharactersOnPage();
    const embed = new EmbedBuilder()
      .setColor(UI.colors.neutral)
      .setTitle(t("raid-status.goldView.visibilityEmbedTitle", lang, { accountName }))
      .setTimestamp();

    if (chars.length === 0) {
      embed.setDescription(t("raid-status.goldView.visibilityEmptyDescription", lang));
      return embed;
    }

    embed.setDescription(t("raid-status.goldView.visibilityDescription", lang));
    const selectedNames = resolveVisibilityCharSelection();
    const fields = chars.map((character) => buildVisibilityCharacterField(character, selectedNames));
    appendCharacterFields(embed, fields);

    let totalRaids = 0;
    let hiddenRaids = 0;
    for (const character of chars) {
      const raids = getRaidsFor(character);
      totalRaids += raids.length;
      hiddenRaids += raids.filter((raid) => raid.hidden).length;
    }
    const visibleRaids = totalRaids - hiddenRaids;
    const footerParts = [
      hiddenRaids > 0
        ? t("raid-status.goldView.visibilityFooter", lang, {
            visible: visibleRaids,
            total: totalRaids,
            hidden: hiddenRaids,
          })
        : t("raid-status.goldView.visibilityFooterAllShown", lang, { total: totalRaids }),
    ];
    embed.setFooter({ text: [...footerParts, pageFooter()].filter(Boolean).join(" \u00B7 ") });
    return embed;
  }

  function formatEarnerLine({ character, name, earning }) {
    const classIcon = getClassEmoji(character.class || character.className);
    const line = `${earning ? `**${name}**` : name} \u00B7 ${Number(character.itemLevel) || 0}`;
    return classIcon ? `${classIcon} ${line}` : line;
  }

  function buildEarnersViewEmbed(account) {
    const accountName = String(account?.accountName || t("raid-status.filter.unnamedRoster", lang));
    const cap = GOLD_EARNER_CAP_PER_ACCOUNT;
    const choices = earnerChoicesOnPage();
    const receiving = choices.filter(({ earning }) => earning);
    const others = choices.filter(({ earning }) => !earning);
    const othersTotal = (account?.characters?.length || 0) - receiving.length;
    const receivingLines = receiving.map(formatEarnerLine);
    if (othersTotal > 0 && receiving.length < cap) {
      receivingLines.push(t("raid-status.goldView.earnersFree", lang, { n: cap - receiving.length }));
    }
    const fields = [{
      name: `${GOLD_RECEIVE_ICON} ${t("raid-status.goldView.earnersOn", lang)} \u00B7 ${receiving.length}/${cap}`,
      value: receivingLines.join("\n") || t("raid-status.embed.noCharacters", lang),
      inline: true,
    }];
    if (othersTotal > 0) {
      const otherLines = others.slice(0, OTHERS_SHOWN).map(formatEarnerLine);
      const left = othersTotal - otherLines.length;
      if (left > 0) otherLines.push(t("raid-status.embed.moreCharacters", lang, { n: left }));
      fields.push({
        name: `${UI.icons.pending} ${t("raid-status.goldView.earnersOff", lang)} \u00B7 ${othersTotal}`,
        value: otherLines.join("\n"),
        inline: true,
      });
    }
    const embed = new EmbedBuilder()
      .setColor(UI.colors.progress)
      .setTitle(t("raid-status.goldView.earnersTitle", lang, { accountName }))
      .setDescription(t("raid-status.goldView.earnersDescription", lang, { cap }))
      .addFields(...fields)
      .setTimestamp();
    const page = pageFooter();
    if (page) embed.setFooter({ text: page });
    return embed;
  }

  const SUB_VIEW_BUILDERS = {
    earners: buildEarnersViewEmbed,
    visibility: buildVisibilityViewEmbed,
  };

  return function buildGoldViewEmbed(account) {
    const buildSubView = SUB_VIEW_BUILDERS[getGoldSubView()];
    if (buildSubView) return buildSubView(account);
    const accountName = String(account?.accountName || t("raid-status.filter.unnamedRoster", lang));
    const accountGold = summarizeAccountGold(account, getRaidsFor);
    const globalGold = summarizeGlobalGold(getAccounts(), getRaidsFor);
    const goldChars = goldCharactersOnPage();
    const embed = new EmbedBuilder()
      .setColor(accountGold.earned > 0 ? UI.colors.success : UI.colors.neutral)
      .setTitle(t("raid-status.goldView.embedTitle", lang, { accountName }))
      .setTimestamp();

    if (goldChars.length === 0) {
      embed.setDescription(t("raid-status.goldView.emptyDescription", lang, {
        cap: GOLD_RAID_CAP_PER_CHARACTER,
      }));
      return embed;
    }

    // Disjoint buckets: 💰 shows the tradeable (unbound) gold, the bound tail
    // shows the roster-bound gold; they never overlap.
    const descriptionLines = [];
    if (getAccounts().length > 1) {
      descriptionLines.push(t("raid-status.goldView.allAccounts", lang, {
        earned: formatGold(globalGold.earnedUnbound),
        total: formatGold(globalGold.totalUnbound),
        boundTail: goldBoundTail(globalGold),
      }));
    }
    descriptionLines.push(t("raid-status.goldView.accountLine", lang, {
      earned: formatGold(accountGold.earnedUnbound),
      total: formatGold(accountGold.totalUnbound),
      boundTail: goldBoundTail(accountGold),
    }));
    descriptionLines.push(t("raid-status.goldView.mainDescription", lang, {
      cap: GOLD_RAID_CAP_PER_CHARACTER,
    }));
    embed.setDescription(descriptionLines.join("\n"));

    const selectedNames = resolveGoldCharSelection();
    const fields = goldChars.map((character) => buildGoldCharacterField(character, selectedNames));
    appendCharacterFields(embed, fields);

    const footerParts = [
      t("raid-status.goldView.footerGold", lang, {
        earned: formatGold(accountGold.earnedUnbound),
        total: formatGold(accountGold.totalUnbound),
      }),
    ];
    if (accountGold.totalBound > 0) {
      footerParts.push(t("raid-status.goldView.footerBound", lang, {
        bound: `${formatGold(accountGold.earnedBound)} / ${formatGold(accountGold.totalBound)}`,
      }));
    }
    embed.setFooter({ text: [...footerParts, pageFooter()].filter(Boolean).join(" \u00B7 ") });
    return embed;
  };
}

module.exports = {
  createGoldViewEmbedBuilder,
};
