/**
 * models/pendingMessageDelete.js
 * Persists scheduled auto-deletes for temporary channel announcements
 * (Chaos Gate / Field Boss reminders, maintenance notices, cleanup notices,
 * weekly reset announcements) so bot restarts or Railway deploys never strand
 * expiring messages in Discord.
 */

"use strict";

const mongoose = require("mongoose");

const pendingMessageDeleteSchema = new mongoose.Schema(
  {
    messageId: { type: String, required: true, unique: true },
    channelId: { type: String, required: true },
    guildId: { type: String, default: null },
    deleteAt: { type: Date, required: true, index: true },
    logTag: { type: String, default: "announcement" },
    // Safety-net TTL so orphaned rows from permanently vanished guilds/channels
    // never accumulate forever.
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  {
    timestamps: true,
  }
);

const PendingMessageDelete = mongoose.model(
  "PendingMessageDelete",
  pendingMessageDeleteSchema
);

module.exports = PendingMessageDelete;
