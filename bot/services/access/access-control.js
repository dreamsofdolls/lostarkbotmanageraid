const RosterShare = require("../../models/RosterShare");
const User = require("../../models/user");
const { isManagerId } = require("./manager");

// Build the "accessible accounts" set for a viewer. The set is the
// union of:
//   - viewer's own accounts (always full edit access)
//   - accounts owned by other Discord users who have an active
//     RosterShare with viewer as grantee, AND whose ownerDiscordId is
//     still in RAID_MANAGER_ID (env-driven manager allowlist)
//
// Ownership stays canonical: a shared account is a *view* into the
// owner's User document, not a copy. Updates against shared accounts
// flow back to the owner's User doc so /raid-set, /raid-task, text
// parser writes mutate one source of truth.
//
// When the owner is no longer in RAID_MANAGER_ID (env removed), the
// share auto-suspends here without needing a DB cleanup pass: the
// share document stays, the helper just filters it out. Re-adding the
// owner to the env restores the share automatically.
//
// Shape returned per element:
//   {
//     ownerDiscordId,       // string
//     ownerLabel,           // display name for UI ("@Alice")
//     accountName,          // string
//     account,              // Mongoose account subdoc
//     ownerDoc,             // already-loaded owner doc for downstream reuse
//     accessLevel,          // 'edit' | 'view'
//     isOwn,                // bool
//   }
const ACCESSIBLE_USER_SELECT_FIELDS =
  "discordId discordDisplayName discordGlobalName discordUsername language weeklyResetKey accounts";
const ACCESSIBLE_SHARE_SELECT_FIELDS = "ownerDiscordId accessLevel";

function selectLeanWhenSupported(query, fields = null) {
  let next = query;
  if (fields && next && typeof next.select === "function") {
    next = next.select(fields);
  }
  return next && typeof next.lean === "function" ? next.lean() : next;
}

async function getAccessibleAccounts(
  viewerDiscordId,
  { models = {}, helpers = {}, includeOwn = true, userSelect = ACCESSIBLE_USER_SELECT_FIELDS } = {}
) {
  const ResolvedUser = models.User || User;
  const ResolvedShare = models.RosterShare || RosterShare;
  const resolvedIsManagerId = helpers.isManagerId || isManagerId;
  const accessible = [];

  if (!viewerDiscordId) return accessible;

  // Own-account and share metadata reads do not depend on one another.
  // Starting both together removes one full Mongo round trip from the
  // shared-roster path while lean documents avoid Mongoose hydration cost.
  const ownDocPromise = includeOwn
    ? selectLeanWhenSupported(ResolvedUser.findOne({ discordId: viewerDiscordId }), userSelect)
    : Promise.resolve(null);
  const sharesPromise = selectLeanWhenSupported(
    ResolvedShare.find({ granteeDiscordId: viewerDiscordId }),
    ACCESSIBLE_SHARE_SELECT_FIELDS
  );
  const [ownDoc, shares] = await Promise.all([ownDocPromise, sharesPromise]);

  if (includeOwn && ownDoc && Array.isArray(ownDoc.accounts)) {
    for (const account of ownDoc.accounts) {
      accessible.push({
        ownerDiscordId: viewerDiscordId,
        ownerLabel: pickDisplayLabel(ownDoc),
        accountName: account.accountName,
        account,
        ownerDoc: ownDoc,
        accessLevel: "edit",
        isOwn: true,
      });
    }
  }

  if (!shares || shares.length === 0) return accessible;

  const liveShareByOwnerId = new Map();
  for (const share of shares) {
    if (!resolvedIsManagerId(share.ownerDiscordId)) continue;
    liveShareByOwnerId.set(String(share.ownerDiscordId), share);
  }
  if (liveShareByOwnerId.size === 0) return accessible;

  const ownerDocs = await selectLeanWhenSupported(
    ResolvedUser.find({
      discordId: { $in: [...liveShareByOwnerId.keys()] },
    }),
    userSelect
  );

  for (const ownerDoc of ownerDocs) {
    const share = liveShareByOwnerId.get(String(ownerDoc.discordId));
    if (!share) continue;
    if (!Array.isArray(ownerDoc.accounts)) continue;
    for (const account of ownerDoc.accounts) {
      accessible.push({
        ownerDiscordId: ownerDoc.discordId,
        ownerLabel: pickDisplayLabel(ownerDoc),
        accountName: account.accountName,
        account,
        ownerDoc,
        accessLevel: share.accessLevel || "edit",
        isOwn: false,
      });
    }
  }

  return accessible;
}

// Light-weight "can viewer write?" check used at the top of write
// handlers (/raid-set, /raid-task add, etc.) before autocomplete reaches
// the next field. Saves a Mongo round trip on every interaction by
// short-circuiting on viewer === owner (the common case).
async function canEditAccount(viewerDiscordId, ownerDiscordId, { models = {}, helpers = {} } = {}) {
  if (!viewerDiscordId || !ownerDiscordId) return false;
  if (viewerDiscordId === ownerDiscordId) return true;

  const resolvedIsManagerId = helpers.isManagerId || isManagerId;
  if (!resolvedIsManagerId(ownerDiscordId)) return false;

  const ResolvedShare = models.RosterShare || RosterShare;
  const share = await selectLeanWhenSupported(
    ResolvedShare.findOne({
      ownerDiscordId,
      granteeDiscordId: viewerDiscordId,
      accessLevel: "edit",
    }),
    "_id"
  );
  return !!share;
}

/**
 * Tell a share that was downgraded from one that was revoked after a refused
 * write: a downgraded share still lists the owner among the viewer's shared
 * rosters. An owner outside the manager list is filtered out of that list, so a
 * suspended share counts as revoked; a failed lookup counts as still listed.
 * @param {string} viewerDiscordId - viewer whose write was refused
 * @param {string} ownerDiscordId - owner of the roster the viewer tried to write
 * @param {object} options
 * @param {Function} options.getAccessibleAccounts - share lookup, called as
 *   (viewerDiscordId, { includeOwn: false })
 * @returns {Promise<boolean>} true while the owner still shares a roster with the viewer
 */
async function isShareStillListed(
  viewerDiscordId,
  ownerDiscordId,
  { getAccessibleAccounts: lookup }
) {
  try {
    const shares = await lookup(viewerDiscordId, { includeOwn: false });
    return shares.some((share) => share.ownerDiscordId === ownerDiscordId);
  } catch (err) {
    console.warn("[access] share lookup failed:", err?.message || err);
    return true;
  }
}

function pickDisplayLabel(userDoc) {
  if (!userDoc) return "";
  return (
    userDoc.discordDisplayName ||
    userDoc.discordGlobalName ||
    userDoc.discordUsername ||
    userDoc.discordId ||
    ""
  );
}

module.exports = {
  getAccessibleAccounts,
  canEditAccount,
  isShareStillListed,
};
