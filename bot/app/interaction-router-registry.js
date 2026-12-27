/**
 * app/interaction-router-registry.js
 * Allowlist of slash command names this bot owns + route map for
 * non-slash interactions (autocomplete, select, button). CRITICAL: any
 * new slash command must be added to RAID_COMMAND_NAMES below or the
 * router rejects it with "unknown command" - the dispatch map in
 * commands.js alone is not enough. A parity test in
 * test/interaction-router-registry.test.js asserts every registered slash
 * command appears here.
 */

"use strict";

const { createInteractionRouter } = require("../services/discord/interaction-router");
const { RAID_BOARD_MENU_ID } = require("../services/raid/channel-monitor/channel-monitor-embeds");

const RAID_COMMAND_NAMES = Object.freeze([
  "raid-add-roster",
  "raid-edit-roster",
  "raid-check",
  "raid-set",
  "raid-status",
  "raid-help",
  "raid-remove-roster",
  "raid-channel",
  "raid-auto-manage",
  "raid-announce",
  "raid-task",
  "raid-gold-earner",
  "raid-share",
  "raid-language",
  "raid-auction",
  "raid-log",
  "raid-server",
]);

/**
 * Build the interaction router for the bot's command surface. Wires
 * the slash dispatcher + per-command autocomplete handlers +
 * prefix-routed select/button handlers into a single Interaction
 * dispatcher consumed by bot.js.
 * @param {{MessageFlags: object, EmbedBuilder: Function, handlers: object, instanceIdentity?: string, log?: object, UserModel?: object}} deps - handlers must expose every method named below
 * @returns {Function} interaction dispatcher · async (interaction) => void
 */
function createRaidInteractionRouter({
  MessageFlags,
  EmbedBuilder,
  handlers,
  instanceIdentity,
  log,
  UserModel,
}) {
  return createInteractionRouter({
    MessageFlags,
    EmbedBuilder,
    instanceIdentity,
    log,
    UserModel,
    allowedCommands: RAID_COMMAND_NAMES,
    handleSlashCommand: handlers.handleRaidManagementCommand,
    autocompleteHandlers: {
      "raid-set": handlers.handleRaidSetAutocomplete,
      "raid-edit-roster": handlers.handleEditRosterAutocomplete,
      "raid-remove-roster": handlers.handleRemoveRosterAutocomplete,
      "raid-channel": handlers.handleRaidChannelAutocomplete,
      "raid-auto-manage": handlers.handleRaidAutoManageAutocomplete,
      "raid-task": handlers.handleRaidTaskAutocomplete,
      "raid-gold-earner": handlers.handleRaidGoldEarnerAutocomplete,
      "raid-server": handlers.handleRaidServerAutocomplete,
    },
    modalRoutes: [
      { prefix: "raid-log:", handle: handlers.handleRaidLogComponent },
    ],
    selectRoutes: [
      { prefix: "raid-log:", handle: handlers.handleRaidLogComponent },
      // The Local Sync roster picker on the standalone console / DM. The
      // buttons on that same card go through buttonRoutes below; a select
      // is a different interaction type and needs its own entry.
      { prefix: "local-sync:roster:", handle: handlers.handleLocalSyncRosterSelect },
      { prefix: "raid-help:select:", handle: handlers.handleRaidHelpSelect },
      { prefix: RAID_BOARD_MENU_ID, handle: handlers.handleRaidBoardSelect },
      { prefix: "raid-language:select", handle: handlers.handleRaidLanguageSelect },
      // The roster pickers' character dropdown; their Save/Cancel buttons
      // share the same handler through buttonRoutes below.
      { prefix: "add-roster:", handle: handlers.handleAddRosterButton },
      { prefix: "edit-roster:", handle: handlers.handleEditRosterButton },
    ],
    buttonRoutes: [
      { prefix: "raid-log:", handle: handlers.handleRaidLogComponent },
      { prefix: "local-sync:", handle: handlers.handleLocalSyncButton },
      { prefix: "raid-check:", handle: handlers.handleRaidCheckButton },
      { prefix: "add-roster:", handle: handlers.handleAddRosterButton },
      { prefix: "edit-roster:", handle: handlers.handleEditRosterButton },
      { prefix: "raid-task:", handle: handlers.handleRaidTaskButton },
      { prefix: "gold-earner:", handle: handlers.handleRaidGoldEarnerButton },
    ],
  });
}

module.exports = {
  RAID_COMMAND_NAMES,
  createRaidInteractionRouter,
};
