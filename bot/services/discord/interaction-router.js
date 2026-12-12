/**
 * interaction-router.js
 *
 * Single dispatcher for every Discord interaction the bot receives.
 *
 * Pulled out of `bot.js` so the entry point stays focused on lifecycle
 * (login, ClientReady, scheduler startup, MessageCreate listener) and
 * routing changes don't force edits to the entry point. Adding a new
 * slash command, autocomplete, button, or select menu now means
 * updating one of the registry props passed to `createInteractionRouter`
 * - bot.js stays untouched.
 *
 * Error handling lives here too because every code path inside `handle`
 * shares the same fallback contract. Discord acknowledgement races
 * (10062/40060) are logged with process identity and never trigger a
 * second reply; unrelated failures use the generic error response.
 */

const {
  buildRuntimeInstanceIdentity,
} = require("../instance-identity");
const { t, getUserLanguage, DEFAULT_LANGUAGE } = require("../i18n");
const { NoticeKind, buildNoticeEmbed, waitWithBudget } = require("../../utils/raid/common/shared");

const INITIAL_ACK_DEADLINE_MS = 3_000;
// The generic error reply waits at most this long for the user's language,
// so a stalled database read cannot push it past Discord's reply deadline.
const ERROR_LANGUAGE_BUDGET_MS = 1_000;
const INTERACTION_DEDUPE_TTL_MS = 15 * 60 * 1_000;
const INTERACTION_DEDUPE_MAX_ENTRIES = 4_096;

function getDiscordErrorCode(error) {
  for (const value of [error?.code, error?.rawError?.code]) {
    if (value === null || value === undefined || value === "") continue;
    const numeric = Number(value);
    if (Number.isInteger(numeric)) return numeric;
  }
  return null;
}

/**
 * Identify Discord's "Unknown interaction" acknowledgement failure.
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnknownInteractionError(error) {
  return getDiscordErrorCode(error) === 10062;
}

/**
 * Identify Discord's explicit duplicate acknowledgement failure.
 * @param {unknown} error
 * @returns {boolean}
 */
function isAlreadyAcknowledgedError(error) {
  return getDiscordErrorCode(error) === 40060;
}

const INTERACTION_DESCRIBE_RULES = Object.freeze([
  { matches: (interaction) => Boolean(interaction.isChatInputCommand?.()), describe: (interaction) => `command=${interaction.commandName}` },
  { matches: (interaction) => Boolean(interaction.isAutocomplete?.()), describe: (interaction) => `autocomplete=${interaction.commandName}` },
  { matches: (interaction) => Boolean(interaction.customId), describe: (interaction) => `customId=${interaction.customId}` },
]);

const LOCAL_ACK_STATE_RULES = Object.freeze([
  { matches: (interaction) => Boolean(interaction?.replied), state: "replied" },
  { matches: (interaction) => Boolean(interaction?.deferred), state: "deferred" },
]);

// Compact one-line summary of an interaction for log lines. Picks the
// most-identifying field per type (commandName for slash + autocomplete,
// customId for components) and falls back to type-only when nothing
// usable is present.
function describeInteraction(interaction) {
  if (!interaction) return "unknown";
  const matched = INTERACTION_DESCRIBE_RULES.find((rule) => rule.matches(interaction));
  return matched ? matched.describe(interaction) : `type=${interaction.type || "unknown"}`;
}

function getInteractionAgeMs(interaction) {
  const created = Number(interaction?.createdTimestamp) || 0;
  return created > 0 ? Date.now() - created : null;
}

function getLocalAckState(interaction) {
  return LOCAL_ACK_STATE_RULES.find((rule) => rule.matches(interaction))?.state || "none";
}

function describeInteractionContext(interaction, instanceIdentity) {
  const interactionId = interaction?.id || "unknown";
  const ageMs = getInteractionAgeMs(interaction);
  const agePart = ageMs === null ? "ageMs=unknown" : `ageMs=${ageMs}`;
  return [
    describeInteraction(interaction),
    `interactionId=${interactionId}`,
    agePart,
    `localAck=${getLocalAckState(interaction)}`,
    instanceIdentity,
  ].join(" ");
}

function createInteractionDeduper({
  ttlMs = INTERACTION_DEDUPE_TTL_MS,
  maxEntries = INTERACTION_DEDUPE_MAX_ENTRIES,
  now = Date.now,
} = {}) {
  const seenAtById = new Map();

  return {
    claim(rawInteractionId) {
      const interactionId = String(rawInteractionId || "");
      if (!interactionId) return true;

      const timestamp = now();
      const previousTimestamp = seenAtById.get(interactionId);
      if (
        previousTimestamp !== undefined &&
        timestamp - previousTimestamp < ttlMs
      ) {
        return false;
      }

      seenAtById.delete(interactionId);
      seenAtById.set(interactionId, timestamp);
      if (seenAtById.size > maxEntries) {
        const oldestId = seenAtById.keys().next().value;
        seenAtById.delete(oldestId);
      }
      return true;
    },
  };
}

/**
 * @typedef {object} InteractionRouterDeps
 * @property {object} MessageFlags - discord.js MessageFlags enum (need .Ephemeral)
 * @property {Function} EmbedBuilder - discord.js EmbedBuilder, for the catch-all failure card
 * @property {string[]} allowedCommands - Slash command allowlist; non-matching commands are ignored.
 * @property {(interaction) => Promise<void>} handleSlashCommand - Dispatcher for any slash command in `allowedCommands`.
 * @property {Record<string, (interaction) => Promise<void>>} autocompleteHandlers - Per-command autocomplete handlers, keyed by commandName.
 * @property {Array<{prefix: string, handle: (interaction) => Promise<void>}>} [selectRoutes] - Optional select handlers matched by customId prefix (first match wins). Used when the customId carries dynamic data (session IDs, etc.).
 * @property {Array<{prefix: string, handle: (interaction) => Promise<void>}>} buttonRoutes - Button handlers matched by customId prefix (first match wins).
 * @property {Array<{prefix: string, handle: (interaction) => Promise<void>}>} [modalRoutes] - Modal submission handlers matched by customId prefix.
 * @property {string} [instanceIdentity] - secret-free runtime fingerprint for diagnostics
 * @property {{warn: Function, error: Function}} [log] - injectable logger
 * @property {object} [UserModel] - Mongoose User model, read for the failure card's language
 */

/**
 * @param {InteractionRouterDeps} deps
 * @returns {{handle: (interaction) => Promise<void>}}
 */
function createInteractionRouter({
  MessageFlags,
  EmbedBuilder,
  allowedCommands,
  handleSlashCommand,
  autocompleteHandlers,
  selectRoutes = [],
  buttonRoutes,
  modalRoutes = [],
  instanceIdentity = buildRuntimeInstanceIdentity(),
  log = console,
  UserModel = null,
}) {
  const allowedCommandSet = new Set(allowedCommands);
  const interactionDeduper = createInteractionDeduper();

  // Error path: a failed or stalled lookup falls back to the default
  // language rather than costing the user the reply.
  async function resolveErrorLanguage(interaction) {
    try {
      const { timedOut, value } = await waitWithBudget(
        getUserLanguage(interaction?.user?.id, { UserModel }),
        ERROR_LANGUAGE_BUDGET_MS
      );
      return timedOut ? DEFAULT_LANGUAGE : value;
    } catch {
      return DEFAULT_LANGUAGE;
    }
  }

  // Component customIds carry dynamic data after a fixed prefix (for example
  // `raid-check:<action>:<raidKey>`). The first matching prefix wins, so the
  // order of each route list matters.
  async function dispatchByPrefix(routes, interaction) {
    const route = routes.find((entry) => interaction.customId.startsWith(entry.prefix));
    if (route) await route.handle(interaction);
  }

  async function dispatchAutocomplete(interaction) {
    const handler = autocompleteHandlers[interaction.commandName];
    if (handler) {
      await handler(interaction);
      return;
    }
    // Unknown autocomplete: respond with empty suggestions so the Discord
    // client doesn't show a perpetual spinner. Swallow any failure - the
    // user already sees no suggestions either way.
    await interaction.respond([]).catch(() => {});
  }

  // One entry per interaction kind, checked in order. `isModalSubmit` is an
  // optional call because test doubles of other kinds may not define it.
  const INTERACTION_DISPATCH = [
    {
      is: (interaction) => interaction.isChatInputCommand(),
      run: async (interaction) => {
        if (allowedCommandSet.has(interaction.commandName)) await handleSlashCommand(interaction);
      },
    },
    { is: (interaction) => interaction.isAutocomplete(), run: dispatchAutocomplete },
    { is: (interaction) => interaction.isStringSelectMenu(), run: (interaction) => dispatchByPrefix(selectRoutes, interaction) },
    { is: (interaction) => interaction.isModalSubmit?.(), run: (interaction) => dispatchByPrefix(modalRoutes, interaction) },
    { is: (interaction) => interaction.isButton(), run: (interaction) => dispatchByPrefix(buttonRoutes, interaction) },
  ];

  async function dispatch(interaction) {
    const entry = INTERACTION_DISPATCH.find(({ is }) => is(interaction));
    if (entry) await entry.run(interaction);
  }

  async function handleError(error, interaction) {
    const interactionContext = describeInteractionContext(
      interaction,
      instanceIdentity
    );
    if (isAlreadyAcknowledgedError(error)) {
      log.warn(
        `[interaction-router] duplicate acknowledgement ignored: ${interactionContext}`
      );
      return;
    }

    if (isUnknownInteractionError(error)) {
      const ageMs = getInteractionAgeMs(interaction);
      const event =
        ageMs !== null && ageMs < INITIAL_ACK_DEADLINE_MS
          ? "interaction unavailable before deadline; duplicate consumer suspected"
          : "stale interaction ignored";
      log.warn(
        `[interaction-router] ${event}: ${interactionContext}`
      );
      return;
    }

    log.error("[interaction-router] error:", error);

    // Best-effort failure card. If the interaction was already
    // acknowledged (deferReply / reply / update), follow up; otherwise
    // try a fresh reply. Both paths swallow secondary failures because
    // the user has already seen *something* go wrong - don't compound
    // the bug with an unhandled rejection. The error itself stays in the
    // log: an unexpected error can carry internals the user should not see.
    const lang = await resolveErrorLanguage(interaction);
    const payload = {
      embeds: [buildNoticeEmbed(EmbedBuilder, {
        kind: NoticeKind.FAILURE,
        title: t("common.notice.commandFailedTitle", lang),
        description: t("common.notice.commandFailedDescription", lang),
        tip: t("common.notice.commandFailedTip", lang),
      })],
      flags: MessageFlags.Ephemeral,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload).catch(() => {});
    } else if (interaction.isRepliable?.()) {
      await interaction.reply(payload).catch(() => {});
    }
  }

  return {
    handle: async (interaction) => {
      if (!interactionDeduper.claim(interaction?.id)) {
        log.warn(
          `[interaction-router] duplicate in-process dispatch ignored: ${describeInteractionContext(
            interaction,
            instanceIdentity
          )}`
        );
        return;
      }
      try {
        await dispatch(interaction);
      } catch (error) {
        await handleError(error, interaction);
      }
    },
  };
}

module.exports = {
  createInteractionRouter,
  // Re-exported for tests / future direct use; the router uses them
  // internally but they're pure helpers with no closure state.
  isAlreadyAcknowledgedError,
  isUnknownInteractionError,
};
