"use strict";

const { t: translate } = require("../../i18n");
const { isRetiredRaid } = require("../../../domain/raid-catalog");
const { getRaidLabel: getLocalizedRaidLabel } = require("../../../utils/raid/common/labels");

const PARSE_ERROR_HINTS = {
  "multi-gate": ({ parsed, UI, lang, t }) =>
    t("text-parser.multiGate", lang, {
      icon: UI.icons.warn,
      gates: parsed.gates.join(", "),
    }),
  "invalid-raid": ({ parsed, UI, lang, t }) =>
    t("text-parser.invalidRaid", lang, {
      icon: UI.icons.warn,
      raids: parsed.raids.map((raid) => `\`${raid}\``).join(", "),
    }),
  "raid-after-mode": ({ parsed, UI, lang, t }) =>
    t("text-parser.raidAfterMode", lang, {
      icon: UI.icons.warn,
      raids: parsed.raids.map((raid) => `\`${raid}\``).join(", "),
    }),
  "multi-difficulty": ({ parsed, UI, lang, t }) =>
    t("text-parser.multiDifficulty", lang, {
      icon: UI.icons.warn,
      difficulties: parsed.difficulties.join(", "),
    }),
  "reset-with-difficulty": ({ UI, lang, t }) =>
    t("text-parser.resetWithDifficulty", lang, { icon: UI.icons.warn }),
  "reset-with-gate": ({ UI, lang, t }) =>
    t("text-parser.resetWithGate", lang, { icon: UI.icons.warn }),
  "done-with-difficulty": ({ UI, lang, t }) =>
    t("text-parser.doneWithDifficulty", lang, { icon: UI.icons.warn }),
  "done-with-reset": ({ UI, lang, t }) =>
    t("text-parser.doneWithReset", lang, { icon: UI.icons.warn }),
};

function resolveRaidLevelResetMeta({ raidKey, RAID_REQUIREMENT_MAP, getRaidLabel }) {
  const candidates = Object.values(RAID_REQUIREMENT_MAP || {})
    .filter((meta) => meta?.raidKey === raidKey);
  const candidate = candidates.find((meta) => meta.modeKey === "normal")
    || candidates.find((meta) => meta.modeKey !== "solo")
    || candidates[0];
  if (!candidate) return null;

  return {
    ...candidate,
    label: typeof getRaidLabel === "function"
      ? getRaidLabel(raidKey)
      : candidate.label,
    // Reset is raid-level and must not be blocked by an arbitrary mode's
    // item-level threshold. applyRaidSet preserves the stored mode because a
    // reset never writes raidData.modeKey.
    minItemLevel: 0,
  };
}

function resolveDoneRaidMeta({ raidKey, raidDisplayName, RAID_REQUIREMENT_MAP, getRaidLabel }) {
  const raidMeta = resolveRaidLevelResetMeta({ raidKey, RAID_REQUIREMENT_MAP, getRaidLabel });
  if (!raidMeta) return null;
  // `done` carries no mode: applyRaidSet resolves each character's own mode
  // (useCurrentMode), and the reply relabels that mode with raidDisplayName.
  return { ...raidMeta, modeKey: null, useCurrentMode: true, raidDisplayName };
}

function expandRaidChannelEffectiveGates({ gate, raidMeta, getGatesForRaid }) {
  if (!gate) return [];
  const allGates = getGatesForRaid(raidMeta.raidKey);
  const gateIndex = allGates.indexOf(gate);
  return gateIndex >= 0 ? allGates.slice(0, gateIndex + 1) : [gate];
}

function applyParsedRaidDisplayName(raidMeta, displayName) {
  if (!raidMeta || !displayName) return raidMeta;
  const label = String(raidMeta.label || "");
  const modeKey = String(raidMeta.modeKey || "");
  const fallbackModeLabel = modeKey
    ? `${modeKey.charAt(0).toUpperCase()}${modeKey.slice(1)}`
    : "";
  return {
    ...raidMeta,
    label: /^kazeros(?:\s|$)/i.test(label)
      ? label.replace(/^kazeros/i, displayName)
      : [displayName, fallbackModeLabel].filter(Boolean).join(" "),
  };
}

/**
 * The raid meta one character's result belongs under. A `done` write reports
 * the mode it found for that character, named as the post typed the raid.
 * @param {{raidMeta: object}} group - one raid of the post
 * @param {object} result - one character's write result
 * @returns {object} raid meta with raidKey, modeKey, label and minItemLevel
 */
function resolveResultRaidMeta(group, result) {
  if (!result?.resolvedRaidMeta) return group.raidMeta;
  return applyParsedRaidDisplayName(result.resolvedRaidMeta, group.raidMeta.raidDisplayName);
}

function resolveValidatedRaidUpdates({
  raidKeys,
  resolveMeta,
  buildUpdate,
  invalidModeKey,
  UI,
  t,
  lang,
}) {
  const updates = [];
  const invalidRaidKeys = [];
  for (const raidKey of raidKeys) {
    const raidMeta = resolveMeta(raidKey);
    if (!raidMeta) {
      invalidRaidKeys.push(raidKey);
      continue;
    }
    updates.push(buildUpdate(raidKey, raidMeta));
  }
  if (invalidRaidKeys.length > 0) {
    return {
      hint: {
        action: "hint",
        content: invalidRaidKeys
          .map((raidKey) => t("text-parser.invalidCombo", lang, {
            icon: UI.icons.warn,
            raidKey,
            modeKey: invalidModeKey,
          }))
          .join("\n"),
      },
      updates: [],
    };
  }
  return { hint: null, updates };
}

function resolveParsedRaidUpdate({
  parsed,
  RAID_REQUIREMENT_MAP,
  getGatesForRaid,
  getRaidLabel,
  UI,
  lang,
  t = translate,
}) {
  if (!parsed) return { action: "ignore" };

  const parseErrorHint = PARSE_ERROR_HINTS[parsed.error];
  if (parseErrorHint) {
    return {
      action: "hint",
      content: parseErrorHint({ parsed, UI, lang, t }),
    };
  }

  const { modeKey, charNames, gate, action } = parsed;
  const raidDisplayNames = parsed.raidDisplayNames || {};
  const raidKeys = [...new Set(
    (Array.isArray(parsed.raidKeys) ? parsed.raidKeys : [parsed.raidKey]).filter(Boolean)
  )];
  if (!Array.isArray(charNames) || charNames.length === 0) {
    return { action: "ignore" };
  }
  if (raidKeys.length === 0) return { action: "ignore" };

  const retiredRaidKeys = raidKeys.filter((raidKey) => isRetiredRaid(raidKey));
  if (retiredRaidKeys.length > 0) {
    const raids = retiredRaidKeys
      .map((raidKey) => `**${getLocalizedRaidLabel(raidKey, lang)}**`)
      .join(", ");
    return {
      action: "hint",
      content: t("text-parser.retiredRaid", lang, {
        icon: UI.icons.warn,
        raids,
      }),
    };
  }

  if (action === "reset") {
    const { hint, updates } = resolveValidatedRaidUpdates({
      raidKeys,
      resolveMeta: (raidKey) => resolveRaidLevelResetMeta({
        raidKey,
        RAID_REQUIREMENT_MAP,
        getRaidLabel,
      }),
      buildUpdate: (raidKey, raidMeta) => ({
        raidMeta: applyParsedRaidDisplayName(raidMeta, raidDisplayNames[raidKey]),
        statusType: "reset",
        effectiveGates: [],
      }),
      invalidModeKey: "reset",
      UI,
      t,
      lang,
    });
    if (hint) return hint;
    return {
      action: "update",
      updates,
      charNames,
      ...updates[0],
    };
  }

  const { hint, updates } = resolveValidatedRaidUpdates({
    raidKeys,
    resolveMeta: (raidKey) => (
      action === "done"
        ? resolveDoneRaidMeta({
            raidKey,
            raidDisplayName: raidDisplayNames[raidKey],
            RAID_REQUIREMENT_MAP,
            getRaidLabel,
          })
        : RAID_REQUIREMENT_MAP[`${raidKey}_${modeKey}`]
    ),
    buildUpdate: (raidKey, raidMeta) => ({
      raidMeta: applyParsedRaidDisplayName(raidMeta, raidDisplayNames[raidKey]),
    }),
    invalidModeKey: modeKey || action,
    UI,
    t,
    lang,
  });
  if (hint) return hint;

  if (gate) {
    const invalidGateUpdates = updates.filter(
      ({ raidMeta }) => !getGatesForRaid(raidMeta.raidKey).includes(gate)
    );
    if (invalidGateUpdates.length > 0) {
      return {
        action: "hint",
        content: invalidGateUpdates
          .map(({ raidMeta }) => t("text-parser.invalidGate", lang, {
            icon: UI.icons.warn,
            gate,
            raidLabel: raidMeta.label,
            validGates: getGatesForRaid(raidMeta.raidKey)
              .map((g) => `\`${g}\``)
              .join(", "),
          }))
          .join("\n"),
      };
    }
  }

  for (const update of updates) {
    update.statusType = gate ? "process" : "complete";
    update.effectiveGates = expandRaidChannelEffectiveGates({
      gate,
      raidMeta: update.raidMeta,
      getGatesForRaid,
    });
  }

  return {
    action: "update",
    updates,
    charNames,
    ...updates[0],
  };
}

module.exports = {
  resolveParsedRaidUpdate,
  resolveResultRaidMeta,
};
