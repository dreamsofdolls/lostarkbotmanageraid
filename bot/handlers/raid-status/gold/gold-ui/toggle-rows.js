"use strict";

const { createHash } = require("node:crypto");
const {
  GOLD_EARNER_CAP_PER_ACCOUNT,
  GOLD_RAID_CAP_PER_CHARACTER,
  summarizeCharacterGold,
} = require("../../../../utils/raid/common/character");
const { parseCustomEmoji } = require("../../../../utils/discord/emoji");
const {
  getRaidLabel,
  getRaidSpecificModeLabel,
} = require("../../../../utils/raid/common/labels");
const {
  GOLD_RECEIVE_ICON,
  RAID_HIDDEN_ICON,
  RAID_SHOWN_ICON,
  localizedRaidLabel,
  rawGoldTotal,
} = require("../gold-formatting");
const { sameCharacterName } = require("../../state/character-filter");
const { GOLD_RECEIVE_AUTO, RAID_VISIBILITY_HIDE_ALL } = require("../gold-actions");
const {
  DISCORD_SELECT_OPTION_CAP,
  computeBulkGoldModeOptions,
  computeGoldModeOptions,
  computeGoldReceiveOptions,
  computeRaidVisibilityOptions,
} = require("./options");

const GOLD_AUTO_EMOJI = "\u{1F504}";

const MODE_DIRECTION_EMOJI = Object.freeze({
  cancel: "↩️",
  down: "⬇️",
  side: "↔️",
  up: "⬆️",
});

// First match wins: a manual choice outranks the auto outcome it overrides.
// The lock only marks roster-bound gold, as in the embed, so a raid excluded
// by hand reads as not receiving rather than locked. Beside the amount the lock
// needs no words.
const GOLD_STATUS_RULES = Object.freeze([
  { when: (raid) => raid.goldOverride === "include", icon: "receive", key: "toggleManualOn" },
  { when: (raid) => raid.goldDisabled, icon: "pending", key: "toggleManualOff" },
  { when: (raid) => raid.goldExcludedReason === "bound", icon: "lock" },
  { when: (raid) => raid.goldReceives, icon: "receive", key: "toggleAutoReceiving" },
  { when: () => true, icon: "pending", key: "toggleOutsideCap" },
]);

function toOptionEmoji(icon) {
  return parseCustomEmoji(icon) || { name: icon };
}

/**
 * Builders for the gold view's selects (characters, gold set, difficulty,
 * gold earners and raid visibility) and its buttons. All read selection state
 * from filterState at build time.
 * @param {object} deps - discord.js builders, UI, label/format helpers, lang,
 *   t, getRaidsFor, getCharacterName, getCurrentPage, getGoldSubView and
 *   filterState (createGoldFilterState)
 * @returns {object}
 */
function createGoldToggleRows({
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  UI,
  getClassEmoji,
  getCharacterName,
  truncateText,
  formatGold,
  getRaidsFor,
  getCurrentPage,
  getGoldSubView = () => "gold",
  lang,
  t,
  filterState,
}) {
  const {
    earnerChoicesOnPage,
    goldCharactersOnPage,
    resolveGoldCharSelection,
    selectedGoldCharacters,
    visibilityCharactersOnPage,
    resolveVisibilityCharSelection,
    selectedVisibilityCharacters,
  } = filterState;

  const GOLD_STATUS_ICONS = {
    receive: GOLD_RECEIVE_ICON,
    lock: UI.icons.lock,
    pending: UI.icons.pending,
  };

  function toCharacterEntries(characters) {
    return characters.map((character) => ({
      name: getCharacterName(character),
      itemLevel: Number(character.itemLevel) || 0,
      raids: getRaidsFor(character),
    }));
  }

  function selectedEntries() {
    return toCharacterEntries(selectedGoldCharacters());
  }

  function selectedVisibilityEntries() {
    return toCharacterEntries(selectedVisibilityCharacters());
  }

  function selectMenu({ customId, placeholder, disabled, options, minValues = 1, maxValues }) {
    return new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setPlaceholder(truncateText(placeholder, 150))
        .setDisabled(disabled)
        .setMinValues(minValues)
        .setMaxValues(maxValues)
        .addOptions(options)
    );
  }

  function buildEmptyGoldRow({ customId, placeholder }) {
    return new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setPlaceholder(placeholder)
        .setDisabled(true)
        .addOptions([{ label: "(empty)", value: "noop" }])
    );
  }

  function buildCharacterSelectRow({
    candidates,
    selected,
    describeCharacter,
    customId,
    placeholder,
    disabled,
    minValues,
    maxValues = DISCORD_SELECT_OPTION_CAP,
  }) {
    const capped = candidates.slice(0, DISCORD_SELECT_OPTION_CAP);
    if (capped.length === 0) return null;
    const options = capped.map((character) => {
      const name = getCharacterName(character);
      // A closed multi-select shows every picked label, so the label is the
      // name alone and the picks sit side by side; stats show in the
      // description once it opens.
      const option = {
        label: truncateText(name, 100),
        description: truncateText(describeCharacter(character), 100),
        value: name.slice(0, 100),
        default: selected.some((selectedName) => sameCharacterName(selectedName, name)),
      };
      const classEmojiObj = parseCustomEmoji(getClassEmoji(character.class || character.className));
      if (classEmojiObj) option.emoji = classEmojiObj;
      return option;
    });
    return selectMenu({
      customId,
      placeholder,
      disabled,
      options,
      minValues,
      maxValues: Math.min(maxValues, options.length),
    });
  }

  function buildGoldCharsRow(disabled) {
    return buildCharacterSelectRow({
      candidates: goldCharactersOnPage(),
      selected: resolveGoldCharSelection(),
      describeCharacter: (character) => {
        const totals = summarizeCharacterGold(getRaidsFor(character));
        return `${Number(character.itemLevel) || 0} · ${formatGold(totals.earned)}/${formatGold(totals.total)}`;
      },
      customId: "status-gold:chars",
      placeholder: t("raid-status.goldView.charsPlaceholder", lang),
      disabled,
    });
  }

  function singleReceiveOption(option) {
    const rule = GOLD_STATUS_RULES.find((candidate) => candidate.when(option.raid));
    const status = rule.key && t(`raid-status.goldView.${rule.key}`, lang, {
      rank: option.raid.goldSlotRank || "?",
    });
    const gold = formatGold(rawGoldTotal(option.raid));
    return {
      emoji: toOptionEmoji(GOLD_STATUS_ICONS[rule.icon]),
      label: truncateText(localizedRaidLabel(option.raid, lang), 100),
      description: truncateText(status ? `${status} · ${gold}` : gold, 100),
      value: option.value,
      default: option.default,
    };
  }

  function bulkReceiveOption(option) {
    const hasTail = option.has < option.total
      ? t("raid-status.goldView.receiveOptionHasTail", lang, { has: option.has, total: option.total })
      : "";
    // Auto slots skip a 100% bound raid, so say why it reads 0/n.
    const boundTail = option.bound ? t("raid-status.goldView.receiveOptionBoundTail", lang) : "";
    return {
      emoji: { name: option.receiving === option.total ? GOLD_RECEIVE_ICON : UI.icons.pending },
      label: truncateText(getRaidLabel(option.raidKey, lang) || option.raidKey, 100),
      description: truncateText(
        `${t("raid-status.goldView.receiveOptionMany", lang, { receiving: option.receiving, total: option.total })}${boundTail}${hasTail}`,
        100
      ),
      value: option.value,
      default: option.default,
    };
  }

  function autoReceiveOption(total) {
    return {
      emoji: { name: GOLD_AUTO_EMOJI },
      label: t("raid-status.goldView.receiveAutoLabel", lang),
      description: truncateText(total === 1
        ? t("raid-status.goldView.receiveAutoDescOne", lang, { cap: GOLD_RAID_CAP_PER_CHARACTER })
        : t("raid-status.goldView.receiveAutoDescMany", lang, { n: total }), 100),
      value: GOLD_RECEIVE_AUTO,
      default: false,
    };
  }

  function buildGoldReceiveRow(disabled) {
    const entries = selectedEntries();
    if (entries.length === 0) {
      return buildEmptyGoldRow({
        customId: "status-gold:receive",
        placeholder: t("raid-status.goldView.noGoldPlaceholder", lang),
      });
    }
    const single = entries.length === 1;
    const formatRaid = single ? singleReceiveOption : bulkReceiveOption;
    const options = computeGoldReceiveOptions(entries).map((option) => (
      option.isAuto ? autoReceiveOption(entries.length) : formatRaid(option)
    ));
    const placeholder = single
      ? t("raid-status.goldView.receivePlaceholderOne", lang, {
        name: entries[0].name,
        cap: GOLD_RAID_CAP_PER_CHARACTER,
      })
      : t("raid-status.goldView.receivePlaceholderMany", lang, {
        n: entries.length,
        cap: GOLD_RAID_CAP_PER_CHARACTER,
      });
    return selectMenu({
      customId: "status-gold:receive",
      placeholder,
      disabled,
      options,
      maxValues: Math.min(GOLD_RAID_CAP_PER_CHARACTER, options.length),
    });
  }

  function singleModeOption(option) {
    const raidLabel = getRaidLabel(option.raidKey, lang) || option.raidLabel;
    const targetLabel = getRaidSpecificModeLabel(option.raidKey, option.modeKey, lang)
      || option.modeLabel;
    // Directional emoji is the fast visual scan (up = harder, down = easier,
    // back = cancel a queued change); the grey description line carries the
    // current->target transition, timing, and gold so the bold label stays a
    // clean "Raid -> Mode".
    const emoji = MODE_DIRECTION_EMOJI[option.direction] || MODE_DIRECTION_EMOJI.cancel;
    const currentLabel = getRaidSpecificModeLabel(option.raidKey, option.currentModeKey, lang)
      || option.currentModeLabel;
    const timing = option.deferred
      ? t("raid-status.goldView.modeTimingReset", lang)
      : t("raid-status.goldView.modeTimingNow", lang);
    const description = option.isCancel
      ? t("raid-status.goldView.modeCancelDesc", lang)
      : t("raid-status.goldView.modeOptionDesc", lang, {
        current: currentLabel,
        target: targetLabel,
        timing,
        gold: formatGold(option.goldTotal),
      });
    return {
      emoji: { name: emoji },
      label: truncateText(`${raidLabel} → ${targetLabel}`, 100),
      description: truncateText(description, 100),
      value: option.value,
    };
  }

  function bulkModeOption(option) {
    const raidLabel = getRaidLabel(option.raidKey, lang) || option.raidKey;
    if (option.isCancel) {
      return {
        emoji: { name: MODE_DIRECTION_EMOJI.cancel },
        label: truncateText(t("raid-status.goldView.modeCancelLabel", lang, { raid: raidLabel }), 100),
        description: truncateText(t("raid-status.goldView.modeCancelDescMany", lang, { n: option.pending }), 100),
        value: option.value,
      };
    }
    const targetLabel = getRaidSpecificModeLabel(option.raidKey, option.modeKey, lang) || option.modeKey;
    const deferTail = option.deferred > 0
      ? t("raid-status.goldView.modeOptionDeferTail", lang, { n: option.deferred })
      : "";
    return {
      emoji: { name: MODE_DIRECTION_EMOJI[option.direction] || MODE_DIRECTION_EMOJI.up },
      label: truncateText(`${raidLabel} → ${targetLabel}`, 100),
      description: truncateText(`${t("raid-status.goldView.modeOptionDescMany", lang, {
        ilvl: option.minItemLevel,
        eligible: option.eligible,
        total: option.total,
      })}${deferTail}`, 100),
      value: option.value,
    };
  }

  function buildGoldModeRow(disabled) {
    const entries = selectedEntries();
    if (entries.length === 0) return null;
    const single = entries.length === 1;
    const options = single
      ? computeGoldModeOptions(entries[0].raids, entries[0].itemLevel)
        .slice(0, DISCORD_SELECT_OPTION_CAP)
        .map(singleModeOption)
      : computeBulkGoldModeOptions(entries).map(bulkModeOption);
    if (options.length === 0) return null;
    const placeholder = single
      ? t("raid-status.goldView.modePlaceholder", lang, { name: entries[0].name })
      : t("raid-status.goldView.modePlaceholderMany", lang, { n: entries.length });
    return selectMenu({
      customId: "status-gold:mode",
      placeholder,
      disabled,
      options,
      maxValues: options.length,
    });
  }

  // Returns the selected characters to Artist's automatic gold, like the
  // dropdown's auto option; none is built while nothing is selected.
  function buildGoldResetButton(disabled) {
    if (selectedEntries().length === 0) return null;
    return new ButtonBuilder()
      .setCustomId("status-gold:reset")
      .setLabel(t("raid-status.goldView.resetButton", lang))
      .setEmoji(GOLD_AUTO_EMOJI)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  // Opens the raid visibility page; on any other page it leads back.
  function buildGoldSubViewButton(disabled) {
    const onGoldPage = getGoldSubView() === "gold";
    return new ButtonBuilder()
      .setCustomId("status-gold:subview")
      .setLabel(t(
        onGoldPage
          ? "raid-status.goldView.subViewVisibilityButton"
          : "raid-status.goldView.subViewGoldButton",
        lang
      ))
      .setEmoji(onGoldPage ? "⚙️" : GOLD_RECEIVE_ICON)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  function buildGoldEarnersButton(disabled) {
    return new ButtonBuilder()
      .setCustomId("status-gold:earners")
      .setLabel(t("raid-status.goldView.earnersButton", lang))
      .setEmoji(GOLD_RECEIVE_ICON)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  /**
   * The gold-earner menu of this page. Its id carries a stamp of the page and
   * of who earns gold on it: a pick says only who is ticked, so it can be read
   * against no other list than the one it was made on.
   * @returns {{customId: string, choices: Array<{character: object, name: string, earning: boolean}>}}
   */
  function goldEarnerMenu() {
    const choices = earnerChoicesOnPage();
    const list = choices.map(({ name, earning }) => `${name}:${earning}`).sort();
    const stamp = createHash("sha256").update(JSON.stringify([getCurrentPage(), list])).digest("hex").slice(0, 16);
    return { customId: `status-gold:earner-pick:${stamp}`, choices };
  }

  // The earners stand ticked and Discord itself stops a seventh tick.
  function buildGoldEarnersRow(disabled) {
    const { customId, choices } = goldEarnerMenu();
    return buildCharacterSelectRow({
      candidates: choices.map(({ character }) => character),
      selected: choices.filter(({ earning }) => earning).map(({ name }) => name),
      describeCharacter: (character) => String(Number(character.itemLevel) || 0),
      customId,
      placeholder: t("raid-status.goldView.earnersPlaceholder", lang, { cap: GOLD_EARNER_CAP_PER_ACCOUNT }),
      disabled,
      minValues: 0,
      maxValues: GOLD_EARNER_CAP_PER_ACCOUNT,
    });
  }

  function buildVisibilityCharsRow(disabled) {
    return buildCharacterSelectRow({
      candidates: visibilityCharactersOnPage(),
      selected: resolveVisibilityCharSelection(),
      describeCharacter: (character) => {
        const raids = getRaidsFor(character);
        const visible = raids.filter((raid) => !raid.hidden).length;
        return t("raid-status.goldView.visibilityCharDesc", lang, {
          ilvl: Number(character.itemLevel) || 0,
          visible,
          total: raids.length,
        });
      },
      customId: "status-gold:visibility-chars",
      placeholder: t("raid-status.goldView.visibilityCharsPlaceholder", lang),
      disabled,
    });
  }

  // Follows the tick, so the menu mirrors the card: a ticked raid stays shown
  // on save, an unticked one is hidden.
  function visibilityOptionEmoji(option) {
    return { name: option.default ? RAID_SHOWN_ICON : RAID_HIDDEN_ICON };
  }

  function singleVisibilityOption(option) {
    const hidden = option.raid?.hidden === true;
    return {
      emoji: visibilityOptionEmoji(option),
      label: truncateText(localizedRaidLabel(option.raid, lang), 100),
      description: truncateText(
        t(hidden ? "raid-status.goldView.toggleHidden" : "raid-status.goldView.toggleVisible", lang),
        100
      ),
      value: option.value,
      default: option.default,
    };
  }

  function bulkVisibilityOption(option) {
    const hasTail = option.has < option.total
      ? t("raid-status.goldView.receiveOptionHasTail", lang, { has: option.has, total: option.total })
      : "";
    return {
      emoji: visibilityOptionEmoji(option),
      label: truncateText(getRaidLabel(option.raidKey, lang) || option.raidKey, 100),
      description: truncateText(
        `${t("raid-status.goldView.visibilityOptionMany", lang, { visible: option.visible, total: option.has })}${hasTail}`,
        100
      ),
      value: option.value,
      default: option.default,
    };
  }

  function hideAllVisibilityOption(total) {
    return {
      emoji: { name: RAID_HIDDEN_ICON },
      label: truncateText(t("raid-status.goldView.visibilityHideAllOptionLabel", lang), 100),
      description: truncateText(
        total === 1
          ? t("raid-status.goldView.visibilityHideAllOptionDescOne", lang)
          : t("raid-status.goldView.visibilityHideAllOptionDescMany", lang, { n: total }),
        100
      ),
      value: RAID_VISIBILITY_HIDE_ALL,
      default: false,
    };
  }

  function buildVisibilityRaidsRow(disabled) {
    const entries = selectedVisibilityEntries();
    if (entries.length === 0) {
      return buildEmptyGoldRow({
        customId: "status-gold:visibility",
        placeholder: t("raid-status.goldView.noEligibleCharsPlaceholder", lang),
      });
    }
    const single = entries.length === 1;
    const formatOption = single ? singleVisibilityOption : bulkVisibilityOption;
    const raidOptions = computeRaidVisibilityOptions(entries).map(formatOption);
    if (raidOptions.length === 0) {
      return buildEmptyGoldRow({
        customId: "status-gold:visibility",
        placeholder: t("raid-status.goldView.noEligibleCharsPlaceholder", lang),
      });
    }
    const options = [...raidOptions, hideAllVisibilityOption(entries.length)];
    const placeholder = single
      ? t("raid-status.goldView.visibilityPlaceholderOne", lang, { name: entries[0].name })
      : t("raid-status.goldView.visibilityPlaceholderMany", lang, { n: entries.length });
    return selectMenu({
      customId: "status-gold:visibility",
      placeholder,
      disabled,
      options,
      minValues: 0,
      maxValues: options.length,
    });
  }

  function buildVisibilityHideAllButton(disabled) {
    if (selectedVisibilityEntries().length === 0) return null;
    return new ButtonBuilder()
      .setCustomId("status-gold:visibility-hide-all")
      .setLabel(t("raid-status.goldView.visibilityHideAllButton", lang))
      .setEmoji(RAID_HIDDEN_ICON)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  function buildVisibilityResetButton(disabled) {
    if (selectedVisibilityEntries().length === 0) return null;
    return new ButtonBuilder()
      .setCustomId("status-gold:visibility-reset")
      .setLabel(t("raid-status.goldView.visibilityResetButton", lang))
      .setEmoji(GOLD_AUTO_EMOJI)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  return {
    buildGoldCharsRow,
    buildGoldEarnersButton,
    buildGoldEarnersRow,
    buildGoldModeRow,
    buildGoldReceiveRow,
    buildGoldResetButton,
    buildGoldSubViewButton,
    buildVisibilityCharsRow,
    buildVisibilityHideAllButton,
    buildVisibilityRaidsRow,
    buildVisibilityResetButton,
    goldEarnerMenu,
    selectedEntries,
    selectedVisibilityEntries,
  };
}

module.exports = {
  createGoldToggleRows,
};
