const test = require("node:test");
const assert = require("node:assert/strict");

const { createSchedulingHelpers } = require("../bot/utils/raid/schedule/scheduling");
const {
  announcementTypeEntry,
  announcementTypeKeys,
  announcementSubdocKeys,
  announcementSubdocDefaultEnabled,
} = require("../bot/utils/raid/schedule/announcements");
const { buildCleanupNoticePreview } = require("../bot/utils/raid/schedule/cleanup-notices");
const { buildMaintenancePreview } = require("../bot/utils/raid/schedule/maintenance");
const { t } = require("../bot/services/i18n");
const {
  MAINTENANCE_TICK_MS,
  getMaintenanceSlotConfigSnapshot,
} = require("../bot/utils/raid/schedule/maintenance");
const {
  WORLD_EVENT_REMINDER_TICK_MS,
  nextWorldEventReminderBoundaryMs,
} = require("../bot/utils/raid/schedule/world-events");
const { createAutoCleanupSchedulerService } = require("../bot/services/raid/schedulers/auto-cleanup-scheduler");
const { createAutoManageDailySchedulerService } = require("../bot/services/raid/schedulers/auto-manage-daily-scheduler");

const { AUTO_CLEANUP_TICK_MS } = createAutoCleanupSchedulerService({});
const { AUTO_MANAGE_DAILY_TICK_MS } = createAutoManageDailySchedulerService({});

const noopNull = () => null;
const __test = createSchedulingHelpers({
  announcementSubdocKeys,
  announcementSubdocDefaultEnabled,
  resolveWeeklyResetStarted: noopNull,
  // Mirrors WEEKLY_RESET_TICK_MS (30 min) without loading the mongoose-backed scheduler module.
  resolveWeeklyResetTickMs: () => 30 * 60 * 1000,
  resolveAutoCleanupStarted: noopNull,
  resolveAutoCleanupTickMs: () => AUTO_CLEANUP_TICK_MS,
  resolveAutoManageStarted: noopNull,
  resolveAutoManageDailyTickMs: () => AUTO_MANAGE_DAILY_TICK_MS,
  resolveMaintenanceStarted: noopNull,
  resolveMaintenanceTickMs: () => MAINTENANCE_TICK_MS,
  resolveMaintenanceSlotConfig: () => getMaintenanceSlotConfigSnapshot(),
  resolveWorldEventStarted: noopNull,
  resolveWorldEventTickMs: () => WORLD_EVENT_REMINDER_TICK_MS,
  resolveNextWorldEventReminderBoundary: (now) =>
    nextWorldEventReminderBoundaryMs(now) ?? null,
});

test("raid-announce show states Artist's bedtime and wake-up hours from the sleep window", () => {
  const bedtime = announcementTypeEntry("artist-bedtime");
  const wakeup = announcementTypeEntry("artist-wakeup");
  assert.match(bedtime.trigger, /lúc 2:00 VN \(= 19:00 UTC hôm trước\)/);
  assert.match(bedtime.dedup, /\[2:00, 9:00\)/);
  assert.match(bedtime.previewContent, /tới 9h sáng/);
  assert.match(wakeup.trigger, /lúc 9:00 VN \(= 2:00 UTC\)/);
  assert.match(wakeup.messageTtl, /online 9h sáng/);
  for (const entry of [bedtime, wakeup]) {
    assert.doesNotMatch(JSON.stringify(entry), /3:00 VN|8:00 VN|8h sáng|20:00 UTC|1:00 UTC/);
  }
});

test("nextIntervalTickMs follows scheduler boot phase instead of wall-clock boundaries", () => {
  const startedAt = Date.UTC(2026, 3, 23, 12, 17, 0, 0);
  const now = new Date(Date.UTC(2026, 3, 23, 12, 18, 0, 0));
  const next = __test.nextIntervalTickMs(startedAt, 30 * 60 * 1000, now);
  assert.equal(next, Date.UTC(2026, 3, 23, 12, 47, 0, 0));
});

test("nextIntervalTickMs advances to the following tick when now lands exactly on a tick", () => {
  const startedAt = Date.UTC(2026, 3, 23, 12, 17, 0, 0);
  const now = new Date(Date.UTC(2026, 3, 23, 12, 47, 0, 0));
  const next = __test.nextIntervalTickMs(startedAt, 30 * 60 * 1000, now);
  assert.equal(next, Date.UTC(2026, 3, 23, 13, 17, 0, 0));
});

test("nextAnnouncementEligibleBoundaryMs keeps weekly reset on the next Wed 10:00 UTC boundary", () => {
  const now = new Date(Date.UTC(2026, 3, 23, 12, 30, 0, 0)); // Thu Apr 23 2026 19:30 VN
  const next = __test.nextAnnouncementEligibleBoundaryMs("weekly-reset", now);
  assert.equal(next, Date.UTC(2026, 3, 29, 10, 0, 0, 0));
});

test("daily roster announce timing follows VN midnight and aligned five-minute checks", () => {
  const beforeMidnight = new Date("2026-10-01T16:59:59Z");
  assert.equal(
    __test.nextAnnouncementEligibleBoundaryMs("daily-roster-sync", beforeMidnight),
    Date.parse("2026-10-01T17:00:00Z")
  );
  assert.equal(
    __test.nextAnnouncementSchedulerCheckMs("daily-roster-sync", beforeMidnight, {
      autoManageStartedAtMs: Date.parse("2026-10-01T16:55:00Z"),
    }),
    Date.parse("2026-10-01T17:00:00Z")
  );
  const text = __test.buildAnnouncementWhenItFiresText(
    "daily-roster-sync", {}, { enabled: true }, { raidChannelId: "channel" },
    beforeMidnight, { autoManageDisabled: true }
  );
  assert.match(text, /AUTO_MANAGE_DAILY_DISABLED=true/);
});

test("nextAnnouncementEligibleBoundaryMs advances cleanup to the next :30 slot from an exact hour", () => {
  const now = new Date(Date.UTC(2026, 3, 24, 12, 0, 0, 0));
  const next = __test.nextAnnouncementEligibleBoundaryMs("hourly-cleanup", now);
  // Cadence is 30 min (slots at :00 and :30) so next boundary from :00
  // is the same hour's :30 slot, not the next hour.
  assert.equal(next, Date.UTC(2026, 3, 24, 12, 30, 0, 0));
});

test("world-event announce preview timing uses the next T-20 boundary", () => {
  // Mon Apr 27 2026 10:00 UTC-4. Chaos Gate starts at 11:00 UTC-4,
  // so the first reminder boundary is 10:40 UTC-4 = 14:40 UTC.
  const now = new Date(Date.UTC(2026, 3, 27, 14, 0, 0, 0));
  const next = __test.nextAnnouncementEligibleBoundaryMs("world-event-reminder", now);
  assert.equal(next, Date.UTC(2026, 3, 27, 14, 40, 0, 0));
});

test("world-event announce scheduler check follows its one-minute boot phase", () => {
  const startedAt = Date.UTC(2026, 3, 27, 14, 0, 20, 0);
  const now = new Date(Date.UTC(2026, 3, 27, 14, 0, 30, 0));
  const next = __test.nextAnnouncementSchedulerCheckMs(
    "world-event-reminder",
    now,
    { worldEventStartedAtMs: startedAt }
  );
  assert.equal(next, Date.UTC(2026, 3, 27, 14, 1, 20, 0));
});

test("buildAnnouncementWhenItFiresText shows disabled cleanup when the hourly schedule is off", () => {
  const text = __test.buildAnnouncementWhenItFiresText(
    "hourly-cleanup",
    {
      trigger: "Every VN hour boundary after cleanup.",
      dedup: "1 post/hour",
      messageTtl: "5 phút",
      channelOverridable: false,
    },
    { enabled: true, channelId: null },
    { raidChannelId: "123", autoCleanupEnabled: false },
    new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0)),
    {}
  );
  assert.match(text, /Disabled until `\/raid-channel config action:schedule-on` is enabled/);
});

test("buildAnnouncementWhenItFiresText shows both boundary and scheduler phase for weekly reset", () => {
  const text = __test.buildAnnouncementWhenItFiresText(
    "weekly-reset",
    {
      trigger: "Every Wednesday 17:00 VN.",
      dedup: "Once per week",
      messageTtl: "30 phút",
      channelOverridable: true,
    },
    { enabled: true, channelId: null },
    { raidChannelId: "123" },
    new Date(Date.UTC(2026, 3, 23, 12, 30, 0, 0)),
    {
      weeklyResetStartedAtMs: Date.UTC(2026, 3, 23, 12, 17, 0, 0),
    }
  );
  assert.match(text, /\*\*Next eligible boundary:\*\*/);
  assert.match(text, /\*\*Next scheduler check:\*\*/);
});

test("announcement schedule rules keep on-demand and disabled guard copy per type", () => {
  const entry = {
    trigger: "test trigger",
    dedup: "test dedup",
    messageTtl: "test ttl",
    channelOverridable: false,
  };
  const current = { enabled: true, channelId: null };
  const now = new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0));
  const cases = [
    {
      typeKey: "set-greeting",
      guildCfg: { raidChannelId: "123" },
      schedulerState: {},
      expected: /On-demand/,
    },
    {
      typeKey: "artist-bedtime",
      guildCfg: { raidChannelId: "123", autoCleanupEnabled: false },
      schedulerState: {},
      expected: /shares the cleanup scheduler/,
    },
    {
      typeKey: "stuck-nudge",
      guildCfg: { raidChannelId: "123" },
      schedulerState: { autoManageDisabled: true },
      expected: /\*\*Next check:\*\* Retired/,
    },
  ];

  for (const testCase of cases) {
    const text = __test.buildAnnouncementWhenItFiresText(
      testCase.typeKey,
      entry,
      current,
      testCase.guildCfg,
      now,
      testCase.schedulerState
    );
    assert.match(text, testCase.expected);
  }
});

test("retired stuck-nudge shows no boundary, scheduler check or posting note", () => {
  const entry = {
    trigger: "Disabled.",
    dedup: "Not scheduled",
    messageTtl: "Not sent",
    channelOverridable: true,
  };
  const now = new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0));
  const states = [
    { current: { enabled: true, channelId: null }, guildCfg: { raidChannelId: "123" } },
    { current: { enabled: false, channelId: null }, guildCfg: { raidChannelId: "123" } },
    { current: { enabled: true, channelId: null }, guildCfg: {} },
  ];

  for (const { current, guildCfg } of states) {
    const text = __test.buildAnnouncementWhenItFiresText("stuck-nudge", entry, current, guildCfg, now, {});
    assert.match(text, /\*\*Next check:\*\* Retired/);
    assert.doesNotMatch(text, /Next eligible boundary|Next scheduler check|\*\*Note:\*\*|logs are private/);
  }
});

test("raid-announce show words each Next check state exactly, and the first state that applies wins", () => {
  const now = new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0));
  const withChannel = { enabled: true, channelId: null };
  const show = (typeKey, { overridable = false, current = withChannel, guildCfg = { raidChannelId: "123" }, schedulerState = {} } = {}) => (
    __test.buildAnnouncementWhenItFiresText(
      typeKey,
      { trigger: "T", dedup: "D", messageTtl: "M", channelOverridable: overridable },
      current,
      guildCfg,
      now,
      schedulerState
    )
  );
  const framed = (nextCheck) => ["**Trigger:** T", `**Next check:** ${nextCheck}`, "**Dedup:** D", "**Message TTL:** M"].join("\n");
  const retired = framed("Retired (no notification is sent; saved settings are kept)");
  const disabled = framed("Disabled (`/raid-announce action:on` to re-enable)");
  const waitingOverridable = framed("Waiting for a destination channel (`set-channel` here or `/raid-channel config action:set`)");
  const waitingBound = framed("Waiting for `/raid-channel config action:set` (monitor channel not configured)");
  const cleanupOff = { raidChannelId: "123", autoCleanupEnabled: false };

  assert.equal(show("stuck-nudge"), retired);
  assert.equal(show("weekly-reset", { current: { enabled: false, channelId: null } }), disabled);
  assert.equal(show("weekly-reset", { overridable: true, guildCfg: {} }), waitingOverridable);
  assert.equal(show("weekly-reset", { overridable: false, guildCfg: {} }), waitingBound);
  assert.equal(show("weekly-reset", { guildCfg: null, current: null }), waitingBound);
  assert.equal(
    show("set-greeting"),
    framed("On-demand (fires when the trigger condition happens; not on a fixed schedule)")
  );
  assert.equal(
    show("hourly-cleanup", { guildCfg: cleanupOff }),
    framed("Disabled until `/raid-channel config action:schedule-on` is enabled")
  );
  assert.equal(
    show("daily-roster-sync", { schedulerState: { autoManageDisabled: true } }),
    framed("Disabled by deploy killswitch (`AUTO_MANAGE_DAILY_DISABLED=true`)")
  );

  // Two states at once: the earlier one in this order decides.
  assert.equal(show("stuck-nudge", { current: { enabled: false, channelId: null } }), retired);
  assert.equal(show("stuck-nudge", { overridable: true, guildCfg: {} }), retired);
  assert.equal(show("weekly-reset", { overridable: true, current: { enabled: false, channelId: null }, guildCfg: {} }), disabled);
  assert.equal(show("set-greeting", { current: { enabled: false, channelId: null } }), disabled);
  assert.equal(show("set-greeting", { guildCfg: {} }), waitingBound);
  assert.equal(show("hourly-cleanup", { current: { enabled: false, channelId: null }, guildCfg: cleanupOff }), disabled);
  assert.equal(show("hourly-cleanup", { guildCfg: { autoCleanupEnabled: false } }), waitingBound);

  // A type with no schedule rule is not refused and shows its dynamic lines.
  const unknown = show("no-such-type");
  assert.match(unknown, /\*\*Next scheduler check:\*\* After bot startup/);
  assert.doesNotMatch(unknown, /\*\*Next check:\*\*/);
});

test("artist schedule rules share the cleanup scheduler phase", () => {
  const now = new Date(Date.UTC(2026, 3, 24, 12, 18, 0, 0));
  const schedulerState = {
    autoCleanupStartedAtMs: Date.UTC(2026, 3, 24, 12, 17, 0, 0),
  };
  const cleanupCheck = __test.nextAnnouncementSchedulerCheckMs(
    "hourly-cleanup",
    now,
    schedulerState
  );
  assert.equal(
    __test.nextAnnouncementSchedulerCheckMs("artist-bedtime", now, schedulerState),
    cleanupCheck
  );
  assert.equal(
    __test.nextAnnouncementSchedulerCheckMs("artist-wakeup", now, schedulerState),
    cleanupCheck
  );
});

test("raid-announce show places Artist bedtime and wake-up in the guild language's time zone", () => {
  const now = new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0));
  const cases = [
    { lang: "vi", bedtimeUtcHour: 19, wakeupUtcHour: 2 },
    { lang: "jp", bedtimeUtcHour: 17, wakeupUtcHour: 0 },
    { lang: "en", bedtimeUtcHour: 2, wakeupUtcHour: 9 },
  ];
  const boundaryAt = (utcHour) => {
    const day = utcHour > 12 ? 24 : 25;
    return Math.floor(Date.UTC(2026, 3, day, utcHour, 0, 0, 0) / 1000);
  };
  for (const { lang, bedtimeUtcHour, wakeupUtcHour } of cases) {
    const guildCfg = { raidChannelId: "123", autoCleanupEnabled: true, language: lang };
    for (const [typeKey, utcHour] of [["artist-bedtime", bedtimeUtcHour], ["artist-wakeup", wakeupUtcHour]]) {
      const text = __test.buildAnnouncementWhenItFiresText(
        typeKey,
        { trigger: "t" },
        { enabled: true, channelId: null },
        guildCfg,
        now,
        {}
      );
      assert.ok(
        text.includes(`Next eligible boundary:** <t:${boundaryAt(utcHour)}:R>`),
        `${lang} ${typeKey}: ${text}`
      );
    }
  }
});

test("raid-announce show localizes every announcement type, schedule label, and preview across en, vi, and jp within 1024 chars", () => {
  const now = new Date(Date.UTC(2026, 3, 24, 12, 10, 0, 0));
  const schedulerState = {
    weeklyResetStartedAtMs: Date.UTC(2026, 3, 24, 12, 0, 0, 0),
    autoCleanupStartedAtMs: Date.UTC(2026, 3, 24, 12, 0, 0, 0),
    autoManageStartedAtMs: Date.UTC(2026, 3, 24, 12, 0, 0, 0),
    worldEventStartedAtMs: Date.UTC(2026, 3, 24, 12, 0, 0, 0),
  };

  for (const lang of ["en", "vi", "jp"]) {
    const guildCfg = { raidChannelId: "123", autoCleanupEnabled: true, language: lang };
    const triggerLabel = t("raid-announce.schedule.labels.trigger", lang);
    const dedupLabel = t("raid-announce.schedule.labels.dedup", lang);
    const ttlLabel = t("raid-announce.schedule.labels.messageTtl", lang);

    for (const typeKey of announcementTypeKeys()) {
      const entry = announcementTypeEntry(typeKey, lang);
      for (const field of ["label", "trigger", "dedup", "messageTtl", "previewContent"]) {
        assert.equal(typeof entry[field], "string", `${lang}.${typeKey}.${field}`);
        assert.ok(entry[field].trim().length > 0, `empty ${lang}.${typeKey}.${field}`);
        assert.doesNotMatch(entry[field], /\{[a-zA-Z]+\}/, `unresolved placeholder in ${lang}.${typeKey}.${field}`);
      }
      assert.ok(entry.label.length <= 100, `choice label too long: ${lang}.${typeKey}`);

      const text = __test.buildAnnouncementWhenItFiresText(
        typeKey,
        entry,
        { enabled: true, channelId: null },
        guildCfg,
        now,
        schedulerState,
        lang
      );
      assert.ok(text.includes(`**${triggerLabel}:**`), `${lang}.${typeKey} missing trigger label`);
      assert.ok(text.includes(`**${dedupLabel}:**`), `${lang}.${typeKey} missing dedup label`);
      assert.ok(text.includes(`**${ttlLabel}:**`), `${lang}.${typeKey} missing ttl label`);
      assert.ok(text.length <= 1024, `${lang}.${typeKey} schedule text is ${text.length} chars (>1024)`);
      if (lang !== "en") {
        assert.doesNotMatch(text, /\*\*Trigger:\*\*|\*\*Dedup:\*\*|\*\*Message TTL:\*\*|\*\*Next check:\*\*/, `${lang}.${typeKey} leaked English labels`);
      }
    }

    const cleanupPreview = buildCleanupNoticePreview(lang);
    assert.ok(cleanupPreview.includes(t("raid-announce.previews.cleanupHeader", lang)));
    const earlyPreview = buildMaintenancePreview("early", lang);
    assert.ok(earlyPreview.includes(t("raid-announce.previews.maintenanceEarlyHeader", lang)));
    const countdownPreview = buildMaintenancePreview("countdown", lang);
    assert.ok(countdownPreview.includes(t("raid-announce.previews.maintenanceCountdownHeader", lang)));
    if (lang !== "vi") {
      assert.doesNotMatch(cleanupPreview, /Random pick mỗi lần|Sạch sẵn/, `${lang} cleanup preview leaked Vietnamese`);
      assert.doesNotMatch(earlyPreview, /Random pick mỗi mốc/, `${lang} early preview leaked Vietnamese`);
      assert.doesNotMatch(countdownPreview, /đếm ngược/, `${lang} countdown preview leaked Vietnamese`);
    }
  }
});
