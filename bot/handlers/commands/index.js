"use strict";

const {
  createAddRosterCommandDefinition,
  createEditRosterCommandDefinition,
  createRaidGoldEarnerCommandDefinition,
  createRemoveRosterCommandDefinition,
} = require("./roster");
const {
  createRaidCheckCommandDefinition,
  createRaidSetCommandDefinition,
  createStatusCommandDefinition,
} = require("./progress");
const {
  createRaidHelpCommandDefinition,
  createRaidLanguageCommandDefinition,
  createRaidShareCommandDefinition,
  createRaidAuctionCommandDefinition,
} = require("./social");
const {
  createRaidChannelCommandDefinition,
  createRaidAutoManageCommandDefinition,
  createRaidAnnounceCommandDefinition,
  createRaidServerCommandDefinition,
} = require("./admin");
const { createRaidLogCommandDefinition } = require("./public-log");

function createRaidCommandDefinitions({
  announcementTypeKeys,
  announcementTypeEntry,
}) {
  return [
    createAddRosterCommandDefinition(),
    createEditRosterCommandDefinition(),
    createRaidCheckCommandDefinition(),
    createRaidSetCommandDefinition(),
    createStatusCommandDefinition(),
    createRaidHelpCommandDefinition(),
    createRaidGoldEarnerCommandDefinition(),
    createRemoveRosterCommandDefinition(),
    createRaidChannelCommandDefinition(),
    createRaidAutoManageCommandDefinition(),
    createRaidAnnounceCommandDefinition({
      announcementTypeKeys,
      announcementTypeEntry,
    }),
    createRaidShareCommandDefinition(),
    createRaidLanguageCommandDefinition(),
    createRaidAuctionCommandDefinition(),
    createRaidLogCommandDefinition(),
    createRaidServerCommandDefinition(),
  ];
}

module.exports = {
  createRaidCommandDefinitions,
};
