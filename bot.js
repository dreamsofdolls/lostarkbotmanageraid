require("dotenv").config();

// TLS validation guard. NODE_TLS_REJECT_UNAUTHORIZED=0 disables Node's
// HTTPS certificate verification globally and exposes every outbound TLS
// call (Discord gateway/REST, MongoDB Atlas, lostark.bible) to MITM. The
// bot has no legitimate use case for it: every upstream serves a valid
// public cert. Refuse to start so the operator notices in deploy logs
// rather than running silently insecure for weeks.
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
  console.error(
    "[security] NODE_TLS_REJECT_UNAUTHORIZED=0 detected in environment. " +
      "This disables TLS certificate validation for ALL outbound HTTPS " +
      "(Discord, MongoDB, lostark.bible) and is a MITM hazard. Remove it " +
      "from your shell / Railway env vars before starting the bot."
  );
  process.exit(1);
}

const {
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  Events,
  MessageFlags,
} = require("discord.js");
const { connectDB, disconnectDB } = require("./bot/db");
const raidCommands = require("./bot/commands");
const {
  commands,
  handleRaidChannelMessage,
  applyLocalSyncPreviewJob,
  loadMonitorChannelCache,
  getCachedMonitorChannelId,
  startRaidChannelScheduler,
  startAutoManageDailyScheduler,
  startMaintenanceScheduler,
  startWorldEventReminderScheduler,
  startPendingMessageDeleteScheduler,
  scheduleMessageDelete,
  startSideTaskResetScheduler,
} = raidCommands;
const User = require("./bot/models/user");
const GuildConfig = require("./bot/models/guildConfig");
const { startWeeklyResetJob } = require("./bot/services/raid/schedulers/weekly-reset");
const { bootstrapClassEmoji, bootstrapArtistEmoji, bootstrapRaidLogEmoji } = require("./bot/services/discord/emoji-bootstrap");
const { registerSlashCommandsOnBoot } = require("./bot/app/slash-command-registration");
const { startLocalSyncWebCompanion } = require("./bot/app/local-sync-web");
const {
  createProcessTerminator,
  installProcessLifecycle,
} = require("./bot/app/process-lifecycle");
const {
  installDiscordGatewayDiagnostics,
  startDiscordLogin,
} = require("./bot/app/discord-startup");
const { createRaidInteractionRouter } = require("./bot/app/interaction-router-registry");
const { createDiscordRestAgent } = require("./bot/app/discord-rest-agent");
const {
  createArtistPingResponder,
} = require("./bot/services/raid/artist-ping/ping-responder");
const {
  isClaimedByRaidParser,
} = require("./bot/services/raid/artist-ping/ping-classify");
const {
  parseRaidMessage,
} = require("./bot/services/raid/channel-monitor/channel-monitor-parser");
const { getUserLanguage, getGuildLanguage } = require("./bot/services/i18n");
const {
  buildRuntimeInstanceIdentity,
} = require("./bot/services/instance-identity");

const { DISCORD_TOKEN, GUILD_ID } = process.env;

// Deploy gate for the text-monitor feature. `MessageContent` is a privileged
// intent - if it's not enabled in the Discord Developer Portal, Discord
// rejects the login and the bot process exits. Setting TEXT_MONITOR_ENABLED=false
// lets a deployment run slash-command-only without the privileged intent.
const TEXT_MONITOR_ENABLED = process.env.TEXT_MONITOR_ENABLED !== "false";

if (!DISCORD_TOKEN) {
  console.error("Missing DISCORD_TOKEN in .env");
  process.exit(1);
}

async function startBot() {
  const runtimeInstanceIdentity = buildRuntimeInstanceIdentity();
  console.log(`[bot] runtime ${runtimeInstanceIdentity}`);
  await connectDB();

  // Warm the monitor channel cache BEFORE Discord login. The cache is pure
  // DB data - no client dependency - and loading it inside `ClientReady`
  // creates a race: `MessageCreate` fires on the first message after login,
  // potentially before the ready handler finishes, and an empty cache on
  // the hot path drops that message as "no monitor configured."
  //
  // Load regardless of TEXT_MONITOR_ENABLED - even when the monitor is
  // deploy-disabled, /raid-channel config action:show needs to reflect any
  // persisted raidChannelId so admins see stale config clearly instead of
  // an empty-looking cache that masquerades as "chưa config channel nào".
  await loadMonitorChannelCache();

  const intents = [GatewayIntentBits.Guilds];
  if (TEXT_MONITOR_ENABLED) {
    // GuildMessages + MessageContent power the raid-channel text monitor.
    // MessageContent is a privileged intent - it must be enabled in the
    // Discord Developer Portal (Bot → Privileged Gateway Intents) or the
    // login will fail with "Used disallowed intents".
    intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  } else {
    console.log("[bot] TEXT_MONITOR_ENABLED=false - skipping MessageContent intent and MessageCreate listener.");
  }

  const client = new Client({ intents, rest: { agent: createDiscordRestAgent() } });

  let localSyncWeb = null;
  const terminate = createProcessTerminator({
    client,
    getLocalSyncWeb: () => localSyncWeb,
    disconnect: disconnectDB,
  });
  installProcessLifecycle({ terminate });
  installDiscordGatewayDiagnostics(client);

  localSyncWeb = startLocalSyncWebCompanion({
    rootDir: __dirname,
    User,
    applyPreviewJob: applyLocalSyncPreviewJob,
  });

  async function handleClientReady(readyClient) {
    console.log(`Logged in as ${readyClient.user.tag}`);
    await registerSlashCommandsOnBoot({
      client: readyClient,
      commands,
      guildId: GUILD_ID,
      token: DISCORD_TOKEN,
    });
    // Idempotent: lists existing application emoji, uploads only PNGs
    // that aren't already there. After the first deploy uploads the full
    // set, subsequent restarts are just one GET + skip (~500ms). Failure
    // is logged + swallowed - bot keeps running with whatever subset of
    // CLASS_EMOJI_MAP got populated; getClassEmoji falls back to empty
    // string for the rest so char fields just render without icons.
    bootstrapClassEmoji(readyClient).catch((err) =>
      console.warn("[bot] class-emoji bootstrap rejected (non-fatal):", err?.message || err)
    );
    // Bot expression emoji from assets/artist-icons use the same content-hash
    // pattern as class emoji, with a separate folder and lookup map. They are
    // used by pinned welcome embeds and other public bot messages. Bootstrap
    // failures are non-fatal because getArtistEmoji returns an empty string
    // for unmapped entries.
    bootstrapArtistEmoji(readyClient).catch((err) =>
      console.warn("[bot] artist-emoji bootstrap rejected (non-fatal):", err?.message || err)
    );
    // /raid-log icons; until they are uploaded a score shows its tier's dot.
    bootstrapRaidLogEmoji(readyClient).catch((err) =>
      console.warn("[bot] raid-log-emoji bootstrap rejected (non-fatal):", err?.message || err)
    );
    // Daily auto-cleanup scheduler for raid monitor channels. Runs always -
    // per-guild `autoCleanupEnabled` flag gates whether a given guild
    // actually does anything. Independent of TEXT_MONITOR_ENABLED so
    // admins can schedule cleanups even when the text monitor is off.
    startRaidChannelScheduler(readyClient);
    // Weekly raid reset: must run inside ClientReady (not earlier at
    // connectDB time) because the tick posts per-guild announcements via
    // the Discord client. Catch-up ticks dedup per guild via
    // `lastWeeklyAnnouncementKey` so a bot restart inside the same ISO
    // week won't re-announce.
    startWeeklyResetJob(readyClient, {
      scheduleMessageDeleteFn: scheduleMessageDelete,
    });
    // Daily backfill for every /raid-auto-manage opted-in user. Each tick the
    // worker drains a fair batch (AUTO_MANAGE_DAILY_TICK_MS and
    // AUTO_MANAGE_DAILY_BATCH_SIZE) and retries transient Bible failures
    // behind a short DB lease; /raid-status activity is telemetry, not a
    // completion gate.
    // Killswitch: AUTO_MANAGE_DAILY_DISABLED=true env var skips every tick
    // if bible starts blocking and ops need to back off without a redeploy.
    // Accepts client ref so the tick can post daily roster sync announcements
    // when configured.
    startAutoManageDailyScheduler(readyClient);
    // Maintenance reminder scheduler. 1-min tick, fixed fire schedule before
    // the weekly maintenance start, which follows Pacific time
    // (MAINTENANCE_TIME_ZONE in utils/raid/schedule/maintenance.js) - 7 fire points total
    // (T-3h/2h/1h early reminders + T-15m/10m/5m/1m countdown). Per-guild
    // gating via /raid-announce type:maintenance-early|countdown action:on/off.
    // Non-Wednesday ticks exit before any database query, keeping the
    // continuous scheduler overhead negligible.
    startMaintenanceScheduler(readyClient);
    // Opt-in Chaos Gate / Field Boss reminder. The one-minute worker exits
    // before querying Mongo unless the clock is inside the lead window before
    // a spawn (WORLD_EVENT_REMINDER_LEAD_MS).
    // Sunday overlaps are combined into one post and atomically deduped per
    // guild/spawn via lastWorldEventReminderKey.
    startWorldEventReminderScheduler(readyClient);
    // Restart-durable auto-delete sweeper for temporary channel announcements
    // (Chaos Gate / Field Boss reminders, maintenance notices, cleanup notices,
    // weekly reset notices). Runs on boot and every minute so messages posted
    // before a restart still disappear on schedule.
    startPendingMessageDeleteScheduler(readyClient);
    // Side-task reset scheduler. 30-min tick, bulk updateMany. Resets
    // per-character side tasks once their cycle boundary passes (daily
    // 10:00 UTC = 17:00 VN, weekly Wed 10:00 UTC = 17:00 VN). Independent
    // of AUTO_MANAGE_DAILY_DISABLED so player-tracked chores do not remain
    // completed beyond their scheduled reset when Bible sync is off.
    startSideTaskResetScheduler();
  }

  client.once(Events.ClientReady, (readyClient) => {
    void handleClientReady(readyClient).catch((error) => terminate({
      label: "Ready bootstrap failed",
      error,
      exitCode: 1,
    }));
  });

  if (TEXT_MONITOR_ENABLED) {
    // Both handlers hang off the same listener because both need
    // MessageContent, which is only requested under this flag. The monitor
    // filters itself down to the configured raid channel; the ping responder
    // deliberately does not, so tagging Artist works anywhere she can read.
    const artistPing = createArtistPingResponder();

    client.on(Events.MessageCreate, async (message) => {
      try {
        await handleRaidChannelMessage(message);
      } catch (error) {
        console.error("[bot] raid-channel message handler error:", error);
      }

      try {
        if (message.author?.bot) return;
        // mentions.users, not mentions.has: an @everyone sweep must not read
        // as someone talking to Artist.
        if (!message.mentions?.users?.has(client.user.id)) return;

        // The parser owns raid updates; a clear that happens to tag Artist
        // must be recorded, not chatted at. A parse error is only answered
        // (with a hint) in the monitored raid channel, the same check
        // handleRaidChannelMessage applies above.
        const parsesAsRaidCommand = isClaimedByRaidParser({
          parsed: parseRaidMessage(message.content),
          inRaidChannel: getCachedMonitorChannelId(message.guildId) === message.channelId,
        });
        if (parsesAsRaidCommand) return;

        // Her sleep window follows the guild's clock, like her bedtime posts.
        const [lang, guildLang] = await Promise.all([
          getUserLanguage(message.author.id, { UserModel: User }),
          getGuildLanguage(message.guildId, { GuildConfigModel: GuildConfig }),
        ]);
        const reply = artistPing.buildPingReply({
          content: message.content,
          userId: message.author.id,
          mentionsArtist: true,
          parsesAsRaidCommand,
          lang,
          guildLang,
        });
        if (reply) await message.reply({ content: reply });
      } catch (error) {
        // Chatter is never worth breaking the raid flow over.
        console.warn("[bot] artist ping reply failed:", error?.message || error);
      }
    });
  }

  // Routing registry lives under bot/app so the entrypoint stays focused
  // on lifecycle and startup wiring.
  const router = createRaidInteractionRouter({
    MessageFlags,
    EmbedBuilder,
    instanceIdentity: runtimeInstanceIdentity,
    // Read for the language of the failure card.
    UserModel: User,
    // Pass the command facade directly so newly exported interaction
    // handlers cannot be forgotten in a second hand-maintained list.
    handlers: raidCommands,
  });

  client.on(Events.InteractionCreate, router.handle);

  await startDiscordLogin({ client, token: DISCORD_TOKEN, terminate });
}

startBot().catch((error) => {
  console.error("Failed to start bot:", error);
  process.exit(1);
});
