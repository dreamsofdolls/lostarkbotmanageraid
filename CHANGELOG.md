# Changelog

Dates use the local calendar of the commit. Structure loosely follows [Keep a Changelog](https://keepachangelog.com/).

This file now favors high-signal, user-visible changes and major backend fixes. Deep implementation notes should live in commit messages or test files instead of bloating the changelog.

## 2027-01-02

### Changed
- A new maintenance reminder takes the place of the one before it. The countdowns at 15, 10, 5 and 1 minutes used to stay up to ten minutes each, so two or three stood in the channel at once.
- Cancel is grey in the cards of `/raid-add-roster`, `/raid-edit-roster` and `/raid-gold-earner`. Nothing is saved before Save, so the red said there was something to lose. Red stays on what cannot be undone.
- The six gold earners of a roster are chosen inside `/raid-status` (`Gold & difficulty` -> **Gold earners**): who earns gold stands beside who does not, and one menu with the current earners ticked saves when it closes. A roster shared with edit permission can be set there too. In Vietnamese the page is called "Danh sách nhận gold".
- The gold and visibility pages of `/raid-status` open with one or two sentences instead of a paragraph. A raid the auto pick skips because all of its gold is bound shows the lock and its gold, without "tick to count".

### Fixed
- On the `/raid-status` card, two quick presses could act out of order: **Next** right after a menu pick sent that pick to the next roster, and a button right after a character pick used the character chosen before. Presses now act in the order they were made.
- A page of lostark.bible without any roster data, such as a maintenance page, now counts as a failed read. `/raid-add-roster` used to answer that the roster does not exist and to ask for the name again, and a refresh took the roster for gone.
- `/raid-log` says that Bible is down, blocking, or unreadable when the site answers with a server error or another page, instead of "unknown error".

### Removed
- `/raid-gold-earner`, replaced by the **Gold earners** page inside `/raid-status`.
- Side tasks: the Side tasks view of `/raid-status`, `/raid-task`, its help page and its line on the raid channel board. Tasks already saved stay in the database. The code behind them leaves with Part 2.

## 2027-01-01

### Changed
- `/raid-log` remembers the score mode (Bracketed or Normalized) each member picked last and opens the next card in it.
- No maintenance reminders for Wednesday 20 January 2027: the servers are closed from the 18th for the change of publisher.

### Fixed
- Weekly `T-1h` maintenance reminder now computes the shutdown hour from the slot's Pacific time start instead of printing fixed daylight-saving hours, so winter reminders show `08:00 UTC` (EN), `15:00` (VI), and `17:00` (JP).
- Roster refresh and `/raid-edit-roster` keep a character's saved Combat Power when `lostark.bible` returns `"?"` or another value with no digits instead of overwriting it.
- Local Reader class catalog now maps LOA Logs numeric class id `612` to Dimensionalist (`dimension_master`).

## 2026-12-31

### Added
- `/raid-log` shows a dealer's nDPS beside the DPS of each gate: the damage without what the party's buffs added, as lostark.bible lists it.

### Removed
- Act 4 (`armoche`) is retired from every active surface and choice: `/raid-status` cards, raid filter, gold and difficulty, raid visibility, `/raid-set`, `/raid-check`, the raid channel board, `/raid-help`, Local Reader, and both syncs. Posting Act 4 in the raid channel now gets a hint instead of writing; stored `assignedRaids.armoche` entries stay intact across saves (cleared only by a user's own `/raid-auto-manage action:reset`), manual gold ticks on Act 4 no longer consume a gold slot, and `/raid-log` still names old Act 4 runs and gates. Characters at 1700 to 1709 now show no active raids. A character whose hand-picked gold raids included Act 4 keeps the other picks, one slot short, until its owner picks again or presses Reset gold.

## 2026-12-28

### Changed
- The board pinned in the raid channel is a tenth of its former length: how to post a clear with four examples and their results, the short names with coloured difficulty tags, and two lines for newcomers. Its menu opens the rest, answered to the picker alone in their language.
- `/raid-help` opens on one line per command, and each of its seventeen pages fits one look (600 characters at most, held by a test). The tests read the commands, options, actions, short names and hours on the pages against the code.
- Boards, menus and pages share icons of their own, uploaded at startup from `assets/help-icons/`.
- A board already pinned gets the new text at the next half-hourly cleanup where `schedule-on` is set, otherwise with `/raid-channel config action:repin`.

### Removed
- `/raid-bg` and `/raid-status` card backgrounds (`userbackgrounds` model, image pipeline, loader, help section, and locale strings). `@resvg/resvg-js` is removed and `@napi-rs/canvas` moves to `devDependencies` (not installed in the production image).
- Chaos Gate / Field Boss world-event reminder (`world-event-reminder` announce type, scheduler, server-status client, and `world-events.js`) and the `chaos_gate` / `field_boss` presets of `/raid-task shared-add`. Existing user documents holding those legacy shared tasks keep saving normally while the retired rows stay hidden.

## 2026-12-26

### Added
- Support auto-blacklist (LoaLogs `/la-autolist`): the bridge reads the whitelist and blacklist switches apart. With only the blacklist on, this week's clears are still sent and the 30-day look-back does not run; the Local Reader keeps sending while either list has cards left for the day. Candidates carry the support's deaths when the log records them, without a death shared by at least half of the players, and the pass log shows `blacklistProposed=`.

### Fixed
- Support auto-whitelist and auto-blacklist: buff figures leave out damage from skills no buff can touch, as lostark.bible does, for public logs and the Local Reader alike. They read up to 2.2 points too low before; the thresholds stay.
- Support auto-whitelist: a public log whose approver DM failed on the LoaLogs side stays unseen, so a later Auto Sync retries it instead of dropping the support for 35 days.

### Changed
- `/raid-log` scores follow one Bible mode at a time: **🔀** switches dealers between Bracketed and Normalized, and a run without a score in that mode says so. The two were mixed before.
- `/raid-log` shows both of Bible's scores for a support: performance (rContribution) and uptime (Buff Performance), written `77 / 91`. Only the first was there before. The four uptimes take one line per run, with a figure per gate.
- `/raid-log` shows scores in their tier's colour and the difficulty in Bible's (Hard yellow, Nightmare violet), and puts the class branch's icon before its name. The first start after the update uploads about 200 small icons; until that ends, a score or a difficulty may still be plain text.
- `/raid-log` lists the best log of each raid with its difficulty and a link, under a shorter title. A support's two best figures are now always of one log; they could come from two before. A run's age stands beside the raid's name.
- `/raid-log` buttons and menus have their own drawn icons. The raid menu shows each raid's best score as a coloured number, with its uptime for a support, its log count and the age of its newest log.
- `/raid-log` opening card shows each roster as its class icons, and the Hyper uptime has its game icon. While something loads, the card says so in its own place instead of a line above it, and a typed name that cannot be a character is refused before the card changes.
- `/raid-log` is a text lookup now: one character's public logs, or the newest 25 of a whole roster, grouped by raid run with coloured score bars, support uptimes and a link to each log on Bible. New pages, a raid filter and a way back to the picker.
- `/raid-log` no longer opens a log inside Discord: the images, MVP fields, tabs and player views are gone, and with them the bot's browser. The image installs no Chromium, `json5` is removed, and Playwright is a development package for `npm run test:browser`.
- Internal: the seven reads that repeated the select/lean check by hand go through `selectLeanWhenSupported`, and nine exports nothing imports are gone. No behavior change.

## 2026-12-24

### Changed
- Raid difficulty persistence across weekly resets: clearing a raid on a different difficulty during the week (via Bible Auto Sync, Local Sync, `/raid-set`, or the raid text monitor) now records that difficulty for the current week only while queuing an automatic revert (`pendingModeKey` + `pendingModeAuto`) back to the character's configured difficulty on Wednesday reset (or immediately if all gates are manually reset back to 0). The `/raid-status` Raid view stays visually unchanged without an `after reset` suffix for auto-reverts, while the Gold & difficulty view shows the revert target, explains the rule, and remains the sole place to change the permanent weekly difficulty.

## 2026-12-17

### Added
- Support auto-whitelist Phase 2 lookback: added concise `[support-whitelist-public] lookback outcome=...` summary logs (without Discord IDs; `monthly_budget_exhausted` deduped to once per VN day) so Deploy Logs clearly show why lookback passes exit without forwarding.

## 2026-12-16

### Fixed
- Support auto-whitelist Phase 2 runner: treats per-candidate `status: "error"` results from LoaLogs as retryable (keeping the encounter unseen and avoiding premature weekly lookback completion when every candidate in an encounter errored).
- Code maintenance & hardening: guarded raid-catalog, gold-mode, Local Sync difficulty, class-icon, and button/picker route lookups against prototype-chain keys; stopped the Local Reader auth countdown timer and cleared the header when a session is revoked or disabled so expiration cannot overwrite the blocked screen; deferred stamping `lastForwardedSupportKey` until support-candidate forwarding succeeds and ensured `vfs.close()` runs even when `sqlite3.close()` throws; closed IndexedDB handles in `file-persistence.js`; backed off persistent non-terminal failures in the pending-message-delete sweeper by 5 minutes to prevent head-of-line batch starvation; prevented clock-aligned schedulers from double-firing on 1ms-early timer wakeups; preserved the weekly lookback cursor when every encounter fails transiently, skipped `publicLogDisabled` characters, and spaced consecutive character lookback fetches; awaited the daily Phase 2 hook inside the daily Auto Sync tick and passed the tick timestamp to `weekResetStartMs`; passed explicit `raidChannelId ?? null` in the weekly-reset claim guard; tightened `resolveCurrentWeekStartMs` against `null`/`""`/`false`; deduplicated `mapWithConcurrency`, `pickColumn`, and `APPLY_USER_SELECT_FIELDS`.

### Changed
- Dependencies: updated `mongoose` to `9.13.6`, `jsdom` to `31.3.0`, and `playwright` to `1.66.0` (0 audit advisories; Node 24 LTS image unchanged).

## 2026-12-15

### Fixed
- Auto-expiring channel announcements (Chaos Gate / Field Boss reminders, maintenance notices, cleanup/bedtime/wakeup notices, and weekly reset notices): scheduled deletions are now persisted in MongoDB (`pendingmessagedeletes`) and swept on startup and every minute, so a bot restart or Railway deploy no longer leaves expiring messages stranded in Discord.

## 2026-12-14

### Added
- Support auto-whitelist monthly public lookback: RaidManage now runs a separate once-per-member-per-raid-week lookback over eligible public `lostark.bible` logs from the last 30 days (up to 5 pages per character, 35-day seen-encounter TTL, capped at 2 out-of-week proposals per calendar month server-wide and checked before any Bible paging).
- Public support auto-whitelist candidates now include each public log's timestamp (`clearedAtMs`) so LoaLogs approval cards can show the log date beside the gate links.

### Fixed
- `/raid-add-roster` and `/raid-edit-roster`: fixed a missing `clearPickerSession` import in the `editReply` error path so a failed picker render cleans up its session and rethrows the original Discord error cleanly instead of throwing `ReferenceError`.
- Support auto-whitelist extraction and Local Sync endpoint: guarded `classifyPartyMemberRole` against prototype keys (`Object.hasOwn`), rejected duplicate party-member names in public logs, failed closed when Bard `damage_stats` lacks `buffedBy`, and returned boolean `forwarded` from `/api/local-sync/support-whitelist`.

### Changed
- Support auto-whitelist: removed automatic background buff-photo capture (which did not fit reliably in a 512 MB container alongside high public-log volume) and raised the `/evaluate` bridge timeout from 8s to 25s (kept separate from the 8s `/config` timeout) so multi-proposal batches do not abort before LoaLogs finishes sending approver DMs.
- Support auto-whitelist forwarding now separates full-pass proposals from near-miss proposals so near-miss cards never consume the 24/day public pass budget or 8/member/day Local Reader pass cap (members at their daily pass cap still forward with `maxProposals: 0`), and deferred encounters remain unseen for later passes.
- `/raid-status` Gold view: a 100% bound raid such as Horizon now says why it holds no gold slot (bound gold, tick it in) on the card and in both gold menus, and the view explains that raids without gold stay off `/raid-check`; the `/raid-check` help notes that a cleared bound raid stays hidden until it is ticked into a gold slot.

## 2026-12-12

### Fixed
- `/raid-announce`: every announcement type label, schedule field (`Trigger`, `Next check`, `Next eligible boundary`, `Next scheduler check`, `Dedup`, `Message TTL`, `Note`), cleanup/maintenance preview, and slash type choice now follows the viewer language (`en`, `vi`, `jp`).
- `/raid-help`: the overview title and the Options, Example and Notes labels on each command card now follow the viewer language.
- `/raid-bg view` and `edit` no longer fail when one image is assigned to many rosters (about 70 or more): the assigned list stops inside Discord's field limit and ends with "+N more".
- `/raid-log`: pressing a control on a panel that expired or was lost in a restart now answers in the clicker's language instead of always Vietnamese.
- `/raid-channel cleanup` that deleted the messages but could not pin the welcome again now shows a partial card with the counts and a repin tip, instead of a plain failure asking to check Manage Messages.
- `/raid-share grant` at the level the target already has now says nothing changed, instead of "access changed from edit to edit".
- `/raid-gold-earner` roster suggestions are labelled in the viewer language instead of a fixed English "N/M earner".
- Local Reader: clicking Sync after `encounters.db` changed on disk (picked through the file picker, so the page holds a `FileSystemFileHandle`) no longer fails with a network error; the page again waits for the file to settle, refreshes the preview, then syncs.

## 2026-12-11

### Added
- World-event reminders (`Chaos Gate` / `Field Boss`) now check LoaLogs' authenticated `GET /internal/server-status` route (cached 30s, strictly fail-open when unconfigured, unreachable, or stale) before posting and stay quiet while the game server is down for maintenance without claiming the spawn key, so early recoveries still send reminders before spawn.

### Fixed
- `/raid-log` team captures and focused support-party buff crops now pass `fullPage: true` with document-coordinate clips (preventing cropped Party 2 or scrolled screenshots), focused support evidence captures skip redundant team-metrics collection and log `stage`/`cause` on timeout or error, `/raid-log` recent history refreshes stale Bible character IDs once on HTTP 400 roster mismatch, and graceful process shutdown closes any warm or in-flight Playwright browser cleanly.
- Local Reader static drag-and-drop files (without a `FileSystemFileHandle`) now retry preview loading after transient `/api/me/roster` failures, and HTTP 200 non-JSON or malformed roster responses trigger retry instead of treating the roster as empty.
- Hardened support auto-whitelist forwarding and extraction (fail-soft guild roster lookup, strict `ok: true` response check, non-PLAYER entity filtering, and Bard Z1/Z2 denominator bounds parity), wired live `/raid-status` redraws and failure cooldown stamps for `/raid-auto-manage action:sync` and `action:on`, added `bibleCid` overlap checks for renamed characters on roster refresh, scoped `/raid-status` Local Sync job reads by viewer Discord ID, and bounded the stored-language cache.

## 2026-12-10

### Added
- Support auto-whitelist opt-in buff screenshot capture: when LoaLogs has `captureEvidence` enabled (OFF by default) and raises a public proposal, RaidManage reuses the shared `captureRaidLog` Playwright queue (guarded by a 192 MiB cgroup memory headroom check and HTTP 429 abort) to crop each cleared gate's `Party Buffs` view down to only the proposed support's party and that support's own buff columns (preserving row damage bars), stitches G1+G2 vertically into one compact PNG, and uploads it fail-soft to LoaLogs' authenticated `/internal/whitelist-sup-auto/proposals/:requestId/evidence` route.

## 2026-12-08

### Fixed
- Support auto-whitelist public runner now triggers after fast within-budget `/raid-status` and `/raid-check` piggyback syncs and `/raid-auto-manage action:sync`, logs one concise pass summary (eligible, unseen, batch, forwarded, proposed, and guild-member skips), and warns once per error kind when LoaLogs `/config` fails.

### Changed
- Updated `/raid-help` (`/raid-status` section) across Vietnamese, English, and Japanese so the **Gold & difficulty** guide matches current behavior: picking 1, 2, or 3 gold raids saves those exact choices across weekly resets, and **Raid visibility** notes **Hide all** beside **Show all**.
- Locale wording polish across Vietnamese, English, and Japanese (`bot/locales/{vi,en,jp}.js` and `web/js/core/locales.js`): removed spaced-hyphen separators across commands, help, welcome cards, and scheduled announcements; unified Vietnamese spelling and fixed a stray `bạn` pronoun in text-parser partial notes; fixed an English double-negative in `/raid-auto-manage action:reset`; and aligned remaining Japanese bot and Local Reader copy with Artist's voice while keeping all key, placeholder, and warmth-guard invariants intact.

## 2026-12-07

### Changed
- Support auto-whitelist raids (Local Reader and Auto Sync public logs): Act 4 Hard no longer counts, and Belgardin Normal now does; Belgardin Solo stays out.
- `/raid-status` and single-user view piggyback Auto Sync staleness window lowered from 30 minutes to 10 minutes (`AUTO_MANAGE_STATUS_STALE_MS`).

### Fixed
- Auto Sync now refreshes cached `lostark.bible` character metadata (`sn`, `cid`, `rid`) once when the logs API rejects a stale roster pair with HTTP 400 ("Character is not part of the given roster"), persisting the refreshed metadata back to MongoDB instead of failing on every run.
- Daily Auto Sync rate-limit defers now back off `15m -> 30m -> 60m` without spending normal retries and settle the day as `rate-limited` after 3 defers (counted under failed rosters in the daily summary), stopping unbounded 10-minute retry loops.
- Daily Auto Sync background log gathering now runs sequentially (`concurrency = 1`) with a `1.5s` gap between character and paginated log requests (matching daily roster refreshes) so large rosters do not trip `lostark.bible` HTTP 429 bursts, while interactive `/raid-status` sync keeps full speed.
- Open `/raid-status` cards now reload and redraw automatically when Bible Auto Sync, daily sync, `/raid-set`, or raid-channel clears commit (including syncs already in flight when the card opened), without touching Local Sync previews; pagination reloads also rebuild sync timestamps and cooldown labels.

## 2026-12-06

### Changed
- Weekly reset now preserves each character's manual gold raid choices (`goldOverride`, such as opting into Horizon's bound gold) instead of resetting them to automatic every Wednesday; use **🔄 Reset gold** in `/raid-status` when you want to return to automatic selection.

### Fixed
- Roster fetches from `lostark.bible` now recover the queried character (class, item level, combat power, and Bible `cid`) from the page `header` payload when a visible roster omits the queried character itself.

## 2026-12-05

### Changed
- Updated dependencies: ws 8.23.1 (fixes GHSA-37g9-w4hg-h9qr), mongoose 9.13.2, and playwright 1.65.2 (Railway Docker build will install Chromium matching playwright 1.65.2).

## 2026-11-30

### Changed
- Updated dependencies: mongoose 9.13.1 and @napi-rs/canvas 1.2.1 (no runtime or config changes).

## 2026-11-25

### Changed
- `/raid-status` Gold & difficulty now lets characters receive gold from 1, 2, or 3 chosen raids instead of auto-refilling free slots to 3 when fewer than 3 raids are ticked. Characters lacking every ticked raid stay unchanged, and Reset gold / Auto still restores automatic 3-raid selection.

### Fixed
- `/raid-status` Raid visibility now includes a Hide all button (`💤`) beside Show all and a Hide all option inside the raid dropdown, preventing 1-raid characters (1700 to 1709.99 with only Act 4 Solo) from collapsing into a pre-ticked single-select menu that could not be unticked.

## 2026-11-24

### Changed
- Updated dependencies: mongoose 9.13.0, jsdom 31.0.1, @napi-rs/canvas 1.2.0, and playwright 1.65.1 (Railway Docker build will install Chromium matching playwright 1.65.1).

## 2026-11-22

### Added
- `/raid-status` Gold & difficulty has a ⚙️ Raid visibility page: pick characters, then untick the raids to hide from raid progress. A hidden raid leaves the Raid tab and `/raid-check` but keeps its gold, and stays hidden across weekly resets and Local Sync.

### Changed
- On the Raid visibility page a shown raid is marked 🔹 and a hidden one 💤 with its name struck through, with no "hidden" word after it. Both are emoji, so the column lines up; the eye icons are gone, and so is ➖, which already means "will be removed" on the roster edit card. The raid dropdown carries the same icons (🔹 ticked, 💤 unticked), and the progress card's all-hidden line uses 💤 too.

### Fixed
- Multi-character raid visibility menu keeps raids pre-ticked whenever every eligible character shows them, even across differing item levels or differing hidden states, and shows shown/eligible counts accurately.
- Unfiltered `/raid-check` preserves gold from hidden gold-earning raids, matching `/raid-status`.
- Switching into the Raid visibility sub-view or picking characters there refreshes aged snapshots just like the other `/raid-status` navigation controls.
- Local Sync preview completion totals exclude hidden raids while still projecting cleared gates and gold deltas.
- Raid visibility save errors and view-only or revoked share refusals name raid visibility instead of gold settings.

## 2026-11-21

### Fixed
- The `/raid-check` Auto Sync enable and disable buttons now report a database error instead of saying the user is missing when the status recheck fails.

## 2026-11-16

### Docs
- README reorganized: one short line per command, the details of status, sync, tasks, schedules, auction, backgrounds and sharing under "How it works", and `/raid-log` split into how to use it and how to run it. Corrected: the data section lists all five models instead of one collection, adds `PORT` and the `NODE_TLS_REJECT_UNAUTHORIZED` start guard, names the 11 announcement types, and drops the stale pointer to a local .claude folder.

## 2026-11-15

### Security
- `/raid-server leave` refuses a server Discord reports as unavailable (an outage leaves only its id), and asks to try again once Discord is back.

### Fixed
- Text cut to a Discord limit no longer ends on half an emoji. Notice titles, descriptions and fields, autocomplete choices, picker buttons and options, select labels and an over-long raid-channel reply were cut by raw length, which could split an emoji and leave a broken character at the end. Every such cut now ends on a whole character, through one shared helper.

## 2026-11-14

### Security
- `/raid-bg` refuses an SVG that contains a filter, an embedded image, `use`, `pattern`, `foreignObject`, a script, a DTD or a link outside the file, and renders the rest in a child process killed after 5 seconds. A 259-byte filter SVG had stalled the whole bot for about 5 seconds, longer with more octaves, and an `<image>` could draw local image files into the background.
- Raid-channel hints no longer parse mentions. A hint quotes the member's own text, so a post like ``a`@everyone hard Aki`` made Artist ping the whole channel.
- Names another user chose now show as plain text in embeds: the owner's name on shared-roster badges and refusal notices, side-task names and player names on `/raid-log` highlights. A nickname or task name like `[Claim reward](https://...)` had rendered as a clickable link. `/raid-server` uses the same escape.
- A roster a Raid Manager registered for someone with `/raid-add-roster target:` stays writable by that Manager only while they are still in `RAID_MANAGER_ID`, as a share already stops when its owner leaves the list. A former Manager could still mark or reset that roster's progress.
- The `/raid-bg` SVG check also refuses those elements under a namespace prefix in any script (`é:filter`, not only `svg:filter`); such a filter had passed the check and held the upload slot for the full 5 seconds.
- The rest of the names other users chose show as plain text too: owner names in `/raid-set`'s ambiguous-roster notice and helper line, owners in the `/raid-share list` incoming list, and custom shared-task names.
- `/raid-bg` gives up on an attachment download after 15 seconds and reports it as a failed download. Uploads run one at a time, so one stalled download had held every later upload.

## 2026-11-13

### Added
- `/raid-server` for the bot owner: `list` shows every server Artist is in (the home server first with 👑, the others with 🏠, each with member count and join date), `leave` takes her out of one picked by name from suggestions shown as 🏠 and the name, after a private Leave / Cancel card that lasts 60 seconds.
- Only the owner of the Discord application can run it, and server admins are the only members who see it in the command list. The home server (`GUILD_ID`) is never left, and nothing saved about a server is deleted, so inviting Artist back restores its settings. A server Discord reports as unavailable is listed by its ID, and a padded or quoted `GUILD_ID` still protects the home server. Server names show as typed in the list and on the cards (their markdown is not rendered), and a suggestion cut at 100 characters never ends in half an emoji.

## 2026-11-11

### Changed
- Artist sleeps 02:00-09:00 on the server language's clock (was 03:00-08:00); bedtime, the morning sweep and her sleepy ping replies follow.
- While she sleeps she posts nothing on her own: Chaos Gate / Field Boss and maintenance reminders, the weekly-reset post and the daily roster report stay quiet. Something due at 02:00 or 09:00 still gets its post.
- The daily roster report held overnight goes out at 09:00; a weekly-reset post that would land inside her sleep (only after a restart) is skipped.
- English servers keep Artist's UTC clock, so their maintenance reminders (07:00-08:00 UTC) now stay quiet.
- `/raid-announce show` says, for each type Artist silences, that it stays quiet while she sleeps.

### Fixed
- `/raid-announce show` states the new bedtime and wake-up hours; the registry now reads them from the sleep window, so they cannot drift again.
- The scheduler claims no longer raise mongoose 9's deprecation warning: the one query that still passed `new: false` now asks with `returnDocument: "before"`. The README badge shows Node 24.
- Messages with a file post again on Node 24 (the `/raid-status` card image, `/raid-bg`, `/raid-log` captures). Since the `jsdom` 31 update, every upload failed with `UND_ERR_INVALID_ARG`: jsdom's newer `undici` took over the HTTP dispatcher discord.js falls back to, and it rejects the form data discord.js builds. The Discord client now sends through an agent of discord.js's own `undici` (`bot/app/discord-rest-agent.js`).

## 2026-11-10

### Changed
- Updated `mongoose` to 8.24.8 (patch release within 8.x).
- The Docker image runs Node 24 LTS (`node:24-bookworm-slim`) instead of Node 20, which reached end of life on 2026-04-30 and no longer gets security fixes.
- Updated `jsdom` to 31.0.0 (needs Node 22.22.2+, 24.15.0+ or 26+; the Docker image carries 24.22.2).
- Updated `mongoose` to 9.12.1 (MongoDB driver 7). Queries that return the updated document now ask with `returnDocument: "after"` instead of the deprecated `new: true`.

### Fixed
- `/raid-announce show` describes the Chaos Gate / Field Boss reminder with its real timing: posted 20 minutes before the spawn and cleared after 21 minutes (it still said 5 and 6). The text now reads its minutes from the scheduler's own constants.

## 2026-11-09

### Security
- `undici` 6.29.1 (used by discord.js) closes the advisories `npm audit` reported.

### Changed
- Updated `discord.js` to 14.28.1 and `@napi-rs/canvas` to 1.1.0.

## 2026-11-08

### Fixed
- A character renamed in game is renamed on its roster too and keeps its raid progress, gold-earner choice, side tasks and Bible ids. The roster refresh follows it by its lostark.bible character id, which a rename keeps. Before, the refresh lost track of it: the old name stayed with a frozen item level, and Bible Auto-sync dropped its clears because the logs carried the new name.
- Each roster refresh records the lostark.bible character id of every character that lacks one (most Local Sync characters), with no extra Bible request, so their later renames are followed too.
- `/raid-edit-roster` shows a character renamed in game as one `🔁` row under its new name, with the old name beside it, and Save renames the saved character, keeping its progress. Before, it showed `📦` for the old name and `⬜` for the new one, and removing the old one while adding the new one lost the character's progress.
- When the bot renames a character this way, the `/raid-status` and `/raid-check` roster card says so for a week: `🔁 Renamed in game: **Zedaxpaul** → **Sunxpaul**`. Bible Auto-sync may record that character's clears one sync later than the rename.
- A character that appears on a roster after the bot has first read it is noted on the `/raid-status` and `/raid-check` card for a week: `🆕 New on this roster: **Neo** · add with /raid-edit-roster`. Characters that were already on Bible and never saved are not noted, and the note goes away once the character is saved. The bot does not add it by itself.
- An accent-only name match no longer wins over a different lostark.bible character id: when a saved character is renamed and another character on the same roster has a name that differs from its old name only by accents, the refresh follows the id instead of taking the other character's data.

## 2026-11-06

### Changed
- The Chaos Gate / Field Boss reminder (`world-event-reminder`) posts 20 minutes before each spawn instead of 5, and the post clears itself one minute after the spawn (21 minutes); its copy reads that time from the same setting. It still names only the event that spawns: Field Boss alone on Tuesday and Friday, Chaos Gate alone on Monday, Thursday and Saturday, both on Sunday.
- The Sunday reminder no longer says to pick one event: Chaos Gate opens on the hour and the Field Boss a few minutes later, so it says to clear Chaos Gate first, then run to the boss.

## 2026-11-05

### Changed
- Every simple notice (a refusal, an empty result, a wait, a failure, a result or a confirmation) has one shape: an icon and colour per situation (🔒 blocked, ⌛ expired, ✏️ something to fix, 🔍 nothing found, 🚦 busy, ❌ failed, ⏳ working, ✅ done, ⚠️ done in part, ❔ asks to confirm), a short fixed title, one sentence, the next step as a 💡 footer and a timestamp. Red is kept for real failures.
- One situation reads the same in every command: "no roster yet" and "roster not found" share one copy, a technical error moves out of the sentence into a 🧾 Details field, and character names carry their class icon. The narrator is "tớ" in Vietnamese, "I" in English and "わたくし" in Japanese; titles that used to rotate stay fixed and the variety moves to the sentence.
- `/raid-share`, `/raid-bg`, the roster commands, the Local Sync owner check and the reply to an unexpected error now answer with these cards instead of plain text or one-off embeds; the unexpected-error card does not show the error itself.
- `/raid-task add` for every character lists each added and skipped character over as many fields as it needs instead of cutting the list at one field; when `/raid-add-roster` cannot read lostark.bible for an unknown reason, the sentence stays plain and the error goes to the 🧾 Details field, kept on one line.
- The `/raid-log` card left on a panel whose character turned off Public Log shows the character with its class icon, like the other notices.
- `/raid-status` Gold view: the character dropdown labels show only the class icon and name, with item level and gold on each option's second line, so the picked characters sit side by side on a phone.
- Gold view gold dropdown: ticking fewer than 3 raids keeps the ticked ones and lets Artist fill the free slots, instead of dropping the character's other gold raids (ticking only Horizon used to leave 50,000G of 164,000G). Ticking 3 still sets exactly those.
- Gold view gains a **🔄 Reset gold** button beside the page buttons (on its own row with one roster) that returns the selected characters to Artist's automatic gold, like the dropdown's auto option.
- `/raid-help` for `/raid-announce` marks `stuck-nudge` as retired, and the `/raid-language` server confirmation no longer lists it among the announcements Artist posts. The unused copy of the retired nudge (its message and button label) is removed.
- The retired nudge's **Switch to Local Sync** button handler, its route and its strings are removed; nothing has posted that button since the nudge stopped. `/raid-auto-manage action:local-on` and the `/raid-status` Local Sync view still switch a roster to Local Sync.

### Changed (internal)
- Notices whose copy sits at `<key>Title`, `<key>Description` and `<key>Tip` are built by one `buildKeyedNotice` in `shared.js` instead of a near-identical builder per command (share, roster edit/remove, gold earner, auto-manage, the shared no-roster and roster-not-found notices). No behavior change.
- `formatCharacterLabel` takes an optional icon lookup, so the gold-view summary uses it instead of its own copy; the unused `updateNotice` helper is removed. No behavior change.

## 2026-11-04

### Changed
- `/raid-status` Gold view edits several characters at once: the character dropdown takes several picks (✏️ marks them on the card), and one pick in the gold or difficulty dropdown applies to every selected character in a single save, followed by one summary notice.
- The gold dropdown sets the whole gold set: tick up to 3 raids, which are then chosen by hand while the character's other raids are left out; "Let Artist choose" returns the selected characters to automatic. Closing it on the pre-ticked set saves nothing; when the selected characters receive different sets nothing is pre-ticked, and a character that has none of the ticked raids is left as it is and named in the summary.
- The difficulty dropdown lists "raid → mode" with the item level it needs and how many selected characters qualify; ticking two modes of one raid keeps the higher one. A raid already run this week still switches after the reset.
- The one-raid gold toggle and its "3/3 slots full, pick one to untick" prompt are gone, and so are the per-change difficulty notices.
- Horizon Level 1 and Level 2 are no longer offered: `/raid-set` autocomplete and the `/raid-status` difficulty dropdowns list Horizon Level 3 only, and a character below 1750 no longer gets Horizon by default. A character already on Level 1 or 2, or with Horizon ticked in the gold dropdown, keeps it (and still finds it in its own `/raid-set` list); typed, raid-channel, Bible and Local Sync Level 1/2 clears still record and count.

### Fixed
- Maintenance reminders follow the official "Wednesday 12:00 AM PT" start, so they move with US daylight saving: 14:00 VN in summer, 15:00 VN in winter (from 2026-11-04). The T-3h ... T-1m reminders and the `/raid-announce` next-boundary preview had stayed at 14:00 VN.
- Help shows both maintenance times. The daily and weekly reset stay at 17:00 VN.
- Chaos Gate / Field Boss windows, their `/raid-task` shared tasks and the T-5 world-event reminder follow US Eastern time (ET) in place of a fixed UTC-4, so in US winter time they open at 23:00 VN instead of 22:00 VN.

### Changed (internal)
- The raid-channel parser reads its directive conflicts (raid after mode, two difficulties, two gates, done with reset, reset or done with a difficulty, reset with a gate) from one ordered rules list instead of an if chain. Checked against 9,296 messages before and after: same result for every one. No behavior change.
- The interaction router picks the handler per interaction kind from one table, and select, modal and button routes share one first-prefix-wins lookup. New tests pin the routing of each kind. No behavior change.

## 2026-11-02

### Removed
- `/raid-schedule-preview` (`create` and `show`) is retired together with its signup boards: the Join/Manage buttons, auto-lock, turn plans and the weekly event purge are gone.
- `/raid-status` loses the `🗓️ Raid của tôi` dropdown and `/raid-check` loses the `📋` teams dropdown, since both listed signup boards.
- Help, README and the three locales drop the command. The slash command disappears from Discord after the next `npm run deploy:commands`; buttons on a board already posted stop answering.

### Changed
- `/raid-add-roster` picker redesigned: the roster's class icon in the title, a summary line with the 🛡️ support / ⚔️ DPS split, a ✅/⬜ column on the numbered list, and a closing line with the card's close time. One dropdown replaces the per-character toggle buttons: ticking a character flips it between picked and skipped, so the button grid no longer wraps into uneven rows. The source footer is gone.
- `/raid-edit-roster` picker gets the same look: a ✅ keep / 🆕 add / ➖ remove / ⬜ skip column, "after saving: N chars" with the role split (counting saved characters past the 20 cap that Save keeps), and the flip dropdown. While Bible is unreachable the list no longer marks every saved character 📦.
- The cards that follow both pickers match them: expired and cancelled cards carry the roster's class icon and name in the title, the saved cards lead with the character count and role split, and the DM a member gets when a manager adds their roster lists the commands to use next. A long roster's character list now continues into a second field instead of being cut off at Discord's 1024-character limit. The "Source: lostark.bible" footer and the timestamp are gone from all of them.
- The notices of both roster commands are rewritten in Artist's voice: one short sentence, then at most two next-step lines. A notice about a roster names it in the title with its class icon, or ❓ when the class is unknown (a roster not found, an empty one, a Bible lookup that failed). In `/raid-add-roster`, a failed or empty Bible lookup now answers with a notice card instead of a plain line of text, and the over-cap notice names the cap in its title.

## 2026-10-27

### Added
- The raid channel takes `done` in place of the difficulty: `final done Qiaoli` marks Kazeros done in the mode Qiaoli already has, so a mistyped difficulty can no longer switch a character's mode and wipe its progress. One post can name several characters in different modes; each is recorded in its own (a raid with no stored mode uses the one `/raid-status` shows), and the replies name each mode (`Final Hard`, `Final Normal` in the channel; the DM receipt names raids as `/raid-status` does). A gate still works (`final done Qiaoli G1`); `done` beside a difficulty or `reset` gets a hint instead. A post with `done` but no raid name before it (`all done thanks`) is read as chat and left alone. Raid-channel logs name the mode a `done` write used (`kazeros_hard`), or `current` when it failed before the mode was known.

### Fixed
- `/raid-status` no longer counts a Solo raid that takes no gold slot this week (`🔒`). The raid dropdown counted it while the card and the roster dropdown hid it under that raid's filter, so an option such as `Act 4 Solo (10 pending)` could open on a single character. The raid still shows on its character card with the lock, like a gold-locked group raid. An uncleared Act 4 Solo on a 1750+ character is the usual case, since Belgardin takes its gold slot.

## 2026-10-22

### Changed
- Belgardin clears now sync: Auto Sync and Local Sync recognize its bosses (`Belgardin, Arbiter of Death` for G1, `Phaetus An Kragma` for G2), as lostark.bible logs spell them for Nightmare clears since the global release on 2026-10-21. If Normal or Hard logs use another boss name, those clears are still skipped and recorded with `/raid-set` or the raid channel.
- Belgardin Hard pays 25,000 + 37,000, the published gate gold, in place of the 24,800 + 37,200 estimate. The total (62,000) and Nightmare (30,000 + 45,000) are unchanged.

## 2026-10-18

### Added
- Belgardin, a new raid: 8 players, two gates, Normal 1750 / Hard 1770 / Nightmare 1780, with Solo. It appears in `/raid-status`, `/raid-check`, `/raid-set`, `/raid-schedule-preview` and the raid channel (`belgardin` / `belg`). Normal pays 20,000 + 30,000 with half bound, like the other Normal raids. Hard (62,000) and Nightmare (75,000) use their published totals; the gate split is an estimate until the in-game values are known. Auto Sync and Local Sync do not recognize Belgardin clears yet (its boss names are not mapped), so they are recorded with `/raid-set` or the raid channel for now.

### Changed
- A 1750+ character has five raids for three gold slots, so two show no gold each week: Horizon (bound gold) and one raid outside the cap. Among raids at the same progress, the gold slots now go to the highest-paying raids, so the raid left out is the cheapest one (Act 4 Hard at 1750) instead of the raid the catalog lists last. Cleared and partly cleared raids still keep their slots first, and gold settings forced on or off still win. The `#1` to `#3` slot numbers in the gold view follow the same order, so they can change below 1750 too. Below 1750 the raids that earn gold stay the same unless a gold slot is forced on (for example Horizon): then the cheapest raid is the one left out, where it used to be the raid the catalog lists last. A raid outside the cap is hidden from `/raid-check`, so this also keeps Belgardin visible there.
- `/raid-help` for `/raid-check` says that a raid holding none of the character's gold slots this week is hidden there, and which raid that is at 1750 when no gate is cleared yet.

## 2026-10-17

### Fixed
- A roster read from lostark.bible now includes every character on it, not only those with a card on the page. Bible renders a card only for characters it updated recently, so an alt not refreshed for a few weeks was missing when a roster was added or edited and kept its old item level and class on a refresh. Such characters are read from the page's roster data and placed by item level. If Bible changes that data's shape, the bot logs a warning and reads the cards alone.

## 2026-10-16

### Fixed
- Joining or picking a character on a locked `/raid-schedule` board now says the board is locked, not closed.
- A non-manager who presses delete confirm on a `/raid-schedule` event now gets the manager-only notice instead of an error.
- Changing gold mode or a gold toggle on `/raid-status` for a roster whose share was revoked or turned view-only now says the share is view-only and its gold settings can't be changed, instead of nothing or a request to try again.
- A `/raid-task` change on a roster shared with you both as view and as edit under the same name now writes through the edit share instead of being refused as view-only.
- `/raid-announce show` lists a retired private-log nudge as retired instead of showing a schedule for it.
- The label for a roster without a name follows the user's language.
- A Local Sync apply started from the Discord console or the Local Sync view of `/raid-status` now refreshes the owner's other open `/raid-status` cards and shared viewers' cards, as a Reader apply already did.
- `/raid-log` no longer switches an English or Japanese user to Vietnamese when their roster lookup fails.
- `/raid-check` all: a refresh after a roster was deleted drops its page (no duplicate roster, no double-counted pending) and keeps the view on the roster you were viewing, filtered or not, or on the last valid page when that roster was the one deleted; a player whose every roster was deleted leaves the player dropdown, which clears a filter on that player.
- A manual `/raid-status` sync that fails starts the auto-sync cooldown, like a card-open sync.
- A side or shared daily or weekly task completed last cycle shows as not done right after the reset, on the card and in the task dropdowns (filter counts, bulk and per-character toggles, shared rows).
- The Local Sync view of `/raid-status` acting on a superseded or expired preview moves to the newer pending one, like the DM console, and reloads rosters only when the apply wrote something, including a sync that stopped on a write error after writing some gates.
- Gold settings, side-task toggles, roster refresh and `/raid-task` changes on a shared roster say the share was removed when the owner revoked it or is no longer a manager, and keep the view-only notice when the share was only turned view-only (earlier today both showed the view-only notice; `/raid-task` did so when the share was revoked while a change was being saved).
- `/raid-help` lists every option of `/raid-schedule-preview` (`skip_notify`, `show` and `action`), `/raid-channel` (`language`, and `set-language` among the `config` actions) and `/raid-bg` (`image_2` to `image_4`, `mode`), marks `action`, `preset` and `task` of `/raid-task` as required, and its English `/raid-bg` entry says `mode` sets how images are assigned to rosters.
- A Local Sync apply that fails partway and cannot release its job still reports the gates it already wrote, so the `/raid-status` Local Sync view reloads the rosters and the Local Reader's counts describe this attempt.

### Changed (internal)
- `bot/commands.js` passes each handler only the dependencies it reads; raid group keys, the roster refresh cooldown, maintenance slots and choice truncation come from one place each; unused exports, the router's `selectHandlers` option and `readSupportShare` are gone; comments and JSDoc state what the code does.
- `/raid-check` refreshes recompute only the refreshed user's raids; `/raid-status` reloads read the viewer's own roster as a lean render-only snapshot; `/raid-remove-roster` autocomplete and `/raid-gold-earner` read the caller's profile once for roster and language; `/raid-channel action` autocomplete reads language and config together.
- `/raid-set` and Local Sync raid writes share one load, check and save sequence; a missing roster reports no-roster before outside-current-week; batch saves write only the changed characters' raids and the week reset. The schema's raid keys, the reset seed, the display order and the weekly reset loop come from one catalog list, and the edit-share tie rule lives in one helper.

### Removed
- The no-database autocomplete fallback for `/raid-announce action`, which the 2026-08-07 entry kept for clients holding the old command schema during a redeploy; the option has been a static dropdown since then, and an old client now gets an empty list.

## 2026-10-11

### Fixed
- After a Local Sync apply writes a party member's clear, that member's open `/raid-status` card now refreshes too, whether the apply ran from the Reader page, the Discord console or the Local Sync view of `/raid-status`.
- A character that cleared a raid this week can now sign up for a `/raid-schedule` event of next week; a clear only hides a character from events in the reset week it was made in, and last week's clear no longer blocks this week's event while the reset job has not reached the roster.
- A Local Sync apply that starts before the Wednesday reset and writes after it no longer records last week's clears as this week's; the write sees the reset and reports those clears as outside the current week, the same as clears that were already old when the apply started.
- A gold include/exclude or replacement chosen on `/raid-status` after the weekly reset, before the reset job reached that user, is no longer undone by the rollover: the change now moves the user into the new week first, as a mode change already did.
- A side or shared task ticked on `/raid-status` right after the daily or weekly reset, before the half-hourly reset job ran, now stays ticked. The click starts the task in the new cycle, so the job no longer clears it, and a task still marked from the previous cycle is ticked on the first click instead of unticked.
- A `/raid-status` task or gold change on a shared roster no longer saves when the owner revokes or downgrades the share while the save is being retried after a conflict; a task change shows the view-only notice and a gold change the failed-change notice.
- A roster refresh started from `/raid-status` on a shared roster no longer saves when the owner revokes the share during the lostark.bible fetch or a retried save; the viewer gets the shared-roster lock notice.

### Changed (internal)
- JSDoc on the `/raid-status` task and gold writers states the `canWrite` option, the week rollover and the denied results.

## 2026-10-10

### Fixed
- `/raid-status` no longer reports a Bible failure when every character's error is private logs ("Logs not enabled"); that is the player's own setting, so the card shows a sync with no new clears.
- The Sync failure notice no longer says the cooldown was reset; it was not.
- The "another session committed first" notice of `/raid-add-roster` no longer says the other session was yours, since a manager adding for you can trigger it too.

### Changed (internal)
- `/raid-check` documents why it reads the stored raid mode while `/raid-status` follows a queued Normal <-> Solo switch; add-roster comments no longer describe the removed merge path; the weekly-reset test checks the save delta of a stored document.

## 2026-10-09

### Fixed
- The weekly reset clears "Gold nhận" include/exclude choices again. On a stored document the old `delete` on the `assignedRaids` subdoc never reached the database, so last week's choice carried into every new week.
- `/raid-status` reports a sync as failed when every character's Bible read failed (outage, 429), on both the Sync button and the card-open sync, instead of "synced, no new clears". A sync with no character to read still shows as synced.
- Typed text such as `constructor` in `/raid-channel config action:`, `/raid-set raid:` or `/raid-task shared-add preset:` is answered as unknown, instead of no reply, a raid accepted with no data, or a shared task named "undefined".
- Turning off a sync mode writes only while that mode is on, so a disable that races with the other mode's enable no longer revokes that mode's Reader link. (`/raid-auto-manage` already refuses `off` or `local-off` for a mode that is off.)
- A second `/raid-add-roster` picker confirmed for a roster another picker just saved gets the "another session committed first" notice, instead of replacing the characters the first one saved.
- `/raid-check` disables its buttons when the session ends; the edit used the channel route, which an ephemeral reply does not accept.
- `/raid-status` asks for a retry when the shared-roster lookup fails for a viewer who only has shared rosters, instead of "no roster yet", and a refresh keeps the shared pages when the lookup fails.
- The Local Reader sends at most the newest 512 party clears, instead of a sync the server refuses whole (own clears included) once a large party history passes that limit.
- The Solo Local Reader says "Bible auto-sync is off" when its link is disabled, instead of "Local Sync is off".
- `/raid-announce show` places Artist bedtime and wake-up in the guild language's time zone, the hours they actually post.
- `/raid-bg` refuses an attachment Discord reports as over 8 MiB before downloading it.
- The emoji bootstrap keeps the emoji already uploaded when its replacement file is over 256 KB, instead of deleting it and then failing the upload.

### Changed (internal)
- Corrected comments that no longer matched the code (DB connect timing, router test file, Local Reader server path, deploy script exit, pagination ids, auto-manage action count, emoji bootstrap path, `/raid-check` options note), renamed raid-help tests to what they assert, removed two unused `__test` exports, and removed em-dashes from the README and a router comment.

## 2026-10-07

### Fixed
- Changing a raid schedule's room or time no longer saves when the event was cleared or cancelled while the modal was open; the lead gets the "event closed" notice instead.
- `/raid-set` on a roster name that two managers share with you picks the share that lets you edit, instead of whichever came first and then refusing as view-only.
- `/raid-log` support shares (bD%) read encounter data whose objects use bare number keys such as `{ 0: … }`, instead of showing "-".

### Changed (internal)
- Every `/raid-log` capture failure carries the step it stopped in, not only timeouts, and a page that fails to load logs its HTTP status, such as `unavailable: Raid log: unavailable (stage=navigation; LostArk Bible HTTP 404)`.

## 2026-10-06

### Changed (internal)
- A failed `/raid-log` action logs the step and the underlying cause next to its error code, such as `timeout: Raid log: timeout (stage=navigation; page.waitForLoadState: …)`, so a timeout says which capture step or Bible call ran out. The notice users see is unchanged.

## 2026-10-04

### Fixed
- A public `/raid-status` card no longer carries the signed Local Reader link, since anyone in the channel can click a link button. There, **New link** sends the fresh link in a private follow-up; a private card still points its **Open Local Reader** button at it.
- An open `/raid-status` card updates itself when a Bible sync that outlasted the first 2.5 s finishes, and when Local Sync data was saved while the card was opening. The "Bible is slow" line now says the card will update instead of asking to reopen it.
- `/raid-status` keeps the newest state: a slow background refresh or a late Local Sync screen can no longer overwrite a roster, a revoked share or a view that a click already loaded, and the expired footer is always the card's last edit.
- Requests to lostark.bible stop piling up behind a slow Bible: two run at once, at most 32 wait, each for at most 30 seconds, and the wait is checked again right before a request starts. Past that they fail at once, and `/raid-log` shows its busy notice.
- A `/raid-log` refresh turned away because the capture queue is full no longer breaks the sharing of a capture already running: the requests behind it reuse that image instead of capturing again, and a refresh already accepted still keeps later requests off the older image.

## 2026-10-03

### Fixed
- An error notice that quotes a very long input, such as a roster name, is cut to Discord's 4096-character limit instead of turning into the generic failure reply.

### Changed (internal)
- Dependencies every caller passes are now required instead of guarded with `typeof` checks and fallbacks that never ran; lostark.bible's origin, region and timeout live in one `bible-endpoint.js`; the unused multi-raid parse hint and its locale lines are gone. No behavior change.
- The Bible queue-full code and the open-card refresh labels are named constants shared across files, the 4096-char notice limit is named, and the gold replacement prompt goes straight through the card's redraw queue. No behavior change.

## 2026-10-02

### Added
- Every registered roster, Local Sync included, refreshes from lostark.bible each day from 00:00 VN, and the guild gets one `daily-roster-sync` summary once every user has settled.

### Changed
- The `daily-roster-sync` summary rides Artist's next raid-channel cleanup notice, or the morning wakeup greeting when the run ends during quiet hours, and leaves with it. A guild without channel cleanup, or with its own channel set for this announcement, still gets a separate post. The date reads `02/10` in vi, `10/02` in jp and `2 Oct` in en.

### Fixed
- The midnight refresh no longer trips lostark.bible's 429, which blocked every Bible feature for 1-5 minutes: roster refreshes are spaced 1.5 s apart, the run pauses while a Bible backoff is active, and a user interrupted by one keeps the attempt instead of drifting toward "still failing".
- A roster that lostark.bible no longer has settles the day instead of being retried four times and counted as still failing.

## 2026-10-01

### Changed
- The `/raid-log` card's ✨ field reads **MVP Sup** instead of "MVP Radiant Sup", in vi, en and jp. Each MVP and score field puts its figures on separate lines, such as the badge above `410M nDPS` or `2 counter` above `54K STAG`, instead of one line that wrapped and left the unit on its own.

## 2026-09-30

### Changed
- The `/raid-log` card drops its Duration, Total DMG and Team DPS row. The capture below already prints all three, and the history line keeps each log's duration.
- `/raid-set` answers with the same "Raid Update" / "Reset Raid" card a clear post in the raid channel gets: the command as typed, the result, the character's `/raid-status` card after the write, and a footer with the next step. The old copy promised that clearing a later gate counts the earlier ones; it does not, so the footer no longer says so.
- The DM a member gets when a Raid Manager's **Sync-check all** writes new gates is the same card as a `/raid-auto-manage` sync: "Tiến độ raid vừa được sync", one line with the number of new gates, then each changed character as `/raid-status` shows it. It used to list the gates as text lines. The member's own sync timer is left off, since it says nothing about this sync.
- The `/raid-add-roster` picker shows each character with its class icon, on the buttons too, instead of a number and the class name; the save and cancel buttons of the roster, edit and gold-earner pickers read **Lưu**/**Huỷ** in Vietnamese and **Save**/**Cancel** in English instead of a fixed English "Confirm". The saved card reads "Đã lưu roster" with class icons and points to `/raid-edit-roster`; after an edit, "Đã cập nhật roster" marks new characters 🆕 in place and lists removed ones struck through in a **Đã bỏ** field instead of a "Diff:" line.
- Vietnamese wording pass: `/raid-status` says "Raid của cậu" and "Vị trí của cậu" instead of "tôi/bạn", its progress line reads "đang dở · chưa clear · chưa đủ iLvl", the freshness line reads "Refresh được rồi" / "Refresh lại <thời gian>" and "Sync lần cuối", and the expiry footer says the buttons are locked. The `/raid-set status` choices, the gold-change notice, the "someone else's card" notice, the raid board ("Giờ raid:") and the cancel ping read plainly. The pinned welcome card addresses everyone as "cậu" and drops "cumulative", "sweep catch-up" and "gn".

### Fixed
- The one-hour maintenance ping said cooldowns reset at 14:00 VN (07:00 UTC); that is when the servers go down, and the weekly reset is 17:00. Fixed in vi, en and jp.
- The welcome card and `/raid-help` pointed to a "Gold view" or "Gold nhận" view; the view is called **Gold & difficulty** / **Gold & độ khó** / **ゴールド＆難易度**. The dropdown example now matches the real label, such as `Du (Còn 8 raid · 2🛡️ 6⚔️)`.
- `/raid-bg set` and `edit` read an image's width and height from its header and refuse anything over about 25 megapixels before decoding it. The 8 MB file cap did not bound memory: a 269 KiB PNG declaring 8192x8192 decoded into about 256 MiB. Uploads from concurrent commands are processed one at a time, and the requirements card and `/raid-help` state the new limit in vi, en and jp.
- A truncated or malformed PNG, JPEG or WebP sent to `/raid-bg` no longer crashes the bot. `@napi-rs/canvas` 1.0.2 segfaulted while decoding one; 1.0.9 rejects it as an unreadable image.
- Revoking or downgrading a roster share takes effect on `/raid-status` cards that are already open. Task toggles, gold mode and gold toggles, the gold replacement confirm and roster refresh check the share again before writing to the owner's roster, instead of trusting the access level read when the card opened.
- A `/raid-schedule` board that auto-lock failed to edit, during a Discord outage say, is retried every minute for about ten minutes instead of keeping its Join buttons. The retry reads the event again and leaves the board alone once it is no longer locked. Pending retries do not survive a restart.

## 2026-09-29

### Changed
- Local Reader syncs straight from the page: drop `encounters.db`, press **Đồng bộ**, and Artist writes the new clears. The pending-preview DM and the trip back to Discord are gone; a preview left pending (after a transient write error, say) can still be synced from `/raid-status` → `🗃️ Local Sync`.
- The Local Reader page is one quiet screen: a drop well, the count of new clears, one Sync button and a 済 stamp when it is done, with scene transitions that stay still under reduced motion. A difficulty change that would replace stored progress shows one warning line above the button.
- Retrying after a transient write error reuses the same preview, so party members still receive the Gates the first attempt wrote. A sync from the page keeps the 30-minute link instead of cutting it to 60 seconds.
- `/raid-status`, `/raid-auto-manage`, `/raid-help`, the pinned welcome card and the README describe the page flow in vi, jp and en.

## 2026-09-28

### Changed
- The `/raid-log` waiting line reads as a short bold "⏳ Đã nhận yêu cầu · Artist đang xử lý…" with the render-queue note in small text below it, instead of one long sentence above the card. The Japanese line now speaks in Artist's usual voice.
- The `/raid-log` opening card reads "📜 Raid log" with one question and a hint line, with no footer and no mention of the caller; the roster menu shows each character's class icon with `Roster <name> · <item level>`.
- `/raid-log` controls are one button row (◀️ tab ▶️, 📐 Bracketed/Normalized, ↩️ Defaults) above four menus for raid, log, player and tab. A closed menu shows its facts: each raid's log count and best parse, each log's percent, DPS, nDPS and duration, each player's class icon, gear score and badges, each tab with a short explanation. Refresh moved into the raid menu beside ⏬ Load older logs.
- The `/raid-log` panel is a log book: 👑 MVP DMG, 📈 DPS score and 🎯 MVP Counter on the DPS row, ✨ MVP Radiant Sup, 🤝 Sup contribution and ⏱️ Sup uptime on the support row, then duration, total DMG and team DPS, each name with its class icon. The raid's five latest logs follow, coloured by parse, and the side colour follows the open log; the TEST title, description lines and footer are gone.
- `/raid-log` answers every problem with a notice card (what happened, what to do next) instead of one line of text. A capture that fails or times out links the log it tried to open, and a panel whose character turns Public Log off becomes a lock card naming the character, with the image removed and the controls disabled.
- `/raid-log` reads each player's figures and percentile badges (Bracketed and Normalized) from Bible's Damage table when it first opens a log, and each support's bD% from their detail view, so the first open of a log takes a few seconds longer. A support page that fails leaves only that figure empty.

### Added
- Dimensionalist, the new specialist class (Bible ID `dimension_master`), has its class icon: the bot uploads it as an application emoji on its next start, and every character line shows it like the other classes. It counts as DPS.
- `/raid-log` has a **🕘 Log gần đây** button on the opening card. Like Bible's Recent Encounters, it gathers the newest public logs of up to 24 of the caller's own characters (highest item level first), shows the ten newest with parse and DPS or support uptime, and opens any of the newest 25 in the log panel. Characters Auto-sync saw with Public Log off in the last day are skipped and listed.

### Fixed
- `/raid-log` Log gần đây no longer claims a roster has no public logs when Bible failed for every character (a 429, for one): the previous card comes back with the matching notice, and nothing is cached. It asks Bible about two characters at a time and stops asking once its 45 seconds are up, so other `/raid-log` panels and Auto-sync keep their place in the queue.
- When Bible's table has no CTR column, 🎯 MVP Counter names the STAG leader with `-` instead of "Không ai counter `0`".
- Log gần đây keeps single spaces when a fight has no difficulty, and the jp player menu marks the looked-up character as 検索対象 rather than 検索中 ("searching").
- `/raid-task shared-add expires_at` ends the typed day at midnight in the lead's `/raid-language` timezone (UTC+7 vi, UTC+9 jp, UTC en). A vi or jp lead who typed `2026-10-05` used to see "expires 6 October" and keep the task until 06:59 (vi) or 08:59 (jp) the next morning. Tasks already saved keep their expiry.
- Only a real HTTP 429 from Bible pauses Bible requests now. Looking up a name Bible does not know that contains "ratelimit" (`Piratelimits`, say) used to pause every Bible request for every user for a minute, and anyone could repeat it; a character named like "Logsnotenabled" could also be reported as Public Log off when Bible failed for another reason.
- A Discord error on a click in the `/raid-check` Manager view or the `/raid-bg view` scene browser (a click Discord had already expired, for one) is logged and the session carries on. It used to shut the whole bot down, taking every open panel with it.
- A `/raid-check` 🔄 Refresh roster that finishes after the 5-minute session has closed shows the refreshed roster with the controls still disabled. It used to switch the expired buttons back on, and clicking one ended in "This interaction failed".
- The `/raid-check` Enable / Disable auto-sync button follows the user's auto-sync state once 🔄 Refresh roster or the opening background refresh reloads them, as the roster card already did. It used to keep the label from when the view opened, so a Manager who had just turned auto-sync off was still offered Disable.
- `/raid-schedule-preview` create and Edit time no longer accept a start date that has already passed (`5/6/25 20:00`, or an earlier hour today with the year typed) or a three-digit year (`5/6/202`): they show the invalid-time notice instead of saving a board that locked within a minute and was deleted with its signups at the next weekly-reset sweep. A date without a year still rolls to next year.
- Unlocking a `/raid-schedule-preview` board from Manage after its start time keeps it open; before, auto-lock locked it again within a minute. Unlocking such a board also turns its auto-lock off.
- A `/raid-schedule-preview` board that auto-locks at its start time keeps the 🗓 Board khác của lead switcher; before, the auto-lock refresh dropped that row.
- On a `/raid-schedule-preview` board with more than 25 signups, Kick shows one menu per 25 people so everyone can be kicked; before, signups after #25 were missing from it. Editing a turn no longer removes members the 25-name menu could not list, such as someone who re-joined with another character and moved to the end.
- Pressing End again on a `/raid-schedule-preview` board after the "board just changed" notice no longer reports every comp member as failed: characters whose raid is already complete count as cleared in the summary.
- A post in the raid text channel that tags someone, such as `@Artist act4 hm Soulrano` or a mention after the names, is recorded like the same post without the tag. The mention used to be read as a raid or character name, so the post was rejected with a hint. Role and channel mentions are skipped the same way.
- Artist answers an @-mention that uses a raid word such as "reset" or "hard" without being a raid post, like `@Artist can you reset my stuff`. Such a ping used to get no reply in any channel. In the raid text channel, where the monitor answers it with a hint, she still stays quiet so the author gets one answer.
- Artist's "sleeping" reply to an @-mention follows the guild's `/raid-language` clock, like her bedtime and wake-up posts. A Japanese or English server used to get it on Vietnam time, so she chatted after announcing bedtime and claimed to be asleep after waking up there.
- When a database error stops Local Reader from saving a preview, the page shows HTTP 500 "preview job failed" and the bot logs the error. It used to show HTTP 400 with the raw database error, which read like a problem with the log file. Too many party targets for one source Gate still gets HTTP 400 with its reason.
- Local Reader reads up to 512 of the week's boss, difficulty and character groups, as many as a preview accepts, instead of 200. Rosters of about 25 characters or more silently lost their oldest clears of the week from the preview.
- Local Reader's Sync button stays disabled until the send finishes. When the log file had just changed, the freshness check re-enabled it mid-send, and a second click sent a second preview, so the DM arrived twice.
- The `roster` option of `/raid-set` and `/raid-task` add, remove and clear, and the `action` option of `/raid-task add`, describe themselves in English to Discord clients in languages other than Vietnamese and Japanese, which used to see the Vietnamese text.
- The generic error reply, shown when a command or button fails unexpectedly, follows the user's `/raid-language` instead of always being Vietnamese. When the language cannot be read within a second, it falls back to Vietnamese.
- The DMs for a `/raid-check` Sync and for a Manager turning auto-sync on stay within Discord's embed limits: a large roster lists as many characters as fit and ends with "+N more characters". A big Sync, or auto-sync on a user with many rosters, used to fail to send the DM at all, and the Sync counted it as a failed DM although the progress was saved.
- The `/raid-status` gold view changes the difficulty of an older raid entry that has no stored difficulty of its own, such as one the card shows as Normal from a gate cleared at Normal. Picking Hard there used to do nothing and say nothing, because the pick was compared with the highest difficulty the character's item level allows instead of the Normal on the card.
- On a roster shared with `view` access, the `/raid-status` Task view shows the task toggles disabled, as the Gold view already did, and a task that cannot be saved now gets a warning. Picking a task there used to do nothing and say nothing.
- Paging quickly through `/raid-status`, or a refresh finishing while you page, always leaves one roster's card with that roster's own buttons. A roster whose background was still loading could land its card last with the next roster's buttons, so the gold toggles below acted on a roster other than the one shown; a refresh finishing after the session closed also switched the expired buttons back on.
- A `/raid-status` card whose last roster was removed, or whose only shared roster was unshared, while it was open shows the no-roster notice on the next click. It used to fail on every click with "This button did not run" and keep its buttons until the session ran out.
- Weekly gold counts at most 6 gold earners per roster, as Lost Ark pays. A roster added with more than 6 characters had every character marked as an earner, so `/raid-status`, the gold view, the Local Reader preview and `/raid-remove-roster` summed gold for all of them (1,400,000G for ten characters instead of 840,000G), and `/raid-gold-earner` opened with all of them ticked. When more than 6 are marked, the 6 highest item levels count, the same 6 `/raid-gold-earner` now preselects.
- 🔄 Refresh roster in `/raid-status` and `/raid-check` reports a refresh that renamed the roster after the character it was found through (a roster whose name is not a character on Bible) as updated, under the new name. It used to say the roster could not be found although the refresh had saved.
- `/raid-gold-earner` Confirm on a roster that was removed or renamed while the picker was open shows the roster-not-found notice, and it finds a roster whose stored name differs only in upper/lower case. It used to show a green "saved" card listing nothing, and save nothing.
- `/raid-edit-roster` Confirm on a roster that was removed while the picker was open shows the roster-not-found notice in the user's language. English and Japanese users used to get a save-failure card quoting a Vietnamese error.
- A Manager's rosters refresh from Bible on their own after 10 minutes, as the `/raid-status` "✅ Refresh ready" line already said. The automatic refresh used to wait the regular 2 hours for everyone.
- `/raid-edit-roster` finds a saved roster on Bible when a saved name differs from Bible's only by accents (`Elise` and `Élise`), as the automatic roster refresh already did. It used to report that none of the roster's characters were found.
- While `/raid-log` works on a pick, its card shows the character, log or tab that was picked instead of the menu placeholder, and every button and menu stays locked until the result replaces the card. A request that fails brings the controls back as they were.
- When Chromium runs out of memory while `/raid-log` opens a support's detail view for bD%, the log now opens without bD% instead of failing twice. Later opens of that log skip the support views, so it does not crash the browser again.

## 2026-09-27

### Added
- `/raid-log` (TEST, guild only, no options): a public picker (name search, or the caller's own saved roster) opens a panel on that character's latest public lostark.bible log in NA, captured as the full Damage tab in Bracketed with the encounter details. Only the caller can use it, for 15 minutes: Bracketed/Reset/Refresh, ◀/▶ over 12 team tabs, a player menu whose tabs come as two images, and raid/log menus that load older history up to 250 logs.
- Captures reuse one warm browser for 45 idle seconds, keep images for 5 minutes and get one fresh attempt after a renderer crash. Every action re-checks Public Log, and a character that turns it off loses the panel's controls and image.

## 2026-09-23

### Changed
- A Bible HTTP 429 pauses every Bible request for the `Retry-After` time, capped at five minutes, or 60 seconds when Bible sends none. Requests already queued fail at once with the same rate-limit error instead of each reaching Bible, and the characters caught by the pause no longer log a warning each.
- The `/raid-auto-manage` sync report (after `action:sync`, and the first sync of `action:on`) shows characters as `/raid-status` does: one card per changed character with class icon, item level and a `🟢 Raid · 2/2` row per raid the sync touched, two per line, under `📁 Roster (N)` headers when more than one roster changed. A character that failed is a card in its roster with the reason; when every character fails the card lists the grouped reasons instead. The card also carries the `🔄 Last synced · ⏳ Sync ready` line and the done / partial / pending footer.
- The sync report names why a character failed: Public Log off, not found on Bible, blocked by Bible (HTTP 403) or Bible rate limiting. Only other errors still show the raw message in a code span. When every character fails, the reasons are grouped in that order, and the description points to them instead of listing Cloudflare and "Logs not enabled".
- A post in the raid text channel gets one receipt DM instead of one card per raid. The receipt repeats the post as typed (`💬 act4, final, serca solo Qiaoli`), sums up what was written, and shows each character as a `/raid-status` card with the raids from the post and their progress after the write (`🟡 Act 4 Hard · 1/2` for one gate), under `📁` roster headers when the post spans rosters. A raid that was already DONE keeps its row with ℹ️, and a repeated post now reads as nothing new instead of a green "written" card. A reset on a character below the raid's item level shows the raid by name, since `/raid-status` does not list it. Every row names the raid as `/raid-status` does in the reader's language, so a skipped Kazeros row no longer reads "Final Hard" beside "Kazeros Hard".
- Raid gold follows the new patch: Act 4 Normal and Solo pay 10,000 / 17,000 (was 12,500 / 20,500) and Hard 13,500 / 24,500 (was 15,000 / 27,000); Kazeros Normal and Solo 11,000 / 21,000 (was 14,000 / 26,000) and Hard 16,000 / 32,000 (was 17,000 / 35,000); Serca Normal and Solo 13,000 / 19,000 (was 14,000 / 21,000). Normal and Solo still pay half of it bound. Serca Hard and Nightmare and Horizon are unchanged. Gold is computed when shown, so every view, this week's clears included, uses the new amounts.
- `/raid-check` leaves out characters below item level 1720: no card, no "🔒 Chưa đủ điều kiện" line, and none of their raids in the pending counts, the raid and user dropdowns or the roster list. A roster with no character from 1720 is no longer a page, filtered or not, so `/raid-check` opens on the first roster that has one. `/raid-status` still shows every character.

### Fixed
- The raid view in `/raid-status` and `/raid-check` opens for rosters of 17 characters or more instead of failing with a generic error. Up to 16 characters keep the two-column layout; longer rosters get one full-width row per character, as the gold view does, and a roster past Discord's 25-field cap ends with a "+N character khác" line.
- A signup board with a long waitlist keeps updating. The `⏳ WAITLIST` column lists the first 10 players and a `+N` line for the rest, and the RSVP row names up to 10 players per status. About 15 waiting players used to push the column past Discord's field limit, after which every join, RSVP or kick failed to redraw the board.
- The Local Reader shows Discord names with Vietnamese or Japanese characters correctly. The page decoded the token as Latin-1, so "Trần Văn A" appeared as "Tráº§n VÄn A" in the identity line.
- `/raid-help` has a `/raid-share` section in vi, en and jp: `grant` and `revoke` are Manager-only, `list` is open to everyone, and the notes cover `edit` against `view` and the roster commands that stay with the owner. The command had no help entry since it shipped. A test now fails whenever a routed command lacks a help section.
- The `/raid-bg` page of `/raid-help` describes its options instead of printing raw keys such as `raid-help.sections.raid-bg.optionDescriptions.view`. A test checks every help page in all three languages for leftover keys.
- The `/raid-language` description names all three languages (Tiếng Việt / 日本語 / English), and its default text, shown to Discord clients in other languages, is now English like the other commands. It used to list only Vietnamese and Japanese, in Vietnamese.
- When two players act on the same signup board at the same moment, the click whose save loses the race now says the board just changed and asks for another try, instead of the generic "Có lỗi xảy ra" error. Nothing is saved for that click, as before.
- `/raid-channel config action:set` acknowledges Discord before it saves the channel, posts and pins the welcome and clears old pins. On a slow API the admin used to see "The application did not respond" although the channel, welcome and pin had all been set.
- The daily auto-manage run retries later when a character fails with an error other than a disabled Public Log or a name Bible does not know, even if other characters synced, and it moves the last-sync time only when the run fully succeeds. A day with some characters rate-limited used to count as synced, so those characters waited for the next day. A character Bible does not know now settles the day like a private one instead of taking three more attempts.
- `/raid-check` Sync-all reports users with Local Sync on, no saved roster or only private logs as skipped, and users whose characters all failed for another reason as failed; both used to count as "attempted". The skipped line now gives those reasons instead of a cooldown, which Sync-all never applies, and the button stays disabled while the background roster refresh is still running.
- The sync report's title icon and color follow the outcome: yellow ⚠️ when some characters failed, red ⚠️ when all did. A fully failed sync used to show ℹ️ on a yellow bar, and the first sync of `action:on` always showed 🟢.
- A character name that lostark.bible does not know now fails Bible sync as `lostark.bible has no character "..."` instead of `Could not parse bible metadata (page shape changed?)`. Bible answers such a name with HTTP 200 and a "Character Not Found" page, which the sync read as a changed page layout.
- `/raid-add-roster` and the `/raid-edit-roster` picker say when Bible is rate limiting or blocking (HTTP 403) instead of printing the raw error; other errors keep their text in a code span. The picker no longer calls every fetch failure "Bible offline", and a failed `/raid-auto-manage action:sync` no longer blames Cloudflare or character names for an error that only the bot's own database or Discord calls can raise.
- The raid text channel answers a post with one message where it used to answer per raid. When the author's DMs are closed, the fallback lists every raid of the post in one message instead of one message per raid, and the error hint gathers a character's raids on one line with a single note at the end. Every character named there carries its class icon. A post long enough to pass Discord's 2000-character limit drops whole entries and ends the list with "…" instead of failing to post, and a missing name typed twice in different case is listed once.

## 2026-09-20

### Changed
- The `/raid-status` raid filter lists every Solo raid below the party raids, so the raids a group has to run come first. Each group keeps the usual progression order.
- Local Sync card roster headers carry the changed count in the name (`📁 Clauseduk (6)`) in place of a "6 characters with changes" line, and the "Other characters" field is gone. The card now fills Discord's 25 fields instead of stopping at eight characters, so a 14-character sync over three rosters shows every character.
- Party members a sync reached move to a second embed under the card, in the card's own layout: one group per owner headed by their server nickname and count, then two-column rows with class icon, item level and raid status. Names replace the mentions; an owner with no cached Discord name keeps a mention under an "Unknown member" header. Party entries now store class, item level and owner name when written, so the embed needs no extra roster reads.
- The **Sync-check all** report card carries its counters as inline fields instead of six stacked lines. `🔍 Checked`, `🟢 New data` and `⚠️ Failed` always render; `⚪ No new data`, `⏳ Skipped`, `🆕 New gates` and `📩 DMs sent` appear only when they are not zero, and the rows pad to a multiple of three. A clean run is one row of three fields. The shape follows the LoaLogs scan-result card.

### Removed
- `/raid-check` drops **Edit progress** and **Xem tasks**. The Edit progress flow (raid, user, character and status selectors plus the member DM) and the read-only Manager task view are deleted with their strings and help notes. It was the only way for a Manager to write progress for another member's Public Log OFF characters; that progress now comes from the owner through `/raid-set`, the text monitor or Local Sync.

### Fixed
- **Sync-check all** stays in every `/raid-check` view, including one filtered to a single user, where the full button row used to push it out. Navigation, the auto-sync toggle, Refresh roster and Sync-check all now share one row, so Refresh roster is no longer dropped when the auto-sync toggle shows, and the unfiltered overview has room for the 📋 teams dropdown again.
- The sync report no longer claims success when nothing synced. Its title and color follow the outcome: green when every user came back with data, yellow when some were skipped or failed, red when all of them failed. It used to stay green and say "Ngó logs xong rồi" even with a full page of failures. A run where nothing synced points at `/raid-set` instead of telling the Manager to reopen `/raid-check`.

## 2026-09-19

### Changed
- A confirmed Full Local Sync now propagates party progress to every registered roster, not only to owners with Local Sync or Bible Auto Sync on. The remaining guards are unchanged: the target raid must have no current-week progress, each source Gate reaches at most 15 targets, and the source Gate must apply first.

### Added
- The Local Reader preview names the party members registered with Artist that a Full Local Sync would also reach, with the raids and gates they share with your clears. `preview-summary` finds them with the same roster lookup and source-clear checks as the stored preview job, and returns character names only, never their owners.
- A synced Local Sync card lists the party members Sync also wrote to: each character with the raids and gates it received, and its owner. The list is read from the stored apply result, because those characters live in other owners' rosters, and it appears only on the applied card.

## 2026-09-17

### Changed
- Local Sync cards open with a step tracker (Read log › Preview › Sync) in place of the Status line, and each state keeps one sentence that names only the controls the card has. Closed previews (cancelled, replaced, expired, failed) no longer list totals, characters or the roster picker, and a preview that adds nothing drops Sync and Cancel. The "Sync complete" counts line is gone; a synced card mentions rejected log entries only when there are some. Side colours mean one thing each: yellow asks for another Sync, grey is closed, red is a failure a retry cannot fix.
- A Local Sync card narrowed to one roster keeps that roster's name and says Sync still writes every roster. Past eight characters, the closing line says Sync covers the rest and points at the roster filter when the card has one.
- A synced Local Sync card lists what it wrote in the same two-column rows as the preview, read from the current roster. When that roster no longer holds those gates (a weekly reset, a manual reset, a changed difficulty, or a `/raid-status` session opened before the sync), the card keeps the plain gate list.
- `/raid-status` button notices: a button that fails gets its own notice instead of borrowing the Refresh progress one; Refresh progress confirms with one fixed line; New link and Solo Local Reader share one "server not configured" sentence; and the Local Sync entry in the view dropdown says what the view does.

### Fixed
- `/raid-status` no longer puts the signed Local Reader link in a public message. Bible Auto-sync viewers, whose `/raid-status` is public, open the reader through the private **Solo Local Reader** button; before, anyone in the channel could use their token.
- A synced Local Sync card keeps listing what it applied. It re-projected the preview onto the already-written progress, so "Sync complete" sat above "Nothing new" and zero totals. A write error before a successful retry no longer discards the stored preview the card reads.
- Retrying a Local Sync preview after a write error keeps what the failed attempt wrote. Party members still receive those gates, and the synced card counts them as updated instead of already present.
- A Local Sync apply that fails after writing gates keeps those writes on the preview, as a write error already did. A database error while authorizing party propagation sent the preview back for a retry that found the gates already present, so party members never received them while the card reported a successful sync. A failure in the final write now returns the preview for a retry too, instead of leaving it stuck syncing until the two-minute lease lapsed.
- Sync, Cancel or Refresh in a Local Sync DM no longer puts a line above the card that repeats its result. A DM that already carries that line loses it on its next edit.
- A Local Sync roster filter left from an earlier preview no longer empties the card. `/raid-status` drops the filter when a different preview loads, and a filter that matches no changed roster shows every changed roster again.
- A database error behind a `/raid-status` button no longer shuts the bot down. The card stays as it was and the clicker gets a retry notice; Local Sync apply, cancel and refresh now report database failures instead of redrawing stale job state.
- `/raid-add-roster` Confirm now blocks a second account for a Bible roster that a concurrent session already saved. The command stored the roster names under the wrong session key, so this guard never ran.
- A waitlister promoted when someone RSVPs tentative or absent is pinged in the board channel, as the kick flow already did. The ping was ephemeral, so only the clicker saw it.
- A failed whisper confirmation in the raid monitor channel no longer stops the rest of the message handling, so the source message is still cleaned up and the pending hint cleared.
- `/raid-channel config` answers an unknown action with the list of valid actions instead of leaving the interaction to time out.

## 2026-09-12

### Changed
- Task additions and removals now share one access, retry, and reply lifecycle. Character and roster task removal reuse the same mutation flow without changing their targets or notices.
- Auto-manage enable/reset share confirmation handling, and enable reuses its no-roster and initial-report paths.

### Fixed
- Bible results arriving after a weekly reset cannot restore the previous week's gate progress. The shared apply path honors the fresh document's reset cursor, including save retries.
- Concurrent MongoDB callers share connection, DNS fallback, and index setup; reconnects no longer accumulate event listeners.
- `/raid-auto-manage reset` now clears daily sync leases, retry backoff, and completed-day state. Each background attempt has a unique lease token, preventing an old worker from writing after a reset and a new same-day attempt, even when both attempts use the same counter value.
- Switching to Local Sync cancels in-flight Bible writes at commit, including save retries and initial Auto-sync activation. Atomic mode updates invalidate stale document saves, and conflicting first-time enables return a mode conflict instead of a duplicate-key error.
- Failed Discord acknowledgement now releases the acquired manual sync or enable slot, so a failed interaction cannot leave sync permanently busy.
- Side-task and shared-task additions, removals, and clear confirmations recheck shared edit access on every save attempt. Revoked access cannot keep writing to the previously resolved owner or redirect the command to another roster owner.

### Added
- Managers can use **Sync-check all** from the `/raid-check` overview to pull Bible raid progress for every Auto-sync roster across all raids. The action skips Local Sync users, checks current opt-in again before gathering, and uses the existing sync locks and retry-safe write service.

## 2026-09-04 (Full Local Sync propagates party progress)

### Fixed
- The Vietnamese `/raid-remove-roster` cards said "4 character**s**". The handler passed an English plural suffix for every locale, and Vietnamese does not mark plurals with a suffix. Japanese had already dropped the token; only Vietnamese still carried it.
- A target roster write failure now keeps the preview retryable under the distinct `party_write_error` reason, so the initiator sees that completed writes were retained and only party propagation remains instead of receiving the generic database-write message.

### Changed
- The `/raid-remove-roster` cards say more without becoming a report. Both keep their notification shape - title, a couple of lines, footer, no fields - with four changes: the roster or character name reaches the **title**, so a collapsed card still says what went; the removal card names the **gold lost with the roster**, because "all raid progress is gone" is an abstraction and a number is not; the re-add command moves to the **footer** where RaidManage keeps the next step, freeing the description; and the character card **names the survivors** instead of counting them, since "3 characters left" only sent the reader to `/raid-status` to find out which three. Gold is summed before the delete from data already in hand, so nothing extra is fetched.

### Added
- Confirming a **Full Local Sync** preview now applies the same cumulative Gate progress to party members found in the encounter's `players` snapshot when their character exists in Artist's roster database and their owner currently has either Local Sync or Bible Auto Sync enabled.

### Safety
- Party propagation is untouched-only: if any Gate of that character's raid already has current-week progress, Artist ignores the character entirely and does not count, replace, or extend that progress. The write path re-checks both sync opt-in and untouched state against a fresh User document immediately before saving.
- Every party row must match the exact source character, boss, difficulty, and clear timestamp stored in the preview, and propagation is authorized only after that source raid/Gate was successfully applied. Solo Local Reader never propagates party progress.
- Artist now states the remaining trust boundary explicitly: party membership comes from the client-readable `players` snapshot rather than cryptographically attested evidence. The server caps each evidenced source Gate at 15 propagated targets, while retaining the existing source-apply, target-consent, and untouched-progress guards.

### Performance
- The browser sends only the highest actionable Gate per participant/raid/mode. The server resolves all matching characters through one case-insensitive multikey index query, groups work by roster owner, and saves each owner's eligible characters in one batch. Durable authorization lets a transient target write retry without repeating successful target writes.

## 2026-08-10 (Local Reader follows live database revisions)

### Changed
- A remembered `encounters.db` handle is now watched continuously: native file events are used when Chromium exposes them, with lightweight SQLite-header polling plus focus/visibility catch-up as the reliable fallback. Burst writes settle into one refresh, failed reads retry automatically, and the selected-file timestamp updates with every committed snapshot.
- Preview builds are latest-only. A newer database revision aborts or supersedes older SQLite/roster work, and Local Reader checks the stable on-disk revision again immediately before creating the Discord preview so stale deltas cannot win a race.
- The wa-sqlite runtime and streaming VFS are reused across refreshes instead of recompiling WASM for every database commit. WAL-mode files are detected and fail closed at send time because a lone `encounters.db` handle cannot verify uncheckpointed sidecar data.
- The visible-tab fallback now probes every 300 ms and settles a revision for 120 ms, keeping its normal detection budget below half a second without reading beyond SQLite's 100-byte header. Catalog, roster, and SQLite preparation also overlap instead of waiting in a serial chain.
- Sending an unchanged preview no longer forces another SQLite scan and roster request: one current header probe is enough, while changed files still settle, rebuild latest-only, and receive a final post-query revision check.
- `POST /api/local-sync/preview-job` now returns as soon as the job is durably stored. Discord rendering and DM delivery continue in the background using the job and User snapshots already loaded by the endpoint, and Local Sync Discord controls reuse User reads wherever no apply mutation occurred.

### Tests
- Added deterministic coverage for same-size SQLite commits, burst coalescing, stable-file reads, latest-only execution, refresh retry, recovery after a transient settle read failure, the sub-500 ms fallback budget, no-wait HTTP acknowledgement, and snapshot reuse across Discord delivery.

## 2026-08-09 (Local Sync lives only in raid-status)

### Removed
- The standalone `/raid-sync` slash command is gone. Open `/raid-status` and choose **🗃️ Local Sync** to review, apply, cancel, refresh, or reopen Local Reader previews.

### Changed
- Bot help, Local Reader recovery hints, and Local Sync setup copy in Vietnamese, English, and Japanese now point exclusively to the `/raid-status` Local Sync view. The durable DM preview buttons and the internal `/api/raid-sync` endpoint are unchanged.

## 2026-08-08 (Local Sync card shows only what changes)

### Changed
- The Local Sync preview card now lists **only the characters this sync changes**, and inside them only the raids it changes, in the `/raid-status` gold-view shape: two inline character cards per line, each a header plus one `icon · raid · gate progress` line. A preview that touches 2 characters no longer renders a 24-character roster listing for them to hide in.
- That fits every roster on one card, so roster paging is gone. **◀ Trước** / **Sau ▶** are removed and the three preview actions plus **Mở Local Reader** collapse into a single button row.
- The roster dropdown became a filter rather than a pager: it lists only the rosters this preview touches, appears only when there is more than one, and **Tất cả roster** (the default) shows them all.
- Change totals moved out of embed fields and into the description, next to scope and status. Three inline fields rendered as a three-across row, which fought the two-across character cards.
- A preview that adds nothing beyond what is already recorded now says so on the card instead of rendering an empty body.

## 2026-08-08 (Local Sync roster controls match the raid view)

### Changed
- The Local Sync preview card's roster picker is now literally the `/raid-status` one: same builder (`buildStatusRosterFilterRow`), same options, same labels. It opens with a **📂 Tất cả roster (x chưa clear · y đã xong)** entry and gives every roster its own counts, instead of listing bare roster names. Only the customId namespace differs. The counts read off `accountsAfterSync`, so they describe each roster as it will look once applied, matching the fields above them.
- The dropdown moved below the buttons, where `/raid-status` keeps its own roster dropdown.
- Roster paging swapped its bare ◀/▶ icons for the labelled **◀ Trước** / **Sau ▶** buttons the raid view pages with, sharing the same locale keys so their wording cannot drift apart.
- Picking **Tất cả roster** lands on page 1 without pinning a roster, the same distinction `selectedRosterIndex` makes in the raid view. Stepping with the arrows pins the page it lands on.
- The card's buttons split by what they do rather than by what fits: paging and **Mở Local Reader** share the top row because both move you somewhere, and **Đồng bộ** / **Huỷ** / **Làm mới** get the row under it because they act on the preview.

### Fixed
- **Solo Local Reader** could be appended into the roster dropdown's row in the `/raid-status` sync view. Discord rejects a row mixing a select with buttons, so a Solo user with a multi-roster preview would have hit a failed render; the button now opens its own row.

## 2026-08-08 (Local Sync card body reuses the raid view)

### Changed
- The Local Sync preview card now renders its body in the `/raid-status` raid-view format: one character per inline field, every raid on its own line with the same icons, gate counts and 🔒 gold-slot marks. It is genuine reuse rather than a lookalike · `projectSummary` now returns `accountsAfterSync`, characters whose `assignedRaids` already reflect the applied preview, so `getStatusRaidsForCharacter` and `formatRaidStatusLine` run on them unchanged.
- Raids this preview is about to flip are marked ✨. The raid view has no such concept because it shows what is; this card shows what is about to be.
- Multi-roster previews get a roster picker plus ◀/▶ buttons and render one roster per page, the way `/raid-status` pages through rosters. Discord forbids mixing a select with buttons in one row, so the arrows sit at the head of the action row and disable at each end. The jobId rides in the customId and the page in the select value, so it needs no session state and behaves identically on `/raid-sync`, on the DM preview, and inside the `/raid-status` sync view.
- Previews stored before this change keep working: a projection without `accountsAfterSync` falls back to the old delta-only list.

## 2026-08-08 (Local Sync card header)

### Changed
- The Local Sync card header now follows the same grammar as the `/raid-status` views it sits next to: every data line opens with an icon and a bold label, and the sentence telling you what to do next carries no icon and comes last.
- The status line's icon tracks the state (⏳ awaiting, 🔄 syncing, ✅ synced, ✖️ cancelled, 🔁 replaced, ⌛ expired, ⚠️ failed), so the card's condition reads before the words do.
- The expiry moved out of prose into a labelled `🕐 Hết hạn:` line. Discord renders `<t:…:R>` in the viewer's own client language, so the old sentence came out as "Preview hết hạn in 2 hours." with an English fragment mid-clause; i18n cannot fix that, but a label turns it into data.

## 2026-08-08 (Local Reader spacing, raid-status button grouping)

### Changed
- `/raid-status` in local-sync mode regroups its buttons by where they take you. Paging, **Cập nhật tiến độ** and **Refresh roster** share the navigation row because they act inside Discord; **Mở Local Reader** and **Tạo link mới** move to a row of their own because they send you out to the browser. Row count is unchanged, so nothing gets pushed past Discord's five-row cap. Bible auto-sync mode keeps its existing single row.
- Local Reader section headings sat 26px above the line under them, which read as a missing line. Now 14px, with the first element after a heading no longer adding its own top margin.
- Section ledes were capped at 62ch and broke mid-clause, leaving a gap to the right of the first line. Widened to 76ch with balanced wrapping.

### Fixed
- The "no clears this week" state was a bare sentence marked `.status-ok`, so an empty result rendered in success green. It is now a ruled block matching the rest of the page, and the copy says something useful instead of saying "nothing to sync" twice: the Solo-scope version explains that party clears are bible auto-sync's job, which is why nothing appears here.

## 2026-08-08 (Local Sync first-run card)

### Changed
- In the `/raid-status` Local Sync view, action buttons now sit above the view dropdown instead of below it. The card exists to act on a preview, so apply / cancel / refresh and the reader links belong next to the text describing them; the dropdown is navigation and moved to the bottom.
- `Solo Local Reader` now also appears in the Local Sync view as a second way in. It only builds for bible auto-sync users, so nothing changes for full local-sync users.
- The "no preview yet" card was rewritten in all three locales, in Artist's own voice and with an icon leading each line. It now explains what Local Reader is, states plainly that `encounters.db` never leaves the user's machine, numbers the three steps, and says which step actually writes raid progress. Link and preview lifetimes (30 minutes, 2 hours) are stated instead of assumed.

## 2026-08-08 (Local Reader editorial restyle)

### Changed
- Local Reader web companion restyled from HUD console to printed page. The masthead is a centred nameplate under a double rule, section headings are letterspaced caps with the leading numeral pulled up to chapter size in serif, and each section's opening line is set as an italic standfirst.
- Dropped the `//` kickers and the retrofuture corner brackets. Plates are framed with an inset double rule instead; the pulsing status LED on the sync receipt is now a printer's fleuron.
- Character entries, the statistics band, and the four result cells lost their filled boxes in favour of rules, so the page reads as one document rather than stacked panels. The raid-first view got the same treatment.
- Palette hue moved from blue-grey to brown at the same darkness, which lets the signature amber read as brass ink. Added a three-step surface ladder (`--surface-1..3`): four box levels nest inside each other and previously all resolved to the same `#1d2024`.
- Container widened 740px to 840px so the character grid fits three columns, `Chọn file` demoted to an outline button so it stops competing with `Gửi sang Discord`, and the badge/counter faces folded onto the declared `--font-mono` instead of a second hard-coded mono stack.

### Fixed
- The Fraunces font request now includes the `ital` axis. The restyle sets italic serif in six places (subtitle, section ledes, week range, summaries) and the previous URL shipped only the roman, so the browser was synthesizing a mechanical shear instead of drawing the real italic.

## 2026-08-08 (Local Sync as a /raid-status view)

### Added
- `/raid-status` view dropdown gains a fourth entry, **🗃️ Local Sync**, rendering the `/raid-sync` console inside the status message. Apply, Cancel, Refresh, and the Local Reader link all work there, and switching back to Raid/Side tasks/Gold keeps the same message.
- The option is always listed because Discord cannot disable a single select option. With no sync mode enabled it opens a card explaining how to turn one on, and shows no action buttons.

### Changed
- After Sync, Cancel, or expiry, `/raid-sync` hands off to `/raid-status` already on the Local Sync view instead of the raid page with a one-line result banner. A preview still awaiting review keeps the standalone console, whose globally routed buttons outlive the 10-minute status collector.
- Applying a preview from the status view reloads the merged account list before redrawing, so the Raid and Gold views do not show pre-apply data.

### Fixed
- `/raid-status` help in all three locales claimed two views when there were three; it now lists all four.

## 2026-08-07 (Discord-first Local Sync)

### Changed
- Local Reader no longer writes raid progress from the web page. It reads `encounters.db` locally, sends only cleared-encounter deltas, and stores a two-hour preview job. The legacy direct-write HTTP route is no longer exposed.
- New private `/raid-sync` console and DM confirmation show the exact characters, raids, and newly changed gates before applying. Sync, Cancel, and Refresh buttons are globally routed, owner-checked, atomic, and remain usable outside the short `/raid-status` collector session.
- `/raid-sync` now keeps the durable console only while a preview still needs attention. Once there is no pending review, or immediately after Sync/Cancel, the same message hands off to the complete `/raid-status` session instead of rendering a second long summary UI. Running `/raid-sync` again creates a new DB-backed status session rather than reusing the previous message snapshot.
- The Local Sync status control is now labelled **Refresh progress** and explicitly reloads the latest DB-backed raid state before redrawing the embed.
- Pending previews are re-projected from the latest User state whenever the console opens or refreshes. Interrupted apply jobs recover after a short lease, transient write failures stay retryable without discarding successful writes, and stale/cleaned-up buttons resolve to the newest preview or a fresh Raid Status session.
- The browser keeps its `FileSystemFileHandle` in IndexedDB, so the file is normally selected once. A browser that revokes persistent permission asks for one Restore click; the raw SQLite file is never uploaded.

### Added
- Persistent `localsyncpreviews` jobs with expiry, supersede semantics, token fingerprinting, delivery receipts, and idempotent Discord apply. If DMs are blocked, the job remains available through `/raid-sync`.

## 2026-08-07 (Chaos Gate / Field Boss reminder)

### Added
- `/raid-announce` now includes the opt-in `world-event-reminder` type. It posts five minutes before each Chaos Gate or Field Boss hourly slot, can target the monitor channel or an override channel, and combines the overlapping Sunday events into one message.
- The one-minute reminder scheduler reuses the existing UTC-4 shared-task presets, catches up when the bot starts inside the T-5m window, and atomically deduplicates each guild/spawn. The new high-frequency type defaults to OFF for both existing and new guilds.

### Fixed
- The `/raid-announce` `action` field now uses five immediate Discord choices instead of a Mongo-backed autocomplete, so **Turn notifications ON/OFF** no longer fails to load when the database is slow. A no-DB fallback remains for clients temporarily holding the old command schema during redeploy.

## 2026-08-05 (Artist voice pass and @-mention replies)

### Added
- Artist answers when you @-mention her, anywhere she can read. The reply is chosen from one of eleven context buckets: a bare mention, greeting, thanks, praise, being called a cat, a help or status request, a question, plus two context buckets that outrank content - `spam` when you ping again inside the 60s window, and `sleeping` between 03:00 and 07:59 Vietnam time, matching her existing bedtime announcement. Each bucket carries nine phrasings per language.
- `tPick(key, lang, vars, opts)` alongside `t()`: a key whose value is `{ variants: [...] }` resolves to one member at random, everything else passes through unchanged so pools can be adopted one call site at a time. Selection accepts an injected index or RNG so tests can render every variant.
- `test/locale-invariants.test.js` guards the locale files: key-set parity across vi/en/jp, per-key placeholder SET parity, variant siblings sharing their placeholder set, pool shape, no em-dash, and no italic stage directions.

### Changed
- 594 lines of Artist's copy across vi/en/jp now rotate between several phrasings instead of repeating one sentence, spread over 44 pools per language. Covered: raid-status sync results, roster and local-state refresh, the gold-receive toggle, the raid-clear parser's update and reset summaries, the spam warning, the whisper ack, the auto-manage sync report and auto-sync toggles, side-task add/remove, shared-task add/remove, roster-wide task add, schedule kick/add/delete, share grant/revoke, the raid-check refresh and sync titles, and the eleven mention buckets. raid-channel, raid-help, raidBg and auction are left single-string on purpose: they are once-per-setup surfaces where rotating phrasing costs three translations and buys nothing noticeable.
- Warmth now tracks the moment rather than being sprinkled. A tilde stays on genuine payoffs and is dropped from the 22 lines where Artist had failed or the user's work was lost - a save that did not persist, an expired picker session, a sync that could not reach Bible, a permission refusal. Ordinary input validation keeps its warmth on purpose: an oversized image is a normal boundary, not a failure.
- The uniform `Đã <verb> <object>` template that opened 35 Vietnamese titles now leads with the outcome or the object instead. One is kept deliberately: `Đã xong` stays as a dropdown label paired against `Chưa clear`.

### Fixed
- Removed 14 em-dash characters from the locale files and rewrote `raid-announce previewMissing`, which was both italicised and left untranslated in Vietnamese.

## 2026-07-30 (auto-sync: autonomous daily retries)

### Fixed
- Daily Bible Auto-sync no longer treats opening `/raid-status` as proof that synchronization finished. Every opted-in roster remains eligible independently of command activity, transient Bible failures retry automatically with bounded backoff, and a short database lease prevents duplicate workers from processing the same user.
- Successful, all-private, no-actionable, and retry-exhausted outcomes are stored separately. All-private rosters retain the existing low-frequency reprobe/nudge behavior instead of being hammered by transient retries.

## 2026-07-18 (raid-status: equivalent-mode filter identity)

### Fixed
- The `/raid-status` raid dropdown now groups a queued Normal -> Solo or Solo -> Normal switch under the chosen equivalent mode. The dropdown, roster pagination, and rendered character filter share the same key, so a completed old-mode entry no longer remains as a selectable ghost raid after every matching character has moved to Solo. True difficulty changes such as Normal -> Hard still remain on the current mode until weekly reset.

## 2026-07-16 (Solo text updates and progress-count separation)

### Added
- The raid-channel text monitor accepts `Act4 Solo <character>` (plus Japanese `ソロ`) for Act 4, Kazeros, and Serca. Supported Solo syntax is now documented in the configured-channel response, welcome pin, `/raid-help`, and README; Horizon Solo is rejected by the shared catalog validation.
- `/raid-set` autocomplete coverage now locks in the three supported Solo choices, while `/raid-check` and its Edit progress flow continue to hide Solo by design.

### Changed
- `/raid-status` keeps Solo raids and their pending counts in the raid dropdown and character cards, but excludes Solo from the all-raids, roster, header, and footer pending/success totals. Solo gold remains identical to Normal and is not changed by this progress-count rule.

## 2026-07-15 (auto-sync: Solo Web Companion)

### Added
- Bible Auto-sync users can open a private Solo Web Companion from `/raid-status`. The public status message exposes only an owner-checked interaction button; the signed browser link is created inside a dismissible ephemeral reply.
- Companion tokens now carry an enforced sync scope. Full Local Sync keeps its existing all-mode behavior, while the Auto-sync companion reads, previews, and submits only explicit local `Solo` encounters.

### Fixed
- Solo-scoped writes are checked again against the fresh user document and cannot replace positive current-week progress stored under another difficulty. The browser preview now marks that conflict as non-syncable instead of promising a mode reset. Previous-week timestamps no longer block a current-week Solo clear.
- The Solo browser query filters by difficulty before grouping and limiting rows, reducing local database work without changing the full Local Sync path.
- Newly scoped companion links must match the currently persisted token, so disabling or switching sync modes remains a hard revocation even if the mode is enabled again before the signed URL expires. Legacy pre-scope links retain their bounded compatibility window.

## 2026-07-15 (local-sync: explicit Solo difficulty)

### Fixed
- Local Sync now treats LoaLog's local `encounter_preview.difficulty = "Solo"` as a first-class mode even when the roster was previously set to Normal, so the web preview includes the clear in the sync payload instead of dropping it as a manual-only mode.
- Solo is available only on the Normal-difficulty raids Act 4, Kazeros, and Serca. Horizon keeps its Level 1/2/3 family and no longer exposes a synthetic Solo option; legacy Horizon Solo entries normalize to Level 1 without losing gate timestamps or gold overrides.
- Empty, unknown, or raid-incompatible local difficulties are skipped instead of being guessed as Normal. The online Auto Sync path is unchanged.

## 2026-07-08 (raid-check: all-mode status filter)

### Added
- /raid-check all-mode gains a status filter (All / Pending / Success). A raid with some but not all gates cleared reads as Pending; only a full clear is Success. It composes with the existing user and raid filters, and an active status filter hides ineligible characters the same way an active raid filter does. Progress counts still exclude gold-locked raids, and Solo raids stay hidden.

## 2026-07-08 (raid: Solo mode, raid-check visibility, interaction-ack hardening)

### Added
- Solo mode on every raid: a manual-only alias of Normal that reuses Normal's item-level floor and gold (base, bound, and unbound) while keeping its own stored key and localized label. Auto-eligibility never selects it (`manualOnly`), and both sync paths (bible reconcile + local-sync apply-roster) run `preserveManualRaidModePreference`, so a sync reporting Normal no longer overwrites a manually-set Solo.
- The /raid-status difficulty dropdown renders a Normal <-> Solo switch as a lateral move (`↔️`) instead of an upgrade or downgrade, since the two share one tier.
- Solo raids are hidden from /raid-check (a solo clear needs no team comp) via a new raid-check visibility filter that strips Solo entries without mutating the shared requirement map. Applied to the all-mode aggregate, the raid page, the command entry, and the teams view.

### Fixed
- Discord 3-second interaction timeouts: the /raid-check command, its denied-user button, sync, and edit paths, plus the local-sync stuck-nudge button, now acknowledge or defer BEFORE any language lookup, state read, token mint, or snapshot DB work.
- The weekly-reset scheduler no longer stacks ticks; an interval fires only once the previous tick has finished (`createNonOverlappingIntervalRunner`).

### Changed
- /raid-status sync reuses the freshly loaded seed document instead of issuing a second Mongo read when the snapshot is already current; a week change still enters the retry write path.

## 2026-07-08 (raid-check: sync gold-receive state with raid-status)

### Fixed
- /raid-check pending + progress counts now exclude raids a character turned gold off on (goldReceives === false), matching /raid-status. The per-char card still lists those raids with the trailing lock; only the counts (per-raid dropdown, per-user pending, progress totals) drop them, via the shared countable-progress filter + buildAccountPageEmbed's getProgressRaidsFor hook.

## 2026-07-08 (raid-profile: remove subsystem)

### Removed
- Removed the retired raid-profile subsystem end to end: slash command/component wiring, profile snapshot/encounter models, local-sync profile-session/profile-upload endpoints, bible profile-light builders, Web Companion profile-import UI/modules, profile locale keys, and dedicated profile tests are gone.
- Local-sync now shrinks the signed URL token after successful `/api/raid-sync` writes again, because there is no chained profile upload to keep the token open for.

## 2026-07-08 (raid-status: set raid difficulty from Gold view)

### Added
- `/raid-status` Gold view now has a per-character difficulty dropdown. If the selected raid has not run this week, the mode changes immediately; if it already has clears, the bot queues `pendingModeKey` and applies it during the next weekly reset.
- Each dropdown option carries a directional emoji (up = harder, down = easier, back = cancel a queued change) plus a description line showing the current mode, the target mode, whether it applies now or after reset, and the mode's weekly gold, so the bold label stays a clean `Raid -> Mode`.
- Renamed the Gold view to "Gold & difficulty" (view-toggle option, its description, and the embed title, across vi/en/jp) so the difficulty dropdown is discoverable from the view list instead of hiding behind a gold-only name.
- Raid progress lines and the Gold view show a `-> Mode (after reset)` marker while a mode change is pending, and the pending field survives assigned-raid normalization so sync and roster refresh paths do not wipe it.
- Weekly reset applies queued modes through the existing reset chokepoint, drops no-longer-eligible queued modes, and avoids relabeling preserved current-week clears.
- Auth follows the existing gold toggle path: owners and edit-share viewers can write; view-only shares cannot.

## 2026-06-12 (raid-status: split bound gold into its own bucket, not an overlapping subset)

### Changed
- Gold figures across raid-status (per-character card, per-account + cross-roster rollups, and the dedicated gold view) now show the tradeable (unbound) and roster-bound buckets as DISJOINT amounts instead of "total + bound-subset". Before, `💰 138,000G · 🔒 50,000G khóa` meant 138,000 already INCLUDED the 50,000 bound - easy to misread as additive. Now `💰` carries only the tradeable share and `🔒 ... khóa` the bound share, so the two sum to the total (`💰 88,000G · 🔒 50,000G khóa`). Also fixed the per-character card under-counting bound gold: it used the whole-raid `goldBound` flag, which missed the bound half of reduced-normal raids - it now uses the per-raid `earnedBoundGold` split like the rollups do. Locale strings unchanged (only the numbers passed in). 918 tests green.

## 2026-06-12 (raid-status: raid-view lock follows gold-slot state, not bound-ness)

### Fixed
- The trailing 🔒 on the main progress view (and /raid-check, shared `formatRaidStatusLine`) was keyed on `goldBound`, so a bound raid kept its lock even after being force-included to receive gold - and the raid it bumped out of the gold cap showed no lock. It now follows `goldReceives`: the lock marks the raid that is NOT taking a gold slot this week (the gold you won't actually get). Force Horizon on and the lock moves off Horizon onto the bumped Act 4, matching what the player just did. Bare-raid callers (no gold-slot data) get no mark. 918 tests green.

## 2026-06-12 (raid-status + raid-check: order the raid filter by progression)

### Changed
- The raid-filter dropdown ("Tất cả raids") no longer sorts by pending count, which scattered raids by backlog and split a raid's modes apart (e.g. Serca Normal at the top, Serca Hard four rows down). It now follows canonical progression - Act 4 -> Kazeros -> Serca -> Horizon, and within each raid Normal -> Hard -> Nightmare - so modes of the same raid sit together and the list reads predictably. Shared `compareRaidModeOrder` helper in `raid-catalog.js` drives both the `/raid-status` filter and the `/raid-check` all-mode filter. 906 tests green.

## 2026-06-12 (raid-status: 🔒 means only bound gold in the gold view)

### Changed
- The gold view's non-receiving lines no longer use the lock as an "excluded" marker. Before, a force-excluded UNBOUND raid (e.g. Act 4 Hard dropped to free a slot for a bound raid) rendered `🔒 Act 4 Hard - không nhận gold`, while the raid view never locked it - so the two views disagreed. The lock is now reserved for roster-bound gold everywhere: an unbound raid that is turned off or pushed past the cap renders neutral `⚪`, and 🔒 appears only on bound raids (`🔒 Horizon Level 2 - locked`, and `💰 #N ... - 🔒 amount` when forced). This keeps the gold view, the main progress view, and /raid-check (shared `buildAccountPageEmbed`) all using one 🔒 = bound-gold convention. 904 tests green.

## 2026-06-12 (raid-status: bound-gold lock on the main progress view)

### Changed
- The main `/raid-status` progress view now appends a 🔒 after the gate count on raids whose gold is roster-bound (`⚪ Horizon Level 3 · 0/2 🔒`), so the player can tell at a glance which raids don't feed the account's tradeable weekly gold. Unbound raids are unchanged. Mirrors the 🔒 = bound-gold convention used in the gold view. 903 tests green.

## 2026-06-12 (raid-status: forced bound gold reads as a normal gold line)

### Changed
- A force-included bound raid in the "Gold nhận" view no longer shows the confusing `🔒 #1 Horizon Level 3 - 50,000G · locked ép nhận gold` tail (two tags - `boundShort` "· locked" + `manualOn` "ép nhận gold" - mashed together, with "locked" colliding with the same word used for auto-skipped raids). It now reads like any receiving line - `💰 #1 Horizon Level 3 - 🔒 50,000G` - with the lock moved to right before the amount to flag that the slot's gold is roster-bound. The leading 💰 stays consistent so forced raids never look excluded. Convention is now: leading 💰 = receiving, leading 🔒 = not receiving, 🔒 before the amount = bound gold. Dropped the now-unused `boundShort` + `manualOn` locale keys (vi/en/jp). 902 tests green.

## 2026-06-12 (raid-status: fix gold-receive toggle not persisting)

### Fixed
- The `/raid-status` "Gold nhận" toggle (force-include a bound raid / exclude a slot, and the 3/3 replacement picker) saved nothing: clicking confirmed ("đã chuyển gold...") but the icon + locked reason never changed and the data stayed put. Root cause was a Mongoose write bug - `goldOverride` is a dynamic field on the strict:false `assignedRaids` subdoc, and assigning it straight onto the live subdoc (`subdoc.goldOverride = x`) bypasses the setter, so the value never reaches `_doc` and is dropped on serialize. Fixed by rebuilding the raid entry as a plain object and re-assigning it (forces a re-cast that carries the field through). Both the direct toggle and the include/exclude replacement now persist. The old unit tests passed because they mocked the doc as a plain object (no Mongoose serialization); added two regression tests that drive a real `User` document and assert via `toObject()`. 902 tests green.

## 2026-06-06 (raid-status: gold layout - own-line rollup + earned-only per-char)

### Changed
- Fixed the gold lines crowding once the bound tail was added. The cross-roster rollup gold moves to its **own line** (it was crammed onto the char/raid-count line, which then wrapped the bound onto an orphan line). Per-character cards (narrow 2-col) now show just the gold **actually earned** (`💰 79,500G`, not earned/total - the per-card 2/2 raid lines already convey completion), with the roster-bound amount inline (`💰 79,500G · 🔒 37,500G khóa`) - it fits on one line once the /total half is gone. i18n vi/en/jp (`goldRollup`; dropped the now-unused `allAccounts` goldTail). 1459 tests green.

## 2026-06-06 (gold: normal-raid gold halved + roster-bound)

### Changed
- Normal-mode raid gold is now halved and roster-bound (Smilegate's anti-inflation change); hard/nightmare stay full + tradeable. Modeled declaratively in `raid-catalog.js`: the base (intrinsic) gold is preserved and a `boundGold: { factor }` modifier applies the cut + bound flag, so a future round of cuts is a one-field edit (not a re-hardcode that loses the original). `getGoldForGate` applies the factor; new `isGoldBound`. The gold rollups (`summarizeCharacter/Account/GlobalGold`) now carry an earned/total **bound-vs-unbound breakdown** (grand totals keep their shape for back-compat), and `/raid-status` surfaces the bound portion (`🔒 N khóa`) on all three gold lines (per-character card, per-account rollup, global rollup). i18n vi/en/jp. The Web Companion sync-preview gold stat also shows the bound portion (`🔒 N khóa`) and per-char `goldBound`. 1458 tests green.

## 2026-06-06 (raid-profile: explain popup grouped into fields)

### Changed
- The `/raid-profile` "Giải thích" popup no longer renders one flat wall of lines (the dense Support view was ~14). Metrics are grouped into embed fields under `// SCORE` / `// OUTPUT` (or `// SUPPORT`) / `// SURVIVAL · TANK` headers that reuse the profile's own section labels, so each group lines up with the field the user just saw. Same 18 definitions, no content change; vi/en/jp. A test guards the support group against the 1024-char field cap. 1455 tests green.

## 2026-06-06 (raid-profile: "Giải thích" button - per-view metric glossary)

### Added
- `/raid-profile` gains a `❓ Giải thích` button (4th in the button row). It pops up an ephemeral glossary explaining ONLY the hard/derived metrics of the view you're currently on (overall/roster aggregate scores vs character DPS-output vs character Support-impact), leaving the profile embed + navigation untouched. Content is a shared definition pool + per-view key lists in `embeds/explain.js`, reusing the existing metric labels so each term matches what's shown. i18n vi/en/jp; glossary lines use `Name: def` (no em-dash). 1455 tests green.

## 2026-06-06 (raid-profile: snapshot footer date in the viewer's timezone)

### Changed
- The `/raid-profile` footer snapshot timestamp now renders in the viewer's timezone + locale instead of a hardcoded `YYYY-MM-DD HH:MM UTC+7`: vi -> VN `DD/MM/YYYY HH:MM (UTC+7)`, jp -> Tokyo `YYYY/MM/DD HH:MM (UTC+9)` (can roll to the next day), en -> `DD/MM/YYYY HH:MM (UTC)`. Built with `Intl.DateTimeFormat` so the offset is derived, not hand-added. Footers can't carry a live Discord `<t:..>` tag, so it stays an absolute string. raid-profile scope only.

## 2026-06-06 (Web Companion: sync-result panel redesign - HUD ledger)

### Changed
- The "Kết quả sau khi Sync" panel (`renderSyncApplyResult`) is restyled to a HUD ledger: a pulsing status LED + `// SYNC COMPLETE` kicker, then four status-colored count cells (applied / skipped / unmapped / rejected) for an at-a-glance read before the per-char detail. Sections get an accent rail + `//` mono kicker titles (red rail on rejected), char rows hover-lift, unmapped becomes a dashed amber box, and the profile-queued section a dimmed rail. Output is wrapped in `.sync-result` so the post-sync confirmation reads heavier than the lighter preview (which reuses the same `.char-pending-row` / `.raid-pill` classes, left untouched). `prefers-reduced-motion` disables the LED pulse + row hover. Same data/fields; web i18n vi/en/jp gain 4 short stat-cell labels and drop the trailing colons on the section labels.

## 2026-06-06 (raid-profile: roster table cleanup + terse footers + class-icon dropdown)

### Changed
- OVERALL roster table drops the rank `#` column, switches to EN-short headers (Roster / Char / Log / Score), and gains a header rule under the labels for readability.
- Terser footers across all three views (overall / roster / character): log + scored + confidence are dropped from the footer because they already appear in the SCOPE field (overall/roster) or the description line (character). Footers keep source · range · snapshot (+ ownership / class · role).
- Roster character list drops the per-row DPS/SUP tag (the class icon already conveys role); flex chars keep a `Flex` tag since that's build info the icon can't show.
- Character select dropdown: each option now shows the character's class icon (custom emoji parsed to a partial `{id,name}` so the snowflake id survives; falls back to the role weapon emoji when the class emoji isn't bootstrapped), plus a clearer description (`{logs} log · điểm {score}`) with the redundant role and the "scored/score" near-duplication removed. i18n vi/en/jp. 1451 tests green.

## 2026-06-06 (raid-profile CHARACTER: trimmed #3-rich + flex two-table)

### Changed
- `/raid-profile` CHARACTER view rebuilt as a compact #3-rich dashboard: a SCORE | role-driver 2-column row + a full-width detail line per build (was ~50-60 lines across 9-11 fields). Curated set keeps the headline scores, the role drivers (DPS: context / damage-share / DPS; SUP: rDPS-impact / supporter% / radiant), and CPM + damage-taken (tank) + incap + counters/stagger + deathless. Dropped combat shape, buff profile, top skills, raid breakdown, role detection, the Ark-passive line, and the deep reliability dump.
- Support classes are now scored on their support build by default (any support log -> support is primary: SUP role + headline score; a DPS build becomes the alt). The old majority-vote mis-scored a DPS-heavy support as DPS; this also flips such characters to SUP in the roster list + aggregate.
- Flex characters render two full build tables (PRIMARY + ALT BUILD), each role-aware, instead of a one-line alt summary. `altBuild` now stores its full `stats` (both scorers + the sanitizer whitelist) so the alt table renders.

### Removed
- Deleted the now-dead `embeds/character-fields.js` + `helpers/view-helpers.js` (the old verbose character-field builders).

## 2026-06-06 (raid-profile: overview button fix + nav icons)

### Fixed
- `/raid-profile` "Tổng quan" (overview) button did nothing when pressed from the roster view. The handler only ever reset `charIndex`, so in the roster view (already `charIndex = -1`) it was a silent no-op. It now steps up exactly one level, matching its own label: character -> roster view, roster -> overall view (and is a no-op only when already on overall, where the button is disabled anyway).

### Changed
- The Prev / Overview / Next buttons gain icons (◀️ / 📊 or 📁 / ▶️) to match the icons already on the roster + character select options. The overview icon reflects its target - chart for the overall view, folder for the roster view.

## 2026-06-06 (Web Companion: profile-import progress redesign)

### Changed
- The Web Companion profile-import progress panel is restyled to a **timeline rail** (CSS-only, `web/css/styles.css`; renderer markup + tests unchanged). The `Current` box becomes a live hero - spinner ring + amber `// CURRENT` kicker + message + an indeterminate sweep bar so long waits (the MongoDB write, the 1800s+ scan) read as "working" rather than frozen. The log becomes one continuous vertical rail with kind-coloured nodes (ok = filled green, info = hollow, warn/err tinted); the latest entry pulses amber as the active step. Monospace timestamps; `prefers-reduced-motion` disables the animations. Log rows are a flex column (not a nested grid) so multi-line messages size to content and never overlap.

## 2026-06-06 (raid-profile: flex dual-build scoring)

### Added
- Flex characters (a support class that also ran a DPS build, or vice versa) now get a second score for the off-meta build. Both scorers (local `web/.../profile-snapshot.js`, bible `profile-builder/stats/snapshot.js`) compute `altBuild = {role, encounters, scores}` for the minority build when it has >=3 logs; the primary majority-build scoring is untouched (additive). `/raid-profile` ROSTER list tags these chars `flex·<primary role>`; the CHARACTER detail view adds an `// ALT BUILD` field with the off-meta build's score + MVP + log count. Persisted via the sanitizer whitelist + a new optional `altBuild` schema field (snapshots without it render fine, no migration). Extracted `computeBuildStats(rows, role)` from the local scorer's inline block so primary and alt share identical math. 856 tests green (added flex render + scorer coverage).

## 2026-06-06 (raid-profile ROSTER: icon-list redesign)

### Changed
- `/raid-profile` ROSTER view restyled to match the OVERALL ops-brief. Char count + own/shared move into the kicker (`// RAID PROFILE · ROSTER · {ACCOUNT} · N CHAR · OWN`); SCOPE drops the count rows for a single `Log / scored` headline + Ov/MVP gauges; the ROLE SPLIT `★ top` line gains the class icon. The CHARACTER list becomes an **icon list** - each row prefixes the character's class icon (each row is one char = one class), role in `code`, then scored + MVP + bold overall score, ranked best-first. Renders because the list is a plain field value, not a code block. Dropped the now-unused `renderGauge` import from embeds.js. 852 tests green.

## 2026-06-06 (raid-profile OVERALL: compact ops-brief redesign)

### Changed
- `/raid-profile` OVERALL view restyled to a compact ops-brief. Roster + character counts move into the kicker (`// RAID PROFILE · OVERALL · N ROSTER · M CHAR`); `// SCOPE` + `// AGGREGATE` share the top row as two inline fields (short gauge labels Ov/MVP/DPS/SUP); the roster list becomes a fenced **code-block table** with aligned columns, ranked best-first (`# ROSTER NAME CHAR LOG SCORE`). Numeric score only - a per-row gauge pushes the line past the ~42-col embed code-block wrap point and detaches the score onto the next line. For density, the 2-line description, the per-roster Own/Shared tag, and the separate ★ MVP-top line are dropped (Overall-top folded into the SCOPE `★ top` row, now prefixed with the character's class icon + weapon-emoji fallback). Locale unchanged. 852 tests green.

## 2026-06-06 (RaidManage: function-grouped subfolders + shared-helper dedup)

### Changed
- Reorganized the largest flat handler/service folders into function subfolders (no behavior change): `raid/schedule` -> `actions/ show/ view/`; `raid-check` -> `all-mode/ auto-manage/`; `services/raid` -> `channel-monitor/` (12 files) + `schedulers/` (8); plus `task/{add,shared}`, `profile/{embeds,helpers}`, `bg/actions`, `raid-status/{components,sync}`, `roster/edit`. All imports rewired (tests + `readFileSync` source-reads included); 852 tests green.
- Deduped shared helpers: `resolveGuildChannel` (4 scheduler sites), `guardPickerConfirm` (add/edit roster picker confirm-guard), `renderCharPendingLabel/Row` (8 sync-renderer sites), `stripMarkup` + sqlite `quoteIdent/pickColumn` (web profile/sync).

### Fixed
- `/raid-remove-roster` autocomplete now localizes the char-count word (was hardcoded English "char/chars"); JP users see "キャラ". Routed through the shared `buildRosterAutocompleteChoices` like the other roster commands.

## 2026-06-06 (raid-profile: embed palette matches the Endfield mock)

### Changed
- `/raid-profile` embeds now carry the Endfield-mock palette on their left rail: amber `#c9a23a` (overall / own roster / DPS character), warm green `#3ba55d` (SUP character), orange `#faa61a` (shared roster), replacing the bot-wide Discord blurple/neon. The palette lives in `handlers/raid/profile/colors.js`, deliberately kept out of the shared `UI.colors` so no other command is recolored. Field order/grouping already matched the mock; the leftover visual gap (dashed section rules, corner brackets, two-tone `▰▱` gauges) is a hard Discord-embed limit, not a divergence. 27 profile tests green.

## 2026-06-05 (local-sync companion: profile-import scan heartbeat)

### Changed
- The "Import profile đầy đủ" panel now ticks a live elapsed counter (`Đang quét encounters.db (~X GB)... Ns`) while the single SQLite scan query runs, so a multi-GB `encounters.db` no longer looks frozen on a static "Đang quét log profile...". Counter clears in a `finally`; i18n vi/en/jp.

## 2026-06-05 (raid-profile: gate the whole surface behind DEV_USER preview)

### Changed
- raid-profile is now preview-gated to a `DEV_USER` allowlist (comma/space-separated Discord IDs, quote-tolerant, fail-closed; mirrors `RAID_MANAGER_ID`, intentionally NOT in env.example). `/raid-profile` view + reset shows a "preview only" notice to non-allowlisted users; the local-sync `profile-session` + `raid-profile-sync` endpoints return 403; the bible profile-light upsert no-ops. Build-side gates take an injected `isDevUser` (permissive default for tests) wired to the real allowlist in production. 660 tests green.

## 2026-06-05 (raid-profile: self-reset action + render polish)

### Added
- `/raid-profile` gains an **`action`** choice: `📊 view` (default) or `🧹 reset`. Reset wipes ONLY the caller's own `RaidProfileSnapshot` + `RaidProfileEncounter` docs (re-sync via the Web Companion rebuilds), and reports the deleted counts. i18n vi/en/jp.

### Fixed
- Profile embeds: CP went through the 0-100 score formatter (`2100000.0`); now `shortNumber` (`2.1M`). Context sample `n~6.0` -> `n~6`. Unmapped raid-label fallback capitalizes (`aegir` -> `Aegir`).
- Silent list truncation now shows a `+N more` tail on roster (cap 10) / character (12) / top-skills (5) / raid-breakdown (8); `engravingSummary` gains a `(+N)` overflow marker like `arkPassiveNodeSummary`. 658 tests green.

## 2026-06-04 (raid-bg: 6-scene library + interactive view browser + edit; set overwrite/extend)

### Added
- `/raid-bg set` gains an **`action`** choice: `📥 overwrite` (default, replace the library) or `➕ extend` (append the upload). The library now holds up to **6 scenes**, decoupled from roster count (extra scenes are spares; random mode draws from the whole library). Over-cap extend is rejected with a "use edit to clear some first" notice.
- `/raid-bg edit` (replaces `remove`): attach an image -> REPLACE mode (pick a scene from a dropdown, confirm to swap its bytes); no image -> DELETE mode (pick a scene to delete, or clear all). Ephemeral, self-contained collector.

### Changed
- `/raid-bg view` is now an interactive **scene browser**: one large scene at a time + a scene dropdown and `◀ page ▶` pager, updated in place (was N stacked preview embeds). Single-scene libraries skip the collector.

### Removed
- `/raid-bg remove` (folded into `edit`) + dead preview-builder helpers. New pure `buildSceneBrowserPayload` + `saveLibrary`; `compactAssignmentsAfterRemove` now unit-tested. i18n vi/en/jp + README + `/raid-help` synced. 588 tests green.

## 2026-06-03 (raid-schedule: turn plan = show action + signup-board frame + 2-party for 8-man)

### Changed
- `/raid-schedule-preview show` gains an optional **`action`** choice: `📋 Đẩy board lên` (default, the old resurface/bump behaviour) or `📊 Xem phân turn`. Turn plan now opens an **ephemeral dashboard** scoped to the lead's OWN boards guild-wide, with a `🗓` switcher (`rse:showtp`) to flip between their raids (the cross-channel "overview"). Manager-gated; default selection = the board in the current channel else the soonest.
- `buildTurnPlanEmbed` now renders in the **signup-board embed frame** and splits **8-man** raids into **two side-by-side parties** per turn (`Party 1` / `Party 2`, each 1 sup + 3 dps; sup spread 1/party, dps 3/party, derived live - the model still stores a flat `memberIds` list, no party assignment). 4-man stays one field per turn. Unfilled positions show `＋ trống` like the board; a full-width turn header forces the row break so P1/P2 stay paired, field budget capped with a `… +N` overflow note.

### Removed
- The compact "thu nhỏ" ANSI turn plan + its `📋 Thu nhỏ / 📊 Đầy đủ` toggle (`buildCompactTurnPlan`, `ansiColorForName`, `tpcompact`/`tpfull`) and the `📊 Xem phân turn` button on the board. Turn plan moved to `show action:turnplan`; members see their own turns via `/raid-status` -> "Raid của tôi". i18n vi/en/jp + README/help synced. 586 tests green.

## 2026-06-03 (raid-schedule: skip_notify silent mode)

### Added
- `create` gains a **required** `skip_notify` boolean. When on, the event runs **silent**: every public @mention ping is suppressed - add-member, waitlist promote (from RSVP and from kick), cancel, and delete. Signups, the board, waitlist promotion, and auto-clear all still happen; only the notifications go quiet. New `RaidEvent.skipNotify` field.
- The lead Manage menu gains a **🔔 Báo: BẬT / 🔕 Báo: TẮT** toggle (`rse:notify`) to flip silent mode after creation (re-renders the menu). i18n vi/en/jp + tests (cancel ping suppressed/sent, toggle flips). 586 tests green.

## 2026-06-03 (raid-schedule: `when` accepts weekday + date)

### Changed
- The `create` / edit-time `when` field now also accepts a **weekday + time** (`thứ 4 20:00`, `t4 20h`, `cn 8pm`, `wed 21h30`, `sunday 8pm`) resolving to the next occurrence of that weekday, and a **date + time** (`5/6 20:00`, `05/06 20h`, `5/6/2026 8pm`) resolving to that calendar date (this year, or next year if already past). A weekday/date must be followed by a time; resolved in the lead's `/raid-language` timezone. VN `thứ 2`..`thứ 7` + `chủ nhật`/`cn` (and `t2`..`t7`) plus EN `mon`..`sun`. `parseStartTime` refactored (shared `parseTimeOfDay` + weekday/date resolvers, the `\b` after `thứ N` keeps `thu 20:00` reading as Thursday); slash hint + invalid-time notice + `/raid-help` updated. i18n vi/en/jp. 583 tests green.

## 2026-06-03 (raid-schedule: compact "thu nhỏ" turn plan)

### Added
- The 📊 Xem phân turn reply gains a **📋 Thu nhỏ / 📊 Đầy đủ** toggle. Compact mode renders **all turns in one ```ansi code block** (Ops-Brief layout): header `// OPS BRIEF · RAID [STATUS]`, a `ROOM` + `ID` row, `TIME` + `COMP`, then one line per turn `S<name> dps · dps · dps ‖ SUP sup`, footer `// RAID · #<shortId>`. Character names are coloured by a stable per-name hash (track a player across turns); empty slots show **"trống"** like the signup board.
- **Room ID = the room password**, gated: shown only to comp members / the lead (`isCompMember || isManager`), otherwise `🔒 chỉ comp` - the room name stays visible to all. Keeps the "password never public" invariant. New pure `buildCompactTurnPlan` + `ansiColorForName` (`board.js`, unit-tested); the compact block is message content (ansi colour doesn't render inside embeds) and is length-capped under Discord's 2000-char limit (overflow turns → `… +N`). i18n vi/en/jp. 577 tests green.

## 2026-06-03 (raid-schedule + raid-check: shortId + start date + icon in board pickers)

### Changed
- The board switcher (`🗓 Board khác của lead`) and the `/raid-check` teams dropdown (`📋 Đội đã xếp`) options now carry a **🗓 icon**, a **6-char shortId** in the label (last 6 hex of the event `_id` - distinct per event, no new field/migration, same source as the board footer id) so same-raid boards are tell-apart-able, and the **start date** (plain-text `DD/MM HH:mm` in the viewer's tz) in the description so a lead can see timing without opening the board. New pure `shapeAllOwnedBoardRows` carries `shortId`; new `artist-clock.formatStartShortForLang` (unit-tested). i18n vi/en/jp optionDesc gain `{date}`. 571 tests green.

## 2026-06-03 (raid-check: "Đội đã xếp" teams dropdown)

### Added
- `/raid-check` (the Manager hub) gains a **📋 Đội đã xếp** dropdown listing every active signup board in the guild (any Manager's `/raid-schedule-preview` event). Picking one shows that event's **comp + bus turn plan** as two embeds in one **ephemeral** reply (re-fetched live; ephemeral like the existing `view-tasks` so it never leaks into the public /raid-check session). Past Discord's 25-option cap the list **spills into extra dropdowns** up to the 5-row budget (beyond that, the dropped count is logged - never silently truncated).
- Isolated the raid-check -> raid-schedule coupling in a new `handlers/raid-check/teams-view.js` (mirrors `task-view-ui.js`); the active-event list is snapshotted once at open while the detail is re-fetched live on pick. Reuses `buildScheduleEmbed` + `buildTurnPlanEmbed` + new pure `shapeAllOwnedBoardRows`/`chunkBoardOptions` (`owned-boards.js`, unit-tested). i18n vi/en/jp + `/raid-help` welcome notes + README synced. 566 tests green.

## 2026-06-03 (raid-schedule: `show` resurfaces the signup board)

### Changed
- `/raid-schedule-preview show` now **resurfaces your signup board** to the bottom of its channel instead of posting a turn-plan snapshot. It reposts the full board (every member, identical to create), repoints `messageId`, then deletes the old message - post-before-repoint-before-delete is the anti-ghost invariant, so a buried board is never stranded with buttons that edit it invisibly. Now manager-gated (it deletes + reposts). Targets the board in the current channel if you have one here, else your most recent active board.
- The board gains a **📊 Xem phân turn** button (anyone, ephemeral peek) - the turn plan moved here, off the now-resurfacing `show`. When a lead runs **2+ active boards in the same channel**, the board also carries a **🗓 Board khác của lead** switcher that swaps the visible message in-place, gated to the boards' creator. New pure `shapeOwnedBoardOptions` (`owned-boards.js`, unit-tested); `boardPayload` is now async (one guild+channel-scoped creator query per render keeps the switcher live across edits). i18n vi/en/jp + `/raid-help` welcome notes + README synced. 551 tests green.

## 2026-05-31 (raid-schedule: guarded auto-cleanup delete)

### Fixed
- Auto-cleanup now re-checks the stale-event condition inside each Mongo delete before removing the Discord board. This closes a rare race where the 24h abandoned-event scan could find an open event, the lead could End it, and the old `_id`-only `deleteMany` would still remove the newly-cleared record. Board deletion only runs for docs that were actually deleted. Added regression coverage; 539 tests green.

## 2026-05-31 (raid-schedule: auto-delete abandoned events after 24h)

### Added
- A second auto-purge rule: an event still un-finished (status not `cleared`) more than **24h past its start time** is now deleted automatically (board + doc), without waiting for the weekly reset. Abandoned events the lead forgot to End no longer linger. Ended (cleared) events are untouched by this rule - they stay until the weekly-reset purge, preserving the record. Implemented in `event-cleanup.js` (`isStaleEvent` + `purgeStaleRaidEvents` take an optional `nowMs`; combined `$or` query); the weekly-reset tick passes `nowMs`. TDD. i18n vi/en/jp + `/raid-help` synced. 537 tests green.

## 2026-05-31 (raid-schedule: delete safety)

### Fixed
- Manual Delete and weekly auto-purge now delete the `RaidEvent` document before deleting the Discord board message. If Mongo deletion fails, the board is left intact and the lead sees a failure notice, preventing ghost events where `/raid-status` still lists an event whose board was already removed. Added handler + purge regression tests. 535 tests green.

## 2026-05-31 (raid-schedule: Endfield-HUD embed restyle)

### Changed
- Restyled the raid-schedule embeds toward an Endfield-HUD feel within Discord's embed limits, keeping the warm Artist voice in the prose. Board / turn-plan / my-raids / notices now carry an author kicker (`// SIGNUP BOARD`, `// TURN PLAN · BUS`, `// MY RAID`, and per-type `// OK` / `// ERROR` / `// HEADS UP` / `// INFO`), a monospace operational line (`Act 4 Hard · iLvl 1720+`), a slot-fill gauge on the board (`▰▰▰▱▱▱▱▱`), uppercase EN-HUD section headers (`🛡 SUPPORT · {n}/{slots}`, `⚔ DPS`, `⏳ WAITLIST`, `📋 RSVP`), and `// STATUS · ...` footers. Class emoji + the warm footer lines are preserved (slots stay in field markdown, never code-blocks which would kill custom emoji). New pure `renderGauge` (board.js, unit-tested). i18n vi/en/jp parity. 532 tests green. Mockup: `docs/superpowers/mockups/raid-schedule-hud-embeds.html`.
- Follow-up: the lead **Manage menu**, **End summary**, and **Room reveal** got the fuller treatment too - the Manage menu now shows a mono `raid · STATUS` line + a slot-fill gauge + waitlist count (a glanceable console for the lead), End summary leads with a clears gauge (`▰▰▰▱ updated/targets`), and Room reveal carries a mono raid kicker line. `STATUS_CODE` exported from board.js for reuse.
- Dropdown consistency: the **Kick** and **Phân turn member-select** dropdowns now show the class as the option icon (not a class-name in the description) with an `account · ilvl · role` line, matching the Join / Add-member pickers - so every character dropdown in raid-schedule looks identical.

## 2026-05-31 (raid-schedule: forgiving `when` time input)

### Changed
- The `when` field (create + edit-time) now accepts far more formats so leads stop getting rejected and re-typing: clock `20:00`, VN `20h` / `21h30` / `21g` / `21g30`, dot `20.30`, bare hour `20`, HHMM digits `2000` / `830`, explicit 12h `8pm` / `8:30 pm`, plus the existing space-tolerant `+2h` / `+90m`. AM/PM is honored only when typed (a bare number is never guessed into PM, so behavior stays predictable). The slash option description, the invalid-time notice, the edit-time modal label, and `/raid-help` now advertise the wider set. `parseStartTime` rewritten with comprehensive unit tests; 531 tests green.

## 2026-05-31 (raid-schedule: delete mechanism - manual + auto-purge)

### Added
- Lead manual delete: the Manage menu gains a 🗑️ Xóa button (terminal row) that hard-removes an event - a confirm step, then it deletes the Discord board message AND the RaidEvent doc (unlike Cancel, which freezes the board as a record). If the event was still active with signups, those people are pinged in the channel like a cancel. custom-ids `rse:delete/delyes/delno`.
- Auto-purge: the weekly-reset job now also deletes raid-schedule events whose `startAt` is before the most recent weekly reset (Wed 17:00 VN) plus their board messages, so finished raid cycles do not pile up in the DB or the channel. New pure `isStaleEvent` + `purgeStaleRaidEvents` (event-cleanup.js, TDD); runs every 30 min, idempotent. i18n vi/en/jp parity, raid-help + README synced. 526 tests green.

## 2026-05-30 (raid-schedule: hide already-cleared chars in signup pickers)

### Changed
- The self-service Tham gia picker and the lead ➕ Thêm người picker now hide characters that already cleared the event's raid this week (cross-checked against `assignedRaids` gate completions via the existing `hasClearedRaid`) - re-signing a cleared char is pointless for a normal (non-bus) clear. When every iLvl-eligible char has already cleared, a distinct "all cleared" notice replaces the misleading "no character at iLvl". New pure `partitionSelectable` (eligibility.js, unit-tested); validation paths (handlePick / handleAddPickSelect) also reject cleared chars defensively. i18n vi/en/jp parity.

## 2026-05-30 (raid-schedule: add-member placement clarity)

### Changed
- Lead add-member now reports whether the added character is holding a comp slot or sitting on the waitlist. The behavior still follows normal Support/DPS capacity and join-order rules; it does not silently bump an existing slot-holder. Docs, `/raid-help`, and the design spec now state that End auto-clears only actual comp slot-holders. 519 tests green (+1 placement regression).

## 2026-05-30 (raid-status: "Raid của tôi" dropdown)

### Added
- `/raid-status` gains a `🗓️ Raid của tôi` dropdown (beside the raid filter) listing the active `/raid-schedule-preview` events guild-wide that the viewer is signed up for (self-join or manager-added). Picking one opens an ephemeral personal detail: their role, the room (only if they hold a slot), and their turn(s) with teammates (reusing the show member-line format, 2-column compact, no @mention). The roster embed is not disturbed (the branch is not edit-driven). The dropdown is omitted when the viewer is in zero active events.
- New pure helpers `services/raid/schedule/my-raids.js` (`turnsForMember`, `shapeMyRaidEvents`, `buildMyRaidDetail`, unit-tested) + render/query module `handlers/raid-status/my-raids.js`. `show` is unchanged. i18n vi/en/jp parity. 518 tests green across two runs (+3 my-raids unit tests).

## 2026-05-30 (raid-schedule: lead add-member)

### Added
- Lead add-member for `/raid-schedule-preview`. Manage menu gains a `➕ Thêm người` button (green, between Phân turn and Kick) that opens a native Discord User Select; picking a user loads their registered roster and shows an iLvl-eligible character Select; picking a character writes the signup on their behalf via the existing `applyJoin` and pings them publicly. Works even when the board is locked (manager-add bypasses the lock gate). Placement follows the normal role-capacity rules: if their role has a free slot they enter the comp; if not, they sit on the waitlist. No roster / no eligible char / bot target are handled with gentle notices.
- Interaction router now routes User Select (component type 5) through the same `selectRoutes` as String Select. Locale strings (vi/en/jp parity), `/raid-help`, and README synced. 515 tests green across two runs.

## 2026-05-30 (raid-schedule: member kick)

### Added
- Lead member kick for `/raid-schedule-preview`. Manage menu gains a 👋 Kick button (row 2, beside 🧩 Phân turn) that opens an ephemeral multi-select of the whole signup pool; the lead drops one or more people in one pass. New pure `applyKick(signups, ids) -> { signups, removed }` (signup-state.js) returns the dropped records so the confirmation can name them; the waitlist promotion reuses the existing `detectPromotion(before, after)`, and promoted players are pinged publicly (mentions fire from message content, not embeds). Kicking is gated to leads + open/locked events.
- Locale strings (vi/en/jp, parity), `/raid-help`, and README synced in the same change. Routing needed no registry change (Kick/kickpick fall under the existing `rse:` button + select prefixes). 514 tests green across two runs (+3 applyKick unit tests, +1 turn-cleanup regression).

### Fixed
- Kicking a member now also removes that Discord id from every saved turn assignment, so the Phân turn panel and stored show-plan data do not keep stale kicked members.

## 2026-05-29 (raid-schedule: multi-turn team assignment + show)

### Added
- Multi-turn (bus) team assignment for `/raid-schedule-preview`. `RaidEvent` gains `turns: [{ name, memberIds }]`; the lead opens Manage -> 🧩 Phân turn to add turns and tick signups into each, and the SAME player can be placed in multiple turns (the Lost Ark bus/carry pattern where a scarce support runs several groups). Members come from the signup pool only (no free-typed pugs).
- New `show` subcommand: `/raid-schedule-preview show` posts a public turn-plan embed for the channel's active event. Each member line is `{class emoji} {character} · @player · SUP/DPS` - real class icon + Discord mention + role chip, no redundant class name (the icon already conveys class). Read-only, so anyone can run it.
- Pure turn logic (`services/raid/schedule/turns.js`: addTurn / setTurnMembers / removeTurn / resolveTurnMembers) + `buildTurnPlanEmbed` renderer, unit-tested. Locale strings (vi/en/jp, parity), `/raid-help` section, and README updated in the same change. Select routing broadened to `rse:` so the turn picker + member multi-select route through the existing handler (no shared-router restructure). 510 tests green across two runs.

## 2026-05-29 (raid-schedule: board layout tidy-up)

### Changed
- The event board fills Discord's full width now: Support / DPS / Waitlist render as three inline columns (waitlist always shows, "-" when empty) instead of two columns leaving the third empty.
- Board buttons collapsed from 3 rows to 2: row 1 is everyone-facing (Join / Late / Maybe / Absent / Room), row 2 is Help + Manage. Lock/Unlock + End moved INTO the lead Manage menu (now a 5-button panel: Lock-or-Unlock / End / Set room / Edit time / Cancel). Lock/End handlers are context-aware so legacy boards that still carry those buttons keep working (edit in place) while menu clicks update the canonical board by messageId + re-render the ephemeral menu. 505 tests green across two runs.

## 2026-05-29 (raid-schedule: Artist voice + lead manage menu)

### Changed
- Rewrote every `/raid-schedule` user-facing string in Artist's warm Kitsune voice across vi/en/jp (board, picker, notices, help). VN-ified labels (Room -> Phong, RSVP -> Phan hoi); jp notice/picker/help were English placeholders and are now proper JP. Only string values changed, keys/vars untouched, i18n parity stays green.

### Added
- Lead `Manage` button now opens a real ephemeral control panel instead of a "coming soon" notice: **Set room** + **Edit time** open Discord modals (via `showModal` + `awaitModalSubmit`, so no shared interaction-router change), and **Cancel event** flips the board to cancelled, edits it in place, and pings every signup in the channel. Room name + password persist to the RaidEvent and surface through the existing comp-gated Room button. Kicking members stays deferred (needs a member-select route). 505 tests green across two runs.

## 2026-05-29 (`/raid-schedule-preview` command rename)

### Changed
- Renamed the preview signup-board slash command from `/raid-schedule` to `/raid-schedule-preview` so the Discord surface makes its preview status explicit.

## 2026-05-29 (`/raid-schedule` raid-derived party size)

### Changed
- `/raid-schedule create` no longer asks for `size`. Party size is derived from the raid catalog instead: Act 4 and Kazeros are 8-player raids; Serca is a 4-player raid.

## 2026-05-29 (`/raid-schedule` Discord live MVP)

### Added
- `/raid-schedule create` is now wired into the bot: slash command definition, command dispatch, router allowlist, `rse:` button/select routes, locale keys, and `/raid-help` section.
- Live signup board supports Join picker from the user's own roster, Support/DPS slot assignment, waitlist promotion ping, RSVP states, Lock/Unlock, End, Room gate, and Help.
- End writes clears for the assigned comp through the existing `/raid-set` batch path. Waitlist/tentative/absent players are not credited.
- Auto-lock scheduler scans due open events every minute and refreshes the board into locked state when `auto_lock` is enabled.

### Tests
- Added wiring and auto-lock regression tests. Full suite: 503/503 green.

## 2026-05-29 (raid-schedule phase 1: core logic)

### Added
- Foundation for the upcoming `/raid-schedule` signup board (no user-facing surface yet): `RaidEvent` model (`raid_events`) plus pure service logic under `bot/services/raid/schedule/` - slot-config (party size -> sup/dps counts), time-parse (relative `+Nh`/`+Nm` and lang-tz `HH:MM` -> absolute UTC), eligibility (role + already-cleared + iLvl gate over a roster), slots (confirmed/late assignment + waitlist + promotion), auto-clear target selection (confirmed + late). Fully unit-tested (17 new tests, 488 total green across two consecutive runs); not yet wired into any command. Design spec + plan in `docs/superpowers/`.

## 2026-05-28 (comment-spec batch C: app + queries + meta)

### Changed
- File-spec headers + JSDoc added to 6 files: `bot/app/{slash-command-registration,local-sync-web,interaction-router-registry}.js`, `bot/utils/raid/queries/raid-check.js`, and `bot/handlers/meta/{help,language}.js`. The router-registry header calls out the dispatch-map ↔ allowlist invariant captured in [[feedback_raidmanage_command_wiring]] so a future contributor sees the gotcha without spelunking memory. The raid-check query header now states the stale-account-stays-in-candidate-set rule explicitly (was buried in a 12-line inline comment). 471/471 green across two consecutive runs.

## 2026-05-28 (comment-spec batch B: services/local-sync)

### Changed
- File-spec headers added to all 10 files under `bot/services/local-sync/*` (state, apply, catalog, catalog-endpoint, http-server, sync-endpoint, tokens, roster-endpoint, preview-summary-endpoint, index). These files already had strong existing JSDoc · only the standardized 4-7 line top-of-file header was missing. `catalog.js` also picked up JSDoc on `normalizeDifficulty` + `buildLocalSyncCatalog` (the only two exports lacking it). 471/471 green across two consecutive runs.

## 2026-05-28 (comment-spec batch A: utils/raid/schedule + tasks)

### Changed
- File headers + JSDoc applied to 9 files under `bot/utils/raid/tasks/*` (3) + `bot/utils/raid/schedule/*` (6). High-value targets: the scheduled-task state machine (`shared-tasks.js` · resolveScheduledSharedTaskState, getSharedTaskDisplay, getNextSharedTaskTransitionMs) and the announcement-tick math (`scheduling.js` factory + nextAnnouncementSchedulerCheckMs + buildAnnouncementWhenItFiresText). Existing inline comments preserved · only file-spec header + JSDoc on the exported surface added. No behavior change, 471/471 green across two consecutive runs.

## 2026-05-27 (`/raid-auction` winner-net fix + visual polish)

### Fixed
- Winner net now subtracts the 5% AH sell fee instead of using the raw listing price (`floor(0.95 * marketValue) - bid` rather than `marketValue - bid`). The bid formula's `0.95` factor assumes the winner resells the item on the AH, so the displayed net MUST apply the same fee or the break-even semantics break · at profit-off, every party member (winner + N-1 losers) should walk away with `0.95V/N` apiece, which only holds when winner net uses `0.95V - bid`. Spotted by the user after seeing the gross number looked optimistic for a flip-and-sell scenario. Regression guard added to the test suite. For V=299999, N=8, profit on: winner net was overstated by ~15,000 (5% of V) before this fix.

### Changed
- Embed visual polish for `/raid-auction`:
  - Title widened to "💰 Auction Bid Calculator" so the function reads at a glance.
  - Description gets icon prefixes: 📦 listing + ⚙️ mode, with the gold coin (🪙) appended to the listing value for visual mass.
  - Profit-mode label shows the sign explicitly ("+8% margin") so the direction of the adjustment is unambiguous.
  - Each party block now uses an explicit "💰 **Bid**" header above the copy-paste code block (was bare), and the breakdown lines pick up emoji prefixes: 📤 for the per-member share, 💵 for winner net. Reads as a stack with clear hierarchy instead of three loose lines.
  - Per-block winner-net line labeled "(sau phí bán)" / "(after fee)" / "（手数料込み）" so the 5%-applied assumption is visible at the point of consumption (not just the footer).
  - Footer rewritten to lead with the fee impact: "5% AH sell fee applied to both the bid and the winner's net" - calls out that the fee is double-applied (once in formula, once in displayed net).

### Tests
- New regression case in `raid-auction.test.js`: asserts `88,350` (the correct 0.95V - bid for V=300000, N=4, profit on) appears in the embed AND `103,350` (the old wrong gross) does not. Locks in the semantic so a future "simplification" can't accidentally revert.

## 2026-05-27 (`/raid-auction` redesign: dual-size single input)

### Changed
- `/raid-auction` no longer takes a `players` choice. Enter `market_value` (the AH listing price) once and the embed now renders the bid for BOTH 4-player and 8-player parties side by side, mirroring the la-utils web UI. Each per-size block keeps the same breakdown (bid in a copy-paste code block, each other member's cut, winner net vs listing).
- Locale `raid-auction.result` keys swapped to match the new shape: dropped `marketValueField` / `partyField` / `modeField` / `bidField` / `eachReceivesField` / `winnerNetField`; added `descriptionTemplate` (header line for market + mode), `partyHeader` (per-size field name with `{players}`), and `partyBlockValue` (multi-line template with `{bid}` / `{others}` / `{eachReceives}` / `{winnerNet}`). Done in all three packs to keep the i18n parity test green.
- Documented explicitly across the command description, locale help notes, README, and footer that the `0.95` factor in the bid formula IS the 5% AH sell fee, so the caller enters the listing price as-is (no manual deduction). This was the user-facing question that prompted the redesign · also confirmed by the break-even math: at profit-off, everyone (winner + N-1 losers) walks away with `0.95V/N` apiece, so the 0.95 is unambiguously the market-sell fee, not a separate auction-distribution fee.

### Tests
- `raid-auction.test.js` updated for the new shape: dropped per-size handler tests, added `PARTY_SIZES === [4, 8]` invariant, added `handler renders BOTH 4- and 8-player bids in one public reply` (asserts 2 fields with bid values), and `handler embeds the market value + mode in the description`.

## 2026-05-27 (`/raid-auction` bid calculator)

### Added
- `/raid-auction` slash command: an auction bid calculator for shared raid loot. Options: `players` (choice 4 / 8), `market_value` (positive integer, gold), and optional `profit` (boolean, default on). Replies publicly (the auction happens live in the party, so the whole channel should see the suggested bid) with the recommended bid (raw integer in a code block for copy-paste into the in-game auction box), what each of the other `N-1` members receives, and the winner's estimated profit vs market. Only the invalid-input notice stays ephemeral.
- Formula ported verbatim from la-utils.vercel.app: `bid = floor(0.95 × marketValue / N × (N-1))`, and with profit mode `floor(0.92 × base)`. `0.95` = 5% market-sell fee, `(N-1)/N` = the share owed to the other party members, `0.92` = an 8% margin so winning still beats buying on market. Verified to match the reference tool to the gold (V=309000 → N4 202549, N8 236307). 16-player was intentionally dropped (Lost Ark raids are 4 or 8).
- Wired across all surfaces: command definition (vi/ja localized), dispatch map, `/raid-help` section (icon 🪙, between gold-earner and task), README feature bullet + command table, and `raid-auction.*` locale keys in all three packs (vi/en/jp) to satisfy the i18n parity test.

### Tests
- `raid-auction.test.js`: reference-value parity (profit on/off), party-size scaling, ephemeral reply shape, profit default-on, profit:false break-even, and non-positive market-value rejection.
- `raid-help.test.js`: added `raid-auction` to `EXPECTED_SECTION_KEYS` so the section-roster assertions account for the new help entry.

## 2026-05-23 (Auto-manage gather + refresh hardening)

### Fixed
- `/raid-auto-manage` sync no longer re-probes chars previously flagged "Logs not enabled" within a 24h window. Added `publicLogDisabledAt: Date` to the character schema; the gather job-builder now skips chars where `publicLogDisabled === true` AND the stamp is younger than 24h. Stamp is refreshed on every 403 hit and cleared on a successful sync, so a char that flips public-log back ON gets re-detected on the next gather. Explicit `includeEntryKeys` callers (probe path, manual retries) bypass the gate so manager-driven rechecks still probe unconditionally. Before this, every hidden char burned a bible logs API request and a `[auto-manage] gather for X failed: Logs not enabled` warning every sync cycle.
- `[refresh]` seed loop now aborts on the first `LostArk Bible HTTP 429` instead of trying every alt seed under the same rate-limit window. The existing 5-min failure cooldown gates the retry. Removes the thundering-herd amplifier where N opted-in accounts hitting refresh at once each fanned out to ~10 seeds while bible's limiter was already shedding load. Log line changes from `N seed(s) hit ... 429 - suppressed per-seed logs` to `aborted on first ... 429 - retry after the failure cooldown` when this path fires.
- `[raid-status]` no longer logs an extra `auto-manage exceeded ${BUDGET}ms budget` line on every slow bible response. The follow-up `background auto-manage finished for user=... outcome=...` log already carries the truth signal (no background log = no timeout), so the timeout line was just noise that drowned the surrounding entries.

### Tests
- `auto-manage-public-log-reprobe.test.js` covers the 5 invariants of the new gate: skip-within-window, reprobe-after-window, explicit-includeEntryKeys override, stamp-on-403, clear-on-success.
- `roster-refresh.test.js` updated: existing "summarizes repeated 429" test renamed to "aborts seed loop on first 429" and tightened to assert fetch fired exactly once. New "keeps iterating seeds on non-429 errors" test guards against accidental over-broad abort.

## 2026-05-22 (`/raid-bg` slot preview + single-slot remove)

### Changed
- `/raid-bg view` now shows every saved background slot with a preview image, not only slot #1, so users can identify which image maps to which roster slot.
- `/raid-bg remove image:<1-4>` removes one saved slot and keeps the remaining previews visible; omitting `image` still clears the whole background pool as before.

## 2026-05-18 (Drop dead canvas-card renderer)

### Removed
- `bot/services/raid-card/index.js` (350 LOC canvas renderer) and `test/raid-card.test.js` (5 tests). Dead code since the `/raid-bg` embed-image migration (commit 4e65eeb / 7da06b1) - `renderRaidStatusCard` had no runtime importers, only the test depended on it. `bot/services/raid-card/bg-loader.js` stays (still loads stored JPEGs for the embed-image attach path in `/raid-status` and cache invalidation in `/raid-bg`).

## 2026-05-18 (`/raid-bg` help doc sync)

### Fixed
- `/raid-bg` help notes in `/raid-help` (all 3 locales · vi / en / jp) and the README description were still describing the pre-normalize behavior ("paint behind raid card", "rgba dark 82% panel overlay", "cover-fit full-bleed", "downscale"). They now describe the current flow: each upload is normalized to a 16:9 (1600x900) JPEG frame with an image-derived backplate, the source stays whole inside the frame, and the result is attached as the `/raid-status` embed's image block - no canvas-card composite anymore.
- Requirements lines (vi / en / jp) updated from "Artist auto-downscales" to "Artist auto-normalizes to a 1600x900 frame", since small uploads are upscaled to fit the frame too, not just shrunk.

## 2026-05-17 (Raid status embed image polish)

### Fixed
- `/raid-bg set` now normalizes newly uploaded images into a wide 1600x900 JPEG frame before storing them, so portrait or odd-ratio backgrounds render at a consistent wide Discord embed width. The full source stays centered on an image-derived backplate instead of being aggressively cropped.

## 2026-05-17 (Raid status canvas card · /raid-bg)

### Added
- **`/raid-bg` command (set / view / remove)** lets each user upload a personal background pool that becomes the full-bleed art behind their `/raid-status` raid card. `set image:<file> [image_2] [image_3] [image_4] [mode]` accepts up to the user's current visible roster count, capped at 4 images. Each upload can be up to 8 MB at any dimension ≥ 800x600 in PNG / JPG / WEBP / SVG. The bot downscales (cap 1920 long-axis) + JPEG-encodes with a quality stepdown ladder (85 → 75 → 65, last-resort 70 %-scale + q60) so each stored image stays under 2 MB regardless of source. `mode:even` round-robins images across rosters; `mode:random` shuffles that roster map when saving.
- **Canvas-rendered raid card on `/raid-status`** for users who have uploaded a background. 1200x720 PNG attachment with the user's image cover-fit behind semi-transparent rgba dark 82% overlay panels (Arknights Endfield "profile card" aesthetic). Header carries the raid headline + roster name + cleared/total badge, per-character rows show class icon (from `assets/class-icons/<classId>.png`) + name + ilvl + per-raid completion dots + right-side progress bar. The existing text embed still renders below the canvas with all the multi-raid detail / side tasks / gold rollup intact · canvas is the visual splash above, embed is the read-the-data view below. Per-invocation cache keyed by page index keeps pagination clicks instant after the first visit.
- New `userbackgrounds` Mongo collection (`bot/models/userBackground.js`) holds resized JPEG bytes as BSON Binary, indexed by `discordId`, plus roster→image assignments. Lives separately from the `users` collection so the multi-MB Binary payload never bloats the User doc that every other command reads. In-memory LRU cache (`bot/services/raid-card/bg-loader.js`, 40-entry cap) absorbs repeat-render hits during pagination + filter clicks without re-fetching from Mongo every time.
- New dependency: `@napi-rs/canvas` (pure-Node native binary, no cairo system libs · deploys clean on Railway). Used for the raid-card render AND the upload-side resize pipeline.

### Behavior
- Opt-in feature with zero admin setup. Users who haven't run `/raid-bg set` see no change to `/raid-status` whatsoever · existing text embed, existing components, existing pagination. Canvas rendering only activates after a user uploads a background.
- Shared roster views resolve the background by viewer, not roster owner, so a grantee sees their own `/raid-bg` pool on both personal and shared roster pages.
- No rehost channel, no env var, no `/raid-channel config action:set-bg-channel` step · the bot is the storage backend end-to-end. Upload-and-go.
- Canvas render failures (decode error, missing class icon) fall through silently to embed-only · `/raid-status` never goes down because of a transient render hiccup.
- i18n covered across vi (default) + jp + en, all in Artist voice. `/raid-help` gets a `/raid-bg` section in each locale.

## 2026-05-14 (Cumulative gate sync)

### Fixed
- Auto-manage bible sync now applies cumulative gate completion: if a later gate such as Act 4 G2 is logged but the earlier gate log is missing/corrupt, the earlier gate is filled as completed too. Added a local-sync batch regression to keep the same G2-implies-G1 behavior locked.

## 2026-05-10 (Preview stats redesign: raid-count math + per-char rows + auth pill)

### Changed
- **Completion math switched from gates to raids** to match `summarizeRaidProgress` in `bot/utils/raid/character.js` (used by `/raid-status`). A raid counts as "cleared" when all its gates have `completedDate > 0`. Field rename in response: `completion.totalGates → totalRaids`. Locale strings updated to display "X/Y raid (50%)" instead of "X/Y (50%)".
- **Pending list redesigned as per-char rows** (was per (char, raid) flat list). Each row shows `<strong>{charName}</strong> {ilvl}` on the left + raid status pills on the right (one per configured raid: 🟢 done / 🟡 partial / ⚪ pending, with mode label). Field rename: `pendingPostSync → charsAfterSync`. Done chars skip the list so it stays focused on remaining work.
- **Auth status redesigned as two pills** - profile pill (status dot + avatar + "Linked as" + name) + timer pill (clock + countdown). Status dot replaces the all-text green from v1 so the user's name reads first. Timer pill flips to amber when remaining < 60s (post-sync shrink visual cue). Avatar placeholder (initial-letter) when token has username but no avatar URL.
- 3 new preview-summary tests cover: gate-difficulty resolver, cross-mode delta projection, fully-cleared raid stays out of charsAfterSync.

## 2026-05-10 (Preview stats panel + token TTL 30→15 min)

### Added
- **Pre-sync stats panel** under the week range subline: gold delta, last sync (relative time + mode label), week completion projection (X/Y → Z%), and pending-gates collapsible. New `POST /api/local-sync/preview-summary` endpoint accepts the same `{ deltas }` payload as `/api/raid-sync` and returns the four projections; server is single source of truth for gold rates (reuses `getGoldForGate` from `bot/models/Raid.js`).
- `bot/services/local-sync/preview-summary-endpoint.js` (new): bucketize deltas → walk roster → compute per-char gold (gated on `isGoldEarner`) + total gates / cleared / projected per char's currently-configured raids (where `assignedRaids[raidKey].difficulty` is set) + pending list. Auth chain mirrors sync-endpoint (Bearer JWT, `isCurrentStoredToken`).
- Web `fetchPreviewSummary(deltas)` fires after `lastDeltas` settles (post-render so the diff cards land first); `renderPreviewStats` writes the panel HTML. Failure silent - panel just stays hidden.
- 17 new locale keys (vi/jp/en) for stats labels + relative-time variants (s/min/h/d).

### Changed
- **Token TTL 30 min → 15 min** (`DEFAULT_TTL_SEC` in `bot/services/local-sync/tokens.js`). Tighter anti-replay window without rushing the user. Locale strings (3 langs) + 5 code-comment references updated to match.

## 2026-05-10 (Privacy: hide Discord ID, JP "Web Companion" full localize)

### Changed
- **Auth chip swaps Discord snowflake for avatar + display name.** `mintToken` now accepts an optional `profile` (`{ username, avatarUrl }`) baked into the JWT payload. `extractProfileFromUser(user)` reads `globalName` (preferred) → `username` and `displayAvatarURL({size:64, extension:"webp"})` from a discord.js User object. `discordId` stays in the payload for backend auth but is NEVER rendered to the DOM.
- 3 callers updated: `raid-auto-manage` local-on, `raid-status` resume + new-link buttons, `stuck-nudge-button` switch-to-local. Each passes `extractProfileFromUser(interaction.user)` (or `component.user` / `interaction.user` for click handlers) into the token mint so the right person's profile lands in the URL.
- Web `renderAuthStatus()` renders `<img class="auth-avatar" src="..."> Linked as <strong>{name}</strong> · token valid for ~N min`. Anonymous fallback ("Linked") for stale pre-profile tokens still on disk.
- Locale keys `identity.linked` reworded (drop "Discord user"), new `identity.linkedAnonymous` for the no-profile fallback. vi/jp/en synced.
- **JP "Web Companion" → "ウェブコンパニオン"** across all bot-side locale strings (button labels, DM descriptions, success embeds, help notes, welcome embed, `localOnLabel`). Particle spacing fixed (`を/が/で/サイト` attach without space).
- 391/391 tests pass.

## 2026-05-10 (Web companion week range, token shrink-on-sync, doc sync)

### Added
- **Week range subline** under the preview h2: shows `DD/MM → DD/MM` of the current LA raid cycle (Wed 10:00 UTC anchor). `getCurrentRaidWeek()` returns inclusive Wed→Tue range, formatted via `Intl.DateTimeFormat` so each locale renders its own date convention. Reset moment is locale-natural (VI "Thứ Tư 17h giờ VN", JP "毎週水曜 19時 日本時間", EN "Wed 10:00 UTC").
- **Real-time token countdown** in auth status (1Hz `setInterval`). Refactored auth render into `authState` + `renderAuthStatus()`; flips from "~N min" to "~N sec" under 60s so the post-sync shrink shows a live ticker.
- **Token TTL shrink on successful sync.** `bot/services/local-sync/sync-endpoint.js` sets `lastLocalSyncTokenExpAt = now+60s` when `applied.length > 0` and returns `newExpSec` in the response. Web mirrors it into `authState.expSec` so the countdown jumps immediately. Nothing-to-sync (all skipped/rejected) does NOT shrink so users can retry with a different file.

### Changed
- **Tightened `.char-raid-row` whitespace** (gap 10→6, modes 16→10, mode-block 6→4, raid-name 70→60px, mode-label 80→64px) - frees ~38px horizontally so future G3 raids fit without truncating gate badges. Mode labels keep full content (Normal/Hard/Nightmare) - this is a pure CSS tightening, no abbreviation.
- **JP "Web companion" → "ウェブコンパニオン"** in subtitle. VI/EN keep the English term (LA community familiarity).

### Docs (raid-help + welcome embed + README synced for prior local-sync + reset features)
- `bot/handlers/raid-help.js` SECTION_META: added `action:local-on`, `action:local-off`, `action:reset` to the raid-auto-manage option list. vi/jp/en got 3 new `optionDescriptions` + notes rewritten (8 → 11 bullets) covering bible vs local-sync mutex, reset 2-step confirm, token shrink-on-success.
- Welcome embed `autoManageValue` (vi/jp/en): 2 lines → 3 lines splitting bible (Public Log) vs local-sync (private + manual file drop) and mentioning `action:reset` for clean re-sync.
- README.md Features bullet + commands table row reflect the 7-action surface (on/off/sync/status/local-on/local-off/reset) with mutex + reset confirm callouts.
- 391/391 tests pass.

## 2026-05-10 (Web companion i18n - vi/jp/en across all surfaces)

### Added (web companion respects user's /raid-language preference)
- **Why:** every Discord-side surface renders in the viewer's lang per the `feedback_i18n_viewer_language` rule, but the web companion was hardcoded EN. JP/VN users opening the link saw English headers/buttons/messages even though they'd set Artist to their native lang.
- `bot/services/local-sync/tokens.js` `mintToken(discordId, ttlSec, lang?)` now optionally encodes `lang` in the JWT payload. Web reads it on page load and applies via `setActiveLang` before rendering. Token TTL = 30 min so language stays fresh per session.
- `bot/handlers/raid-auto-manage.js` `local-on` success embed + `bot/handlers/raid-status.js` Sync button + `bot/handlers/stuck-nudge-button.js` DM link all pass user's resolved lang into `mintToken`. Stuck-nudge uses clicker's lang (clicker === target by that point per the auth check).
- `web/locales.js` (new) - vi/jp/en string dicts (~50 keys × 3 langs). Same nested-object shape as bot-side locales.
- `web/i18n.js` (new) - `t(key, vars)`, `setActiveLang/getActiveLang`, `getRaidLabel/getModeLabel`, `applyDomTranslations()` to walk `data-i18n` attributes at boot. Missing keys console-warn once and surface the raw key (no silent empty strings).
- `web/index.html` static text wrapped in `data-i18n` attributes; JS swaps at boot before painting.
- `web/app.js` rewritten - every inline English string moved to `t()` calls. Token decode now feeds `setActiveLang` first thing so the auth-status message renders in the right lang. Raid + mode labels in the per-raid tables resolve via `getRaidLabel(raidKey)` / `getModeLabel(modeKey)` so JP user sees "アクト4 ハード", VN user sees "Act 4 Hard" (gamer loanwords), EN user sees "Act 4 Hard".
- Boss names stay English across all locales (LOA Logs writes them verbatim to encounters.db; not translating proper nouns the game itself doesn't translate).
- Schema debug line stays English (dev-facing, not user-facing).
- Smoke-tested all 6 web modules serve via the HTTP server: index.html, app.js, i18n.js, locales.js, preview-utils.js, file-vfs.js. Locale lookup verified across vi/jp/en for 9 representative keys.
- 375/375 tests pass (no test changes; this is web-only + token-payload extension).

## 2026-05-10 (Web companion preview redesign - per-raid tables)

### Changed (web companion preview groups by raid+mode instead of flat row list)
- **Why:** flat preview table showed each (char, boss, difficulty) row separately - 60+ rows for a roster with ~9 chars and 3 active raids was hard to scan. User couldn't tell at a glance which raid each char actually cleared because raw boss names ("Archdemon Kazeros", "Brelshaza, Ember in the Ashes") don't match the bot's raid card vocabulary.
- New `web/preview-utils.js` mirrors the bot-side boss->raid mapping + bucketize logic (`BOSS_TO_RAID_GATE`, `bucketize`, `groupByRaid`, `findUnmappedBosses`). Stays in sync with `bot/models/Raid.js` + `bot/services/local-sync/apply.js`.
- `web/app.js` `runPreviewQuery` now renders **one table per (raid, mode)** with the raid card mental model: heading shows raid label + mode + char count, table shows char + cumulative gates ("G1+G2") + latest clear timestamp. Matches what `/raid-status` will show after sync, no shape drift.
- Failed encounters (cleared=0) and unmapped bosses (Guardian / Chaos / non-Legion content) move to `<details>` collapsibles at the bottom, hidden by default. Main preview stays focused on "what will sync".
- New CSS classes `.raid-group` + `.footer-details` for the per-raid card + collapsible footer.
- Server-side sync stays authoritative - web preview can be wrong without causing data corruption (server re-maps + filters), but visually they match.
- Smoke-tested with screenshot data: 9 chars + 3 raids collapse from 60+ flat rows to 3 raid tables (Kazeros Normal, Act 4 Hard, Kazeros Hard).
- 372/372 tests pass.

## 2026-05-10 (Phase 6 - stuck-nudge "Switch to Local Sync")

### Added (local-sync rollout COMPLETE - Phase 6 of 6)
- Stuck-private-log nudge embed now ships with a **"🌐 Switch to Local Sync"** button. Auto-manage daily scheduler keeps posting the nudge when bible detects every char as private; clicking the button atomically flips the user's mode (bible OFF + local ON via `setLocalSyncEnabled(force:true)`) and DMs them a personalized companion link.
- `bot/handlers/stuck-nudge-button.js` (new) - click handler. customId `stuck-nudge:switch-to-local:<targetDiscordId>`, verifies clicker.id === target before flipping (random members can't opt someone else into local). Updates the channel embed in-place to "Switched" state + removes the button so subsequent viewers don't see a stale CTA.
- `bot/services/raid-schedulers.js` `postChannelAnnouncement` extended with optional `components` arg (back-compat: existing callers pass nothing). `nudgeStuckPrivateLogUser` now attaches the button row.
- `bot.js` interaction router gets `{ prefix: "stuck-nudge:", handle: handleStuckNudgeButton }`.
- `bot/commands.js` instantiates `createStuckNudgeButtonHandler` + exports the handler.
- 12 new locale keys (vi/jp/en): `announcements.stuck-nudge.{body,switchButtonLabel}` updated copy mentioning the new option, plus a top-level `stuck-nudge.*` namespace for the click handler embeds (notForYou, flipFail, switched, DM).
- 370/370 tests pass.

### Local-sync rollout summary
All 6 phases shipped (5711423, 6f54178, 5355dce, 4e6a642, 9d6f78d, 946f0ca, plus this commit). Users now have a complete browser-companion sync path that bypasses the public-log requirement entirely. Mutex enforced at 3 layers (Mongo write, handler pre-check, CAS filter). Streaming SQLite handles multi-GB encounters.db files. UI surfaces (/raid-status Sync button, /raid-check Manager view, stuck-nudge embed) all adapt to the active sync mode.

## 2026-05-10 (Phase 5 - UI button-flip)

### Changed (/raid-status + /raid-check adapt to local-sync mode)
- `/raid-status` Sync button now swaps based on user's sync mode:
  - **bible mode** (existing): Primary button "Sync ngay" / "Sync (Xm)" with cooldown countdown, customId `status:sync`.
  - **local mode** (new): Link button "🌐 Open Web Companion" pointing at `${PUBLIC_BASE_URL}/sync?token=<jwt>` (token freshly minted at render). Click opens browser; web companion auto-loads with the user's identity.
  - **off**: button hidden (existing behavior).
  - Mutex enforcement: `showSync = autoManageEnabled || localSyncEnabled` so either mode shows a button. Both-on never happens (Phase 1 mutex), but local takes precedence in `buildSyncButton` if it ever did.
- `bot/handlers/raid-status/sync.js` `buildStatusUserMeta` now exposes `localSyncEnabled` + `lastLocalSyncAt` so the view layer can branch without re-fetching.
- `/raid-check` Manager view (`raid-check/all-mode.js`):
  - "Bật auto-sync hộ" button **hidden** when target user has `localSyncEnabled: true`. Manager cannot bind a browser FSA permission for someone else; surfacing the button would be a no-op at best, mutex violation at worst.
  - "Tắt auto-sync hộ" also hidden in local mode (Manager isn't who flipped the local flag, shouldn't be the one flipping it back either).
  - Edit Progress + view-toggle buttons stay (Manager spot-check still works).
- `tryEnableAutoManage` server-side mutex: filter now requires `localSyncEnabled !== true`. Race condition safe - if a user opts into local between embed render and Manager click, the CAS misses and a new "local-locked" outcome surfaces a clear notice instead of silently writing.
- 6 new locale keys (vi/jp/en): `raid-status.sync.localOpenButtonLabel`, `raid-auto-manage.enableButton.localLocked{Title,Description}`, `raid-auto-manage.enableSelf.localLocked{Title,Description}`.
- 370/370 tests pass.

## 2026-05-10 (Phase 4.5 - streaming SQLite)

### Changed (web companion swaps sql.js -> wa-sqlite for multi-GB file support)
- **Why:** Real-world LOA Logs `encounters.db` files run 1-4+ GB after months of meter data. sql.js requires the full file as a single Uint8Array passed to its constructor; Chrome caps ArrayBuffer around 2 GB practical. 4 GB files failed with `NotReadableError` mid-read. la-utils inspection (slice patterns + IndexedDB FileSystemHandle storage) confirmed the fix is streaming SQLite via custom VFS.
- New `web/file-vfs.js` - a read-only async VFS for wa-sqlite that streams from `File.slice()`. SQLite only fetches the B-tree pages it actually needs (tens of MB even for 4 GB files). Refuses writes (read-only by design).
- `web/app.js` rewritten to use wa-sqlite (asyncify build) loaded lazily from jsdelivr: `wa-sqlite-async.mjs` + `src/sqlite-api.js` + the custom file-vfs. Lazy ESM imports keep page-load light when no file is dropped.
- Schema detection via `PRAGMA table_info(encounter)` - adapts column names to whichever LOA Logs version wrote the file. Handles `current_boss_name` vs `current_boss`, `last_combat_packet` vs `fight_start`, `local_player` vs `local_player_name`. Surfaces a clear error listing actual columns when nothing matches.
- Removed `<script src=".../sql-wasm.js">` from `index.html`; wa-sqlite loads via dynamic import in `app.js` instead.
- Smoke-tested static serving: `/sync`, `/sync/app.js`, `/sync/file-vfs.js`, `/sync/styles.css` all 200.
- 370/370 tests pass (no test changes; this is purely web-side).

## 2026-05-10 (Phase 4 - real sync wired)

### Added (local-sync Phase 4 - POST /api/raid-sync wired end-to-end)
- New `bot/services/local-sync/apply.js` - maps web companion deltas (`{ boss, difficulty, cleared, charName, lastClearMs }`) → `applyRaidSetForDiscordId` calls. Reuses `getRaidGateForBoss` from `bot/models/Raid.js` (the existing bible-side boss→raid table). Cumulative gate expansion (G2 cleared writes [G1, G2]) + char+raid+mode bucketing so 8 raw clears → 1 write per char. Returns structured summary with 4 buckets: `applied / skipped / unmapped / rejected`.
- New `bot/services/local-sync/sync-endpoint.js` - factory that builds the `POST /api/raid-sync` handler. Auth chain: Bearer token (or `?token=` fallback) → JWT verify → state check (`localSyncEnabled === true`, stale-POST guard returning 409) → apply → stamp `lastLocalSyncAt`. CORS preflight handled. 256 KB body cap. JSON-only.
- `bot.js` wires the endpoint into the HTTP server's apiHandlers map at boot. Reuses the existing `User` Mongo model and the new `applyRaidSetForDiscordId` thunk export from `bot/commands.js`.
- `bot/commands.js` exposes `applyRaidSetForDiscordId` as a thunk (let-binding wrapper) so external consumers can take a stable reference at module-load time even though the binding is filled lazily during command-factory init.
- Web companion (`web/app.js` + `web/index.html`) now actually POSTs. Preview table shows char column, "Sync now" button enables when there's data, success embed shows applied/skipped/unmapped/rejected with per-row reasons. Failed encounters stay in the preview but are NOT POSTed (only `cleared=1` rows go on the wire).
- 17 new tests in `test/local-sync-apply.test.js` cover difficulty normalization, target resolution (known boss / unknown / fallback), bucketing (dedup, cumulative gate, case-insensitive char match), and the apply pipeline 6-way outcome dispatch (applied / skipped / unmapped / rejected with 4 reason variants).
- Smoke-tested end-to-end: valid POST returns 200 with structured summary, missing token → 401 "missing token", forged token → 401 "token signature".
- 370/370 tests pass (was 353, +17 apply tests).

## 2026-05-10 (Phase 3 - web companion shipped)

### Added (local-sync Phase 3 - web companion + HTTP server)
- New HTTP server at `bot/services/local-sync/http-server.js` using Node's built-in `http` module (no Express dependency). Listens on `process.env.PORT || 3000`, binds 0.0.0.0 for Railway. Routes: `GET /` and `GET /health` return 200 OK (Railway probe), `GET /sync/*` serves static files from the new `web/` folder, anything else 404. Path traversal sandboxed - resolved paths must stay inside `webDir`.
- `web/index.html` + `web/app.js` + `web/styles.css` - vanilla web companion. Parses the `?token=` query, decodes the HMAC payload to display "Linked as Discord user X · valid for ~N min", offers drag-and-drop OR `showOpenFilePicker` for `encounters.db`, loads sql.js WASM from cdnjs, queries last-7-day encounters grouped by boss + difficulty + cleared, renders a preview table. **Phase 3 is dry-run only** - no POST yet (Phase 4 wires that).
- `bot/services/local-sync/tokens.js` - HMAC-SHA256 short-lived tokens (default 30 min TTL) using Node's built-in `crypto`. No `jsonwebtoken` dependency. Constant-time signature compare. 10 new tests cover roundtrip, custom TTL, sub-minute clamp, malformed/forged/payload-tamper/expired rejects, and missing-secret throw.
- `/raid-auto-manage action:local-on` success embed now mints a token + builds `${PUBLIC_BASE_URL}/sync?token=<jwt>` and adds an "Open Web Companion" link button when `PUBLIC_BASE_URL` and `LOCAL_SYNC_TOKEN_SECRET` env vars are set. Falls back to the existing no-link copy when env is unset (degraded mode - flag still flips, just no companion link).
- `bot.js` boots the HTTP server alongside the Discord client. Skippable via `LOCAL_SYNC_HTTP_DISABLED=true` for degraded deploys.
- 6 new locale keys (`localEnable.successDescriptionWithLink` + `localEnable.openButtonLabel` per vi/jp/en).
- 353/353 tests pass (was 343, +10 token tests).

### New env vars (set in Railway before redeploy)
- `LOCAL_SYNC_TOKEN_SECRET` - HMAC key for the web-companion link tokens. Required (>= 16 chars). Mint throws if missing/short.
- `PUBLIC_BASE_URL` - public-facing URL of the Railway deploy, e.g. `https://lostarkbotmanageraid.up.railway.app`. Required for the local-on success embed to include the link button.
- `LOCAL_SYNC_HTTP_DISABLED` (optional) - set to "true" to skip the HTTP server entirely (degraded deploy mode).

## 2026-05-09 (later 13)

### Added (local-sync Phase 2 - /raid-auto-manage extends with local-on / local-off)
- `/raid-auto-manage` autocomplete now offers 2 new actions: `local-on` (opt-in to local-sync mode) and `local-off` (disable). Filter logic reads BOTH `autoManageEnabled` and `localSyncEnabled` so the dropdown hides redundant + mutex-blocked options (e.g. `local-on` is hidden when bible is already on, since the strict-mode mutex would reject it anyway).
- `local-on` calls `setLocalSyncEnabled(force:false)` from the new local-sync service module. On mutex conflict (bible auto-sync is on), surfaces a "tắt bible trước" notice with the exact action to run. Success embed explicitly states the web companion site is still being built (Phase 3) so the user knows to expect a follow-up DM.
- `local-off` clears localSyncEnabled + localSyncLinkedAt. Note in the disable embed reminds the user that browser FSA permission must be cleared from the web tab manually (the bot can't reach into the browser).
- The existing `on` (bible-enable) path now pre-rejects when `localSyncEnabled` is true - cheaper than letting the probe fire HTTP requests then unwinding.
- `status` action embed restructured to a 2-row layout: bible mode (Opt-in / Last success / Last attempt - existing fields, now labeled "Bible · …") + local mode (Opt-in / Last sync, with empty 3rd field for row break). One Mongo read via `getSyncStatus`.
- 22 new locale keys across vi/jp/en covering the new mutex notices, redundant rejects, success/disable embeds, status row, and autocomplete labels. JP gets full Senko-flavor (ですわ / ～♪).
- `/raid-auto-manage action` description in definitions.js updated to reflect the 6 actions (was 4).
- 343/343 tests still pass (no new tests this commit; mutex helper already covered in Phase 1).
- **No-op until Phase 3**: opting in via `local-on` flips the flag but the web companion link doesn't exist yet; user has to wait. Phase 3 ships the link.

## 2026-05-09 (later 12)

### Added (local-sync foundation - Phase 1 of 6)
- New `bot/services/local-sync/` module with mutex-enforced state helpers for the upcoming local-sync mode (browser companion reads `encounters.db` via FSA API + sql.js, POSTs deltas to bot). Pattern inspired by la-utils.vercel.app.
- `User.localSyncEnabled` / `lastLocalSyncAt` / `localSyncLinkedAt` schema fields. Mutex with the existing `autoManageEnabled` (bible auto-sync) is enforced at the Mongo write layer via conditional findOneAndUpdate so two concurrent flips can't both succeed.
- 4 helpers: `setLocalSyncEnabled` (with optional `force` flag for the stuck-private-log "Switch to local sync" CTA), `setBibleAutoSyncEnabled` (mirror with `stampLastAttempt` for the daily-tick race-guard), `getSyncStatus` (read-only snapshot of both modes' freshness), `recordLocalSyncSuccess` (called when web companion POST lands).
- 16 new tests in `test/local-sync-state.test.js` cover both happy paths, conflict-probe disambiguation (no_user vs conflict), force-mode atomic dual-flip semantics, stale-POST guard, and the missing-UserModel defensive throw.
- 343/343 tests pass (was 327).
- No UI / handler changes yet - Phase 2 wires `/raid-auto-manage` actions `local-on` / `local-off` over these primitives.

## 2026-05-09 (later 11)

### Changed (text-parser hints + stuck-nudge follow "ping target's lang" rule)
- `bot/services/raid-channel-monitor.js` `handleRaidChannelMessage` swapped `guildLang` for `authorLang` (resolved from `message.author.id`) across all 14 user-directed t() call sites: parse-error hints (multi-gate / multi-raid / multi-difficulty / invalid-combo / invalid-gate / no-roster / errorNotFound / errorIneligible / errorSystem / errorPartialNote / errorRetryNote), the public `whisperAck`, and the public `dmFallback`. All of these auto-ping or explicitly mention the poster, so the audience-of-one is them. Other channel members are now an incidental audience.
- `postSpamWarning` and `postEmptyContentWarning` now resolve the addressee's per-user lang internally instead of reading the guild's broadcast lang. Reply auto-mention pulls the addressee's eye, so they're the reader.
- Welcome embed (`postRaidChannelWelcome`) stays on `guildLang` - that's a true channel-wide broadcast with no specific user pinged.
- `bot/services/raid-schedulers.js` `nudgeStuckPrivateLogUser` now resolves the target user's lang via `getUserLanguage(discordId, ...)` instead of the host guild's broadcast lang. The body has a `<@discordId>` mention, so it's user-addressed.
- Pattern matches the `add-roster.js:897-907` precedent ("Channel ping content uses the TARGET's lang") - same rule applied consistently across the codebase.
- 327/327 tests pass.

## 2026-05-09 (later 10)

### Fixed (Side tasks view JP/EN locale leak)
- `bot/utils/raid/task-view.js` per-character body now reads `Daily` / `Weekly` section headers and the `(no tasks)` placeholder from a new `task-view.{dailyHeader,weeklyHeader,emptyCell}` namespace. JP viewers see "デイリー" / "ウィークリー" / "(タスクなし)", EN sees the English forms; VN keeps "Daily" / "Weekly" as gamer loanwords for parity with the existing footer keys.
- `bot/utils/raid/shared-tasks.js` `getSharedTaskDisplay` now threads `lang` into `formatSharedResetLabel` for the non-scheduled branch (lines 466-468). Previously it dropped the arg, so daily/weekly shared tasks rendered "Mỗi ngày" / "Mỗi tuần" even when the viewer was on JP/EN. Daily tasks like "Stronghold Plants" now render as "毎日" in JP, "Daily" in EN.
- Threaded `lang` into all 3 `buildAccountTaskFields` callers (raid-status/task-ui, raid-check/all-mode, raid-check/task-view-ui). Helper defaults to `vi` for callers that haven't migrated yet.
- Note: Discord client renders `<t:N:R>` ("in an hour") and `<t:N:f>` ("May 9, 2026 10:00 PM") in the viewer's Discord locale, not the bot's app-level lang. Those are not bot-controlled.
- 327/327 tests pass.

## 2026-05-09 (later 9)

### Changed (`/raid-channel config action:set-language` reveals current language)
- Running `set-language` without picking a `language:` value no longer warns - it now renders a neutral info embed showing the guild's active broadcast language ("Ngôn ngữ broadcast hiện tại: 🇻🇳 Tiếng Việt") plus the cú pháp đổi. Admin probe-and-change in one knob, không cần nhớ riêng `action:show`.
- Added `raid-channel-language.currentTitle` / `currentDescription` to vi/jp/en, dropped the dead `missingTitle` / `missingDescription` keys (no other call sites). JP and EN got native copies in the same Senko/professional tone as the surrounding `raid-channel-language.*` block.
- 327/327 tests pass.

## 2026-05-09 (later 8)

### Changed (`/raid-status` JP coverage complete)
- `raid-status/task-ui.js` Side-tasks view now reads every user-visible string from the new `raid-status.taskView.*` keys. Empty-state description, main description, shared-task header, view toggle (📋 Tiến độ raid / 📝 Side tasks), char filter dropdown ("🌐 Tất cả character · X/Y", placeholder, descriptions), bulk/single toggle placeholders, "no task yet" placeholders, and footer counters (`{n}/{total} task chung · daily · weekly · Page X/Y`) all flow through `t()`. JP gets full Senko-flavored copies (デイリー / ウィークリー / 共通タスク with ですわ / ～♪ tone).
- `raid-status.js` Sync button + sync notice/followup blocks migrated to `raid-status.sync.*`. Covers the dynamic button label (`Sync ngay` / `Sync (X)` cooldown form), the "session-locked" lock notice, the "Cậu chưa bật auto-sync" gate, the cooldown notice, and the 3 followup outcome embeds (applied / synced-no-new / failed) with the success / neutral / failed-trouble titles.
- `createRaidStatusTaskUi` now takes `lang` via deps; raid-status.js threads the viewer's resolved language down into the factory at command entry time.

### Notes
- 320/320 tests pass.
- /raid-status is now fully JP-aware end-to-end (main view + raid filter dropdown + Side tasks view + Sync button + every notice/followup). JP viewers see consistent Artist voice across the entire surface.
- Remaining surfaces still hardcoded VN that JP viewers will see in VN: `/raid-set` confirmations, `/raid-task` replies, `/raid-share` (deferred per active bug-fix), `/add-roster` / `/edit-roster` / `/remove-roster` pickers, `/raid-channel`, `/raid-announce`, `/raid-auto-manage`, `/raid-check`. These are independent slash commands - migrate one per follow-up commit.

## 2026-05-09 (later 7)

### Changed (`/raid-status` raid-filter dropdown locale-aware)
- `raid-status/raid-filter.js` reads its strings (placeholder, "All raids", per-raid `pending · 🛡️ ⚔️` suffix) from the new `raid-status.filter.*` locale namespace. VN viewers see "Tất cả raids ({n} chưa clear)", JP viewers see "すべてのレイド (未完了 {n} 件)". Closes the gap surfaced by Traine on the live VN view where the dropdown still showed "All raids (33 total pending)" while the surrounding embed had migrated.
- Each per-raid entry's label now resolves through `getRaidModeLabel(raidKey, modeKey, lang)` so JP users see "アクト4 ノーマル" / "セルカ ハード" in the dropdown instead of the canonical English `raid.raidName`. Internal sort key remains canonical English so the order stays stable across locale switches.

### Notes
- 320/320 tests pass.
- Still pending for /raid-status JP coverage: `raid-status/task-ui.js` (Side tasks view labels), `raid-status/sync.js` (Sync button copy), `raid-status/task-actions.js` (toggle reply messages). Those are hardcoded VN today so JP viewers see VN there.

## 2026-05-09 (later 6)

### Added (i18n infrastructure + JP locale + /raid-language)
- New `bot/locales/{vi,jp,en}.js` packs + `bot/locales/index.js` registry. Vi (default) and JP are first-class locales offered in `/raid-language`; EN is a partial pack used only by the `/raid-help language:en` slash override. Per-locale files (instead of a single dictionary) so adding a language is one new file with no edits to existing packs.
- `bot/services/i18n.js`: `t(key, lang, vars)` resolver with dot-notation lookup, array-aware `{var}` interpolation, vi fallback for missing keys, and an in-process `getUserLanguage(discordId)` cache invalidated on `setUserLanguage`. `User.language` field added (default `"vi"` so legacy users see no change).
- New `/raid-language` slash command - ephemeral picker dropdown (🇻🇳 Tiếng Việt · 🇯🇵 日本語) that persists on the User doc and renders confirmation in the freshly-picked language. Wired through `definitions.js`, `commands.js` dispatcher, and `bot.js` select route (`raid-language:select`).

### Changed (`/raid-help` refactor)
- `bot/handlers/raid-help.js` now holds only language-neutral metadata (`SECTION_ORDER`, `SECTION_META` with icons + option keys + required flags). All labels, shorts, examples, notes, and option descriptions moved to `raid-help.sections.<key>.*` keys in each locale pack so adding KR/CN later means dropping `kr.js` and updating no handler. JP voice for help text is intentionally cuter (です/ますわ/～♪) per Senko-chan flavor brief.
- `definitions.js` adds `日本語` to the `/raid-help language:` choice list. Slash option still wins as a per-call override; otherwise the viewer's stored `/raid-language` preference selects the locale.

### Added (`/raid-status` JP coverage - view layer)
- `bot/utils/raid/labels.js` introduces `getRaidLabel`, `getModeLabel`, `getRaidModeLabel` for render-time raid name resolution. Models stay canonical EN; locale lookup happens at format time. JP picks katakana renditions: アクト4 / カゼロス / セルカ + ノーマル / ハード / ナイトメア.
- `formatRaidStatusLine(raid, lang)` is now lang-aware (back-compat: omitting `lang` falls back to `raid.raidName`). `/raid-status` view (`view.js`) threads `lang` through `buildAccountPageEmbed` / `buildAccountFreshnessLine` / `buildStatusFooterText` / `buildPiggybackOutcomeLine` and reads every user-visible string (freshness lines, gold rollup, no-roster notice, side badges, page footer) via `t(...)`.
- `/raid-check`'s shared use of `buildAccountPageEmbed` continues to work without lang and renders in vi (the existing default). Migrating raid-check + raid-set autocomplete + raid-filter dropdown to JP is staged for a follow-up commit.

### Notes
- 319/319 tests pass.
- `/raid-share` is intentionally not migrated yet - the handler is in active bug-fix; locale keys (`share.*`) are pre-added in vi.js / jp.js so the migration is a one-shot edit when the bug-fix lands.

## 2026-05-09 (later 5)

### Fixed
- `/raid-status` now rebuilds the full own+shared roster list after Sync and Task-view toggles. Before this, a viewer who had incoming `/raid-share` access could lose shared roster pages from the active embed after any path reloaded only their own `User` doc.
- `/raid-task` share-aware autocomplete now resolves the picked shared roster before listing characters, removable side tasks, roster-level shared tasks, and shared preset status. Same-named own rosters keep precedence over shared rosters so a user cannot accidentally write into a manager's roster when their own roster has the same name.

## 2026-05-09 (later 4)

### Added (roster-share Phase 2e: side-task toggle on shared pages)
- `/raid-status` side-task toggles (bulk row, single row, shared-task row) now route the write to the share owner's `User` doc when the current page is a shared roster. The select handler reads `accounts[currentPage]?._sharedFrom` (set by `buildMergedAccounts` in Phase 2a) and passes the resolved discordId into `toggleSharedTask` / `toggleBulkSideTask` / `toggleSingleSideTask`. When the share is view-level the toggle is silently no-op'd with an audit log line so the embed redraws unchanged - rejecting with an embed mid-`StringSelectInteraction` would clobber the dropdown.
- Audit log emits `[raid-status side-task toggle] share-write executor=B owner=A kind=<single|bulk|shared>` for every write that crosses owners, and `view-only share rejected` for blocked clicks. Direct toggles on B's own pages stay silent (no audit log) so the channel-monitor stays quiet on the common case.

### Notes
- 316/316 tests pass.
- This commit closes out the Phase 2 family. /raid-share grant + revoke + list, plus all main read+write flows (/raid-status render + Sync hide + side-task toggle, /raid-set autocomplete + slash + button, /raid-task autocomplete + every subcommand, raid-channel text parser) now respect the share grant. Manager A who runs `/raid-share grant target:B permission:edit` lets B run effectively all of A's day-to-day raid bookkeeping without any further plumbing.

## 2026-05-09 (later 3)

### Added (roster-share Phase 2d: zero-own viewer)
- `/raid-status` no longer hits the "Cậu chưa có roster nào" gate when the caller has zero own rosters but at least one incoming `/raid-share grant`. The early-exit now consults `getAccessibleAccounts(discordId)` and only bails when there are neither own accounts nor any active share. For the share-only path the refresh-userDoc dance (`loadStatusUserDoc`) is skipped because there's no own roster to refresh; a minimal stub doc keeps downstream readers (`buildStatusUserMeta`, raid-filter aggregate, etc.) from NPE-ing on missing fields.
- The second defensive gate after the refresh step is now share-aware: it only bails when the merged accounts array would still be empty, so a viewer who only ever had shared rosters lands on the rendered embed instead of the "no roster" notice.

### Notes
- 316/316 tests pass.
- Side-task toggling on `/raid-status` shared pages (`raid-status/task-actions.js`) is the last remaining piece of the Phase 2 family. Its code path is independent of the slash-command surface integrated in Phase 2c, so it ships as a follow-up.

## 2026-05-09 (later 2)

### Added (roster-share Phase 2c: /raid-task integration)
- `/raid-task` now spans rosters shared to the executor via `/raid-share grant`. New `resolveTaskWriteTarget(executorId, rosterName)` helper (inside `createRaidTaskCommand`) consults `getAccessibleAccounts` to detect whether a target roster is shared; on hit it returns the owner's `discordId` so the existing saveWithRetry closures naturally load and mutate the right `User` doc.
- All 7 write handlers wired through the helper: `handleAddSingle`, `handleAddAll`, `handleSharedAdd` (only when targeting a single roster, not when `applyAllRosters: true`), `handleSharedRemove`, `handleRemove`, `handleClear`, and `handleClearConfirmButton`. Each handler short-circuits with a centralized `buildViewOnlyShareEmbed` rejection embed when the share is `view`-level so a view-only viewer never reaches saveWithRetry. Audit logs emit `[raid-task] share-write executor=B owner=A cmd=<sub> roster=X` (and `share-preview` for the read-then-confirm flow `handleClear` opens).
- `/raid-task` `roster` autocomplete now appends rosters shared to the executor with `👥 Name · N chars · M task · shared by Alice` (and `· 👁️ view` for view-level shares so the executor sees they cannot edit even if the roster is pickable). Owner's own rosters keep the existing `📁` icon.
- `handleSharedAdd` keeps `applyAllRosters: true` scoped to the executor's OWN rosters only. Share grants are guest passes, not full ownership; bulk-applying a shared task across someone else's rosters would overstep the share contract.

### Notes
- 316/316 tests pass.
- Side-task toggling on `/raid-status` shared pages (Phase 2d) is still pending: it lives in `raid-status/task-actions.js` and uses a different code path than the slash command surface integrated here.
- Zero-own viewer support (also Phase 2d) still defers; B with `accounts.length === 0` but incoming shares still hits the "Cậu chưa có roster nào" gate. Fix needs synthesized stub seedDoc + skip refresh-userDoc steps.

## 2026-05-09 (later)

### Changed
- Hide the `🔄 Sync ngay` button on `/raid-status` shared pages. The sync action runs against the viewer's own `lastAutoManageAttemptAt` record - firing it while paginated to Manager A's shared roster would refresh B's accounts but not A's, which is confusing. Owner A still gets the button on their own `/raid-status`. UX: only B's own pages show Sync, so the button's behavior matches its label.

## 2026-05-09

### Added (roster-share Phase 2b: /raid-set + text parser write paths)
- `/raid-set` autocomplete (`roster` field) now lists rosters shared to the executor via `/raid-share grant` alongside their own + helper-registered rosters. Shared entries render with `👥 RosterName · N chars · shared by Alice` (and `· 👁️ view` for view-level shares so the executor sees they cannot edit even if the roster is pickable). `resolveRosterOwner` gained a third tier (after own + helper-registered) that consults `getAccessibleAccounts` to find shared rosters by name and returns the owner's User doc + `viaShare: true` marker so existing executor-not-owner branches inherit naturally.
- `applyRaidSetForDiscordId` auth check (the `executorId !== discordId` branch) now accepts share-edit access: an executor authorized via `/raid-share grant target:executor permission:edit` passes the gate even though `account.registeredBy !== executor`. View-level shares are filtered out by `canEditAccount` so a view-only viewer can never write through this path. Helper-Manager flow (`registeredBy === executor`) keeps the same precedence so existing helper-add behavior is unchanged.
- Raid-channel text parser (e.g. posting `Brel Hard Char1`) now resolves the char name across the message author's accessible pool via `findAccessibleCharacter`. When the char belongs to a shared roster (Manager A's roster shared to author B), the write is routed to A's User doc with executorId stamped to B; `applyRaidSetForDiscordId` then takes the share-edit branch. When the char is in B's own roster, behavior is identical to before. Audit log emits `[raid-channel] share-write executor=B owner=A char=X raid=Y` so post-hoc tracing works.

### Notes
- 316/316 tests pass.
- Side-task flow (`/raid-task`) is Phase 2c: ~10 distinct `User.findOne({ discordId })` call sites across add / remove / clear / shared-add / shared-remove subcommands, each with different semantics. Splitting Phase 2c into a dedicated commit keeps the side-task refactor reviewable in isolation. For now, `/raid-task` write paths are still scoped to the executor's own User doc; B cannot toggle/add side tasks on A's shared chars yet.
- Polish remaining (`Phase 2d` style): hide Sync button on shared `/raid-status` pages; allow viewers with zero own rosters to see shared-only views (currently gated by the `accounts.length === 0` early-exit).

## 2026-05-05 (later 2)

### Added
- `/raid-status` now renders shared rosters alongside the caller's own. After loading the caller's `User` doc, the handler calls `getAccessibleAccounts(viewerDiscordId)` and merges every roster owned by a Manager A who has run `/raid-share grant target:B` against B (the caller). Shared accounts are converted to plain objects and tagged with `_sharedFrom` so the view can badge them without leaking foreign Mongoose subdocs into save paths.
- View badge: shared pages render with a 👥 header icon (instead of 👑/📁) and a `· 👥 Shared by Alice (edit)` suffix on the page title. The auto-sync state badge and the `Last synced / Sync ready` freshness lines are suppressed on shared pages because those values belong to owner A's settings, not the viewer's. `Last updated` stays because it reads from the account subdoc itself (which travels with the share).

### Notes
- 316/316 tests pass (no regressions; existing freshness / page-render tests still cover own-roster paths).
- B with **zero own rosters** still hits the "Cậu chưa có roster nào" early-exit. The merge happens after B's own `User` doc is loaded so the gate stays the same shape as before; supporting "B has only shared rosters" needs a small early-exit refactor and is deferred to a follow-up.
- Sync button on a shared page still operates on the viewer's own discordId (B's accounts only), so clicking Sync while paginated to A's shared roster will refresh B's stuff but not A's. That's the safer default - B should not trigger sync-cooldown stamps on A's auto-manage record. A polish pass can hide the Sync button on shared pages later.
- **Write paths still pending (Phase 2b):** `/raid-set`, `/raid-task`, and the raid-channel text parser still scope writes by the caller's own `User` doc. So even though B sees A's rosters in `/raid-status`, B cannot yet update A's progress through those flows. The grant's `accessLevel: 'edit'` records the intent; activating it requires plumbing `getAccessibleAccounts` + `canEditAccount` into ~5 sub-handlers in `raid-set.js`, the text parser, and `/raid-task`. Splitting that work into a dedicated commit keeps the write-path refactor reviewable in isolation.

## 2026-05-05 (later)

### Added
- `/raid-share` command (Manager-only): `grant target:@B [permission:edit|view]`, `revoke target:@B`, `list [direction:both|in|out]`. Manager A can share roster access with grantee B; share is all-or-nothing per (A, B) pair (B sees ALL of A's rosters when share is active). Default permission `edit` (B can update progress); A can downgrade with `permission:view` for read-only. Re-running grant on same target overwrites the access level rather than creating a duplicate document. Auto-suspends when A is no longer in `RAID_MANAGER_ID` (existing share records stay; helper filters them out).
- `bot/models/RosterShare.js` Mongoose schema for the `roster_shares` collection. Unique index on `(ownerDiscordId, granteeDiscordId)` so upsert-style grants work.
- `bot/services/access-control.js` exposes `getAccessibleAccounts(viewerDiscordId)`, `canEditAccount(viewerDiscordId, ownerDiscordId)`, `findAccessibleCharacter(viewerDiscordId, charName)`. DI-friendly (accepts injected `User`, `RosterShare`, `isManagerId` so tests don't need a real Mongo).

### Notes
- 316/316 tests pass (9 new access-control tests covering own-only, shared-merge, view-vs-edit, manager-suspension, char lookup paths).
- **This commit ships the share *mechanism* (grant + revoke + list + DB record + access-control helper) but does NOT yet wire shared rosters into `/raid-status`, `/raid-set`, `/raid-task`, or the raid-channel text parser.** A grant currently records intent without changing what B sees in those flows. The next commit (planned) will swap the `userDoc.accounts`-centric loops in `handleStatusCommand` and `/raid-set` autocomplete to consume `getAccessibleAccounts(viewerDiscordId)` instead, plus expand the text parser's char-name lookup to span the same accessible pool.
- Splitting mechanism vs activation lets the command surface go through review while integration is tested in isolation in the follow-up. Existing flows are completely unchanged in this commit; production behavior pre-grant is identical to today.

## 2026-05-05

### Changed
- Manager privilege: roster refresh cooldown drops from **2 hours to 10 minutes** for users in `RAID_MANAGER_ID`. Mirrors the existing manager privilege on `/raid-auto-manage` sync (15s vs 10m). Regular users keep the conservative 2-hour spacing so we don't hammer lostark.bible during long browse sessions.
- `/raid-status` freshness line (`Last updated <t:R> · Refresh ready <t:R>`) now uses the per-viewer cooldown when computing the next-eligible time. A manager viewing their own /raid-status sees Refresh ready in ~10m, a regular user still sees ~2h. Wording unchanged.
- `/raid-check` user query (which is restricted to managers by design) widens its stale-roster cutoff from 2h to 10m at the query layer. More recently-stale rosters now surface as candidates so the lazy-refresh path can pull fresh iLvl before scanning, matching the same cooldown the manager would hit on their own /raid-status.
- New `getRosterRefreshCooldownMs(discordId)` helper in `services/manager.js` is the single source of truth for the per-user value. Wired through `commands.js` -> `handlers/raid-status.js` -> `view.js` deps so the freshness line and the next-eligible <t:R> computation read from one place. `roster-refresh.js` `isAccountRefreshStale` / `hasStaleAccountRefreshes` / `formatRosterRefreshCooldownRemaining` accept an optional `cooldownMs` arg; default unchanged so non-viewer call sites stay on the conservative 2h.

### Tests
- 307/307 tests pass. Updated the `raid-check user query filters by raid floor while preserving stale refresh candidates` assertion to reference the new `MANAGER_ROSTER_REFRESH_COOLDOWN_MS` constant exposed via `__test`.

## 2026-05-07

### Changed
- Chaos Gate and Field Boss shared-task presets now use the fixed `UTC-4` schedule instead of Pacific time. A source slot like Thu 11:00 UTC-4 now displays as Thu 22:00 VN, not Fri 01:00 VN.
- Updated `/raid-help`, `/raid-status` Task view copy, and README schedule wording from NA West/PT to UTC-4.

### Tests
- Updated scheduled shared-task tests to pin the new UTC-4 slot keys and VN dropdown time.

## 2026-05-06

### Changed
- `/raid-status` and `/raid-check raid:all` now render Serca like the other weekly-lockout raids: a 1740+ character shows one Serca line, defaulting to Serca Nightmare until the character actually clears/marks a lower mode. A Serca Hard or Serca Normal clear now replaces the Nightmare line instead of appearing beside it.
- Task view character headers now stay raid-view-like and compact (`name · iLvl` with a non-breaking separator). CP is intentionally omitted from Task view so checklist cards stay focused and do not wrap inside Discord's narrow inline columns.
- Scheduled shared-task rows now avoid repeating the same timestamp twice. Task view keeps Discord's relative + local absolute timestamp, while the compact VN time stays in dropdown labels.

### Tests
- Added a regression test covering Serca 1740+ status display for default Nightmare, cleared Hard, and cleared Normal.
- Added Task view coverage for compact `name · iLvl` headers.
- Updated scheduled shared-task display tests to pin the shorter timestamp format.

## 2026-05-05

### Added
- Weekly gold tracking on `/raid-status`. Gold-earner character cards now append a `💰 earned / total G` line (unbound) computed from the per-(raid, mode, gate) gold table newly seeded into `RAID_REQUIREMENTS`. Per-account rollup goes in the description; cross-account rollup tails the existing `🌐 All accounts` line when paginating across rosters.
- New `/raid-gold-earner roster:<name>` slash command. Opens an ephemeral picker (5-min session) to flip `character.isGoldEarner` per character, hard-capped at 6 ticks per Lost Ark's gold-earner-per-account-per-week rule. Pre-checks the top 6 by iLvl on first open for legacy data (every char `false` from the pre-default-true world) so legacy users can confirm in one click.
- `getGoldForGate(raidKey, modeKey, gate)` and `getGoldForRaid(raidKey, modeKey)` exports on `bot/models/Raid.js`. `bot/utils/raid/character.js` exports `computeRaidGold`, `summarizeCharacterGold`, `summarizeAccountGold`, `summarizeGlobalGold`. `bot/utils/raid/shared.js` exports `formatGold` (locale-comma + `G` suffix).
- `getStatusRaidsForCharacter` now decorates every raid entry with `earnedGold` + `totalGold` so downstream surfaces don't recompute the gate-by-gate sum.

### Changed
- Schema default for `characterSchema.isGoldEarner` flipped from `false` to `true`. `buildCharacterRecord` mirrors the flip via `source?.isGoldEarner !== false` so missing/undefined fields opt in by default while explicit `false` (set via `/raid-gold-earner`) is preserved verbatim. Net effect: chars added through `/add-roster` after this release are gold-earners until the user explicitly unticks them.
- Gold-earner chars now carry a `· 💰` suffix in the `/raid-status` per-char header (right after the iLvl). The previous body line `💰 _Not gold-earner_` for non-earners was removed - the absence of the header marker is now the sole "not gold-earner" signal, freeing one line of body space per non-earner card. Existing body line for earners (`💰 earned / total G`) is unchanged.
- Per-account rollup line added to description: `💰 Earned this week: **X** / **Y**`. Suppressed when no gold-earner exists in the account so the line never reads `0G / 0G`. Account pages also surface a one-liner discoverability tip pointing at `/raid-gold-earner` when the account has at least one character.

### Tests
- 14 new gold tests in `test/raid-status.test.js` plus 13 new tests in `test/raid-gold-earner.test.js` cover the gold helpers, raid entry decoration, per-char + per-account + cross-account rendering, picker session state (pre-check fallback, cap-6 toggle rejection, ownership guard, stale-session UX, off-window-preserve on confirm). Full suite 287 → 303 passing.

### Docs
- README features list + commands table mention `/raid-gold-earner`. `/raid-help` adds a `💰 raid-gold-earner` section and updates the `raid-status` notes for the new header marker + dropped non-earner body line. Pinned welcome embed gold field rewrites to point users at the picker command.

## 2026-05-02

### Added
- `accountSchema.registeredBy` (`String`, default `null`): stamped with the helper Manager's discordId when `/add-roster target:U` runs, left null on self-add. Drives `/raid-set` authorization: a Manager who registered a roster on someone else's behalf keeps editing rights on that roster without re-checking the live `RAID_MANAGER_ID` allowlist. Backed by a partial multikey index `registered_by_scan` (filter: `registeredBy: $type "string"`) so cross-user autocomplete scans only the helper-Manager rows.
- `/raid-set` autocomplete now lists helper-added rosters alongside own rosters, marked `👥 <accountName> · giúp <ownerLabel>` (vs `📁` for own). Picking a helper roster routes character / raid / status autocomplete to the registered user's doc and routes the `applyRaidSetForDiscordId` write to that doc as well. Reply embed prepends a hint line confirming whose roster the write landed on.

### Changed
- `/add-roster` `persistSelectedRoster` stamps `registeredBy = session.callerId` only on a brand-new account when `actingForOther` is true. Existing accounts preserve their stamp on merge so a different Manager re-running `/add-roster` cannot silently take over the helper slot.

### Tests
- Added 7 `resolveRosterOwner` tests in `test/raid-set.test.js` (own match, helper match, own-wins-on-tie, miss, ambiguous cross-user collision, empty-input short-circuit, end-to-end helper-flow write isolation) and 3 `persistSelectedRoster` tests in `test/add-roster.test.js` (stamp-on-actingForOther, no-stamp-on-self-add, preserve-on-merge). Full suite 262 -> 272 passing, no regressions.

### Docs
- README `/raid-set` row + `raid-help` notes block document the helper-Manager flow and the `👥` autocomplete marker.

## 2026-04-30

### Changed
- `getSharedTaskDisplay` returns Vietnamese status labels (`Đang mở`, `Mở Mon 11:00 AM PT`, `Mỗi ngày`, `Mỗi tuần`) instead of mixing raw `daily`/`weekly`/`scheduled` keywords with `next ...` English prefixes. Status now reads as one consistent line in `/raid-status` Task view, the shared-task toggle dropdown, and `/raid-task shared-remove` autocomplete.
- `/raid-task shared-add` reply, cap-reached, and duplicate notices now use `formatSharedResetDetail()` so the cycle is rendered as `Daily (reset 17:00 VN)` / `Weekly (reset 17:00 VN thứ 4)` / `Theo lịch NA West (Pacific)` instead of interpolating the raw schema keyword. Copy also restored to Artist voice (`tớ`/`Artist`, `nha~` particle).
- `/raid-status` Task view empty state now lists both side-task and task chung commands with the correct required fields (`action:single roster:<roster>`) and both caps (3+5 per char vs 5+5+5 per roster), and notes Chaos Gate / Field Boss follow NA West (Pacific) windows.
- `/raid-status` Task view footer label changed from `shared` to `task chung` for consistency with the section header.

### Docs
- README `/raid-task` row + headline feature bullet now mention `shared-add` / `shared-remove`, `all_rosters:true`, `expires_at`, and the NA West scheduled presets.

## 2026-04-27

### Added
- `/raid-task` side-task tracker is now a full feature set: `add`, `remove`, `clear`, `action:all`, daily/weekly cycle support, and direct toggle from `/raid-status`.
- `/raid-status` Task view now supports bulk toggle by shared task name across a whole roster and shows a placeholder card for future roster-wide shared tasks.
- `/raid-check raid:all` now has a Manager-only Task view button so Managers can inspect a member's side-task progress without leaving the flow.
- `/raid-announce` gained Wednesday maintenance reminders with separate early-warning and countdown variants.
- Welcome pin got a clearer onboarding block for new members.

### Changed
- `/raid-check` is now a single entry point with no `raid` option. Cross-raid overview is the sole landing page; per-raid focus is reached via the inline raid-filter dropdown inside the embed. The legacy per-raid command path (~750 lines of render code + open-time bible piggyback) was deleted alongside its test scaffolding because the inline filter offered the same UX without doubling command surface. Edit/Sync button flows survive untouched - they still call `computeRaidCheckSnapshot(raidMeta)` per-button-click for context.

### Refactor
- Cleaned up the dead deps left behind by the per-raid `/raid-check` cull: `formatShortRelative`, `waitWithBudget`, `buildAccountFreshnessLine`, `pickProgressIcon`, and `getAutoManageCooldownMs` were no longer referenced in `raid-check.js` after the per-raid render path was deleted, so they were dropped from both the `createRaidCheckCommand({...})` call site in `raid-command.js` and the inner factory destructure. `getRaidRequirementChoices()` (sole consumer was the now-removed `RAID_CHECK_CHOICES`) was deleted from `data/Raid.js`. Stale `/raid-check raid:all` comments across `all-mode.js`, `raid-status.js`, and `task-view.js` were updated to plain `/raid-check`.
- Task view (`/raid-status` and `/raid-check`) per-task lines now mirror the Raid view's `[icon] [name] · [info]` format, appending `· daily` / `· weekly` to each task line. Decimal item-level precision is preserved in the char header (no more `1734.17` → `1734` truncation).
- Task view char headers bind the `name · itemLevel` separator with non-breaking spaces (` · `) so Discord can no longer wrap the iLvl onto a second line in narrow inline-field columns. Cleanest fix without padding the embed body or trimming decimals.
- `/raid-check raid:all` Task view now renders class icons in char headers (matching `/raid-status` Task view). The earlier empty-fallback was unintentional inconsistency, not a deliberate Manager-side simplification.
- `CHANGELOG` and help surfaces were rewritten to be more user-first: less internal jargon, more direct usage guidance.
- `/raid-help` was reworked around onboarding and practical command usage instead of Mongo / factory / routing details.
- `/raid-task` merged the old `add` and `add-all` split into one `add action:<single|all>` flow.
- `/raid-task` now requires `roster` across task flows so character autocomplete can scope correctly and avoid the Discord 25-choice cap.
- `/raid-status` pagination session was extended from 3 minutes to 5 minutes for parity with `/raid-check`.
- `/raid-status` and `/raid-check` now render freshness / sync readiness with Discord native relative timestamps instead of static text snapshots.
- `/raid-status` and `/raid-check` share task-card and progress-line helpers, reducing layout drift between the two surfaces.
- `/raid-announce`, `/raid-channel`, `/raid-auto-manage`, `/raid-check`, `/raid-status`, and related command replies were swept onto notice-embed UX instead of plain text.
- `/raid-check raid:all` Task view now shows a short read-only header + auto-reset note so the embed expands to a comfortable width instead of squeezing inline char cards into a narrow column.

### Fixed
- `/raid-help language:en` no longer leaks Vietnamese bullets after the round-31 rewrite.
- Newly added side tasks no longer get reset incorrectly inside the same daily/weekly cycle.
- Task toggle UI no longer silently drops tasks when an account has more than 25 total tasks; filtering is now per character.
- StringSelectMenu task/class icons no longer render as raw emoji markup in dropdown labels.
- Real-time countdown wording no longer produces awkward lines like `Next sync 16 seconds ago`; copy now uses neutral phrasing such as `Sync ready`.
- `/raid-channel` welcome embed no longer trips Discord's 1024-character field cap after adding maintenance copy.
- `/raid-status` and `/raid-check` now surface explicit sync outcomes instead of silently re-rendering after a click.
- `/raid-check` Manager Task view intentionally includes `sideTasks` in projection now that monitoring is a supported capability.
- `/edit-roster` Confirm no longer wipes a kept character's `/raid-task` side-task entries; the shared char-record builder now copies `sideTasks` alongside `tasks`.
- `/edit-roster` no longer silently deletes saved characters beyond the 20-character picker cap on legacy rosters; off-window chars stay untouched and the picker shows a dedicated warning.
- `/raid-status` side-task toggle now binds to the captured roster name instead of the page index, so a concurrent `/remove-roster` mid-session can no longer redirect the toggle into a different roster.
- `/raid-status`, `/raid-check`, and the bible-refresh path now auto-upgrade a character's stored raid difficulty when its iLvl crosses into a higher tier (e.g. Act 4 Normal -> Hard at 1720, Serca Hard -> Nightmare at 1740). Previously the stored mode from a prior `/add-roster` stuck even after iLvl bumps because `normalizeAssignedRaid` preferred the stored G1 difficulty over the best-eligible fallback. The fix only auto-promotes (never auto-demotes), so deliberate over-tier stamps and in-progress weekly completions keep their stored mode until reset.
- Welcome pin emoji no longer goes dead after each bot restart; the emoji bootstrap now dedups duplicate-basename asset files (preferring `.png`) instead of alternately deleting + reuploading the same persona's emoji and churning its ID. Removed `assets/artist-icons/{shy.webp,neutral.webp,note.jpg}` that were colliding with their `.png` siblings on `path.parse(filename).name`.

### Security
- Bot refuses to start when `NODE_TLS_REJECT_UNAUTHORIZED=0` is set in the environment. The variable disables Node's HTTPS certificate validation for every outbound call (Discord, MongoDB, lostark.bible) and exposes the deployment to MITM; the startup guard turns it into a deploy-time failure instead of a silent runtime hazard. `.env.example` documents the prohibition.
- `/raid-channel config` and `/raid-announce` now do a runtime `ManageGuild` permission check inside the handler. `setDefaultMemberPermissions(ManageGuild)` on the slash schema is a Discord-side render hint only; if registration ever drifts (e.g. a failed `deploy-commands.js` mid-update), Discord still routes invocations to the handler. The runtime backstop guarantees only members with Manage Server can mutate channel / announcement config.
- `/raid-check raid:all` Mongo projection drops `bibleSerial`, `bibleCid`, and `bibleRid`. They were unused in this surface (only `/raid-auto-manage` consumes them); removing them keeps Manager-side reads minimal under data-minimization principles.

### Refactor
- Extracted `buildAccountTaskFields()` into `bot/utils/raid/task-view.js` so `/raid-status` and `/raid-check` share the same task-card renderer and totals math.
- Extracted `pack2Columns()` and `formatProgressTotals()` into `bot/utils/raid/shared.js` to keep embed layout and footer icon ordering consistent across views.
- Added regression coverage around task reset seeding, per-character task filtering, shared task rendering, and maintenance reminder copy.

### Tests
- Test suite continued expanding across roster flows, task flows, status/check rendering, help copy, channel welcome embeds, and maintenance reminders.

## 2026-04-25

### Added
- `/raid-status` now surfaces the piggyback bible-sync outcome each time the user opens it.
- `/raid-check` user filters and `/raid-status` raid filters gained support/DPS breakdown hints.
- `data/Class.js` gained `SUPPORT_CLASS_NAMES` and `isSupportClass()`.

### Changed
- Major refactor split `commands/raid-check.js` into focused modules under `commands/raid-check/`.
- `raid-command.js` was split further into raid-domain modules for character, scheduling, and query concerns.
- Source tree cleanup renamed and reorganized database, model, and data directories.

### Fixed
- `/raid-check raid:all` no longer shows conflicting Hard/Nightmare progress cards for the same weekly-locked raid slot.

## 2026-04-24

### Added
- `/raid-check raid:all` overview mode: cross-user, cross-roster synthetic view with Edit support.
- `/raid-status` got a raid filter dropdown scoped to the caller's roster.
- `/raid-check` gained the Manager-only Edit button flow, reusing the core `/raid-set` write path.
- Raid Manager privilege tier was formalized off `RAID_MANAGER_ID`, including crown markers and faster auto-manage cooldown.
- Quiet hours (03:00-08:00 VN) were added for Artist persona messaging.
- `character.publicLogDisabled` schema flag was introduced.
- Freshness countdown lines landed in `/raid-status` and `/raid-check`.

### Changed
- `/raid-check raid:all` filter dropdowns became cross-reactive so user and raid filters reshape each other.
- Filtered views now hide ineligible characters when a raid filter is active.
- Manager crown moved from per-character labeling to the roster header.
- `/raid-status` auto-manage piggyback got a 2.5-second foreground budget with background completion fallback.
- Difficulty shorthand `nm` was remapped from Nightmare to Normal; Nightmare keeps `9m`.

### Fixed
- Over-geared characters no longer leak lower-difficulty completion into filtered views.
- `/raid-check raid:all` Edit no longer crashes on `raidMeta=null`.
- Edit Complete/Process/Reset paths now bind correctly to the combined `${raidKey}_${modeKey}` key.
- `raid-channel-monitor` no longer throws `normalizeName is not defined`.
- Edit-flow user dropdown no longer renders raw Discord IDs.
- `ensureFreshWeek` no longer wipes timestamps inside the current reset window.
- Auto-sync now self-heals diacritic-only roster-name mismatches.

## 2026-04-23

### Added
- `/raid-check` now prefilters Mongo by raid item-level floor and stale-account carve-out.
- New indexes were added for `accounts.characters.itemLevel` and `accounts.lastRefreshedAt`.
- Empty raid-channel messages now produce a warning instead of silently dropping.

### Changed
- Auto-manage sync cooldown increased from 5 minutes to 15 minutes to protect `bible.lostark`.
- Scheduler logging now distinguishes synced, attempted-only, skipped, and failed buckets.

### Fixed
- Auto-manage roster fallback no longer re-fetches the same roster repeatedly in one gather pass.

## 2026-04-22

### Added
- `/raid-auto-manage` Phase 3: 24-hour passive auto-sync scheduler with a 30-minute tick and `AUTO_MANAGE_DAILY_DISABLED` kill switch.
- Stuck private-log channel nudge with 7-day per-user dedup.
- `/raid-announce` base feature: per-guild announcement listing, enable/disable, and redirect support.

### Fixed
- Codex review rounds 21-27 closed issues around gather/apply key collisions, parallel gather backpressure, cooldown slot leaks, scheduler fairness, and operator-log accuracy.

## 2026-04-21

### Added
- `/raid-auto-manage` Phase 1 + 2: `on`, `off`, `sync`, `status`, plus `/raid-status` piggyback sync for opted-in users.
- Text-channel monitor expanded to support multi-character posts, whisper-ack cleanup flow, and per-user cooldown.
- Bible private-log detection now prompts users with actionable guidance.

### Fixed
- Codex review rounds 8-20 closed edge cases around gates, difficulties, same-name characters across rosters, autocomplete overflow, and whisper-ack race conditions.

## 2026-04-20

### Added
- Initial bot release: Discord bot scaffold, Mongoose schemas, weekly reset handling (Wed 17:00 VN), core slash commands (`/add-roster`, `/raid-status`, `/raid-set`, `/raid-check`), raid-channel text monitor, and `/raid-help`.

### Fixed
- Codex review rounds 1-7 closed early issues around command gating, error UX, and permission checks.
