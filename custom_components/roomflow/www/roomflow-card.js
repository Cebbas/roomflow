// RoomFlow - custom Lovelace card / sidebar panel
// Place this file at /config/www/roomflow-card.js and register it as a
// resource: Settings -> Dashboards -> Resources -> /local/roomflow-card.js
// (JavaScript module)

// Schedules are a user-editable list stored in this._config_data.schedules
// (mirrors const.py's `schedules`/infer_schedules - each {id, name,
// periods}), each an independently named, priority-ordered `periods` list.
// A room follows one schedule at a time (room.schedule_id), so e.g.
// outdoor lighting can have its own simple on/off window instead of the
// shared indoor one. A period is active if ANY of its condition groups is
// true (OR across groups); a group is true only if ALL of its conditions
// hold (AND within a group) - i.e. "OR of AND groups", built by picking a
// condition type from a flat list instead of a fixed set of always-visible
// source rows. First period (list order, top = highest) with a true group
// wins - see _get_period in __init__.py.

const CONDITION_TYPES = [
  { key: "time", labelKey: "condition_type_time" },
  { key: "sun", labelKey: "condition_type_sun" },
  { key: "numeric", labelKey: "condition_type_numeric" },
  { key: "state", labelKey: "condition_type_state" },
  { key: "day_type", labelKey: "condition_type_day_type" },
  { key: "home", labelKey: "condition_type_home" },
];

// Every condition type's own fields (besides "id"/"type") with their
// defaults - mirrors const.py's DEFAULT_CONDITION_FIELDS, used both to
// backfill an entry saved before a field existed and to seed a freshly
// added condition of that type. "value" is reused across types for
// whatever that type's single comparison value is (a time-of-day, a
// sensor value, or a fixed weekday/weekend | home/away choice).
const DEFAULT_CONDITION_FIELDS = {
  time: { operator: "after", value: "00:00:00" },
  sun: { operator: "after", event: "sunrise", offset_minutes: 0, earliest: "", latest: "" },
  numeric: { operator: "above", entity_id: null, value: "" },
  state: { operator: "is", entity_id: null, value: "on" },
  day_type: { operator: "is", value: "weekend" },
  home: { operator: "is", value: "away" },
};

function normalizeCondition(condition) {
  const ctype = DEFAULT_CONDITION_FIELDS[condition.type] ? condition.type : "time";
  const defaults = DEFAULT_CONDITION_FIELDS[ctype];
  const rest = { ...condition };
  delete rest.id;
  delete rest.type;
  return { id: condition.id || uid(), type: ctype, ...defaults, ...rest };
}

function normalizeConditionGroups(groups) {
  return (groups || [])
    .map((group) => ({ id: group.id || uid(), conditions: (group.conditions || []).map(normalizeCondition) }))
    .filter((group) => group.conditions.length > 0);
}

// ---------- legacy period migration ----------
// Entries saved before periods used condition_groups have either a
// `sources` dict (5 fixed source types, each optionally enabled) or -
// oldest of all - a single `source`/`config` pair. Both migrate into the
// current shape below, mirroring const.py's _migrate_sources_periods /
// _normalize_periods_list - see that module for the full reasoning (the
// old boundary-race algorithm resolved a period's clock sources against
// *every other period's* clock sources at once, so the migration has to
// too, batching every legacy period together rather than one at a time).
const LEGACY_SOURCE_TYPES = ["schedule", "sun", "illuminance", "boolean", "sensor"];
const LEGACY_DEFAULT_AND_CONDITION = { enabled: false, entity_id: null, operator: "above", value: "" };
const LEGACY_DEFAULT_SOURCE_FIELDS = {
  schedule: { time: "00:00:00", weekend_enabled: false, weekend_time: "00:00:00" },
  sun: {
    event: "sunrise",
    offset_minutes: 0,
    min_time: "00:00:00",
    weekend_enabled: false,
    weekend_event: "sunrise",
    weekend_offset_minutes: 0,
  },
  illuminance: { entity_id: null, threshold: 0 },
  boolean: { entity_id: null },
  sensor: { entity_id: null, value: "" },
};
LEGACY_SOURCE_TYPES.forEach((key) => {
  LEGACY_DEFAULT_SOURCE_FIELDS[key].and_condition = { ...LEGACY_DEFAULT_AND_CONDITION };
});

// A legacy source's approximate time-of-day, in minutes since midnight,
// used only to sort/chain legacy clock sources during migration - the
// *relative* order of solar events within a day is fixed everywhere, so a
// rough fixed table is enough to reproduce the old boundary-race priority
// correctly without needing hass/astral access.
const SUN_EVENT_APPROX_MINUTES = {
  midnight: 0,
  dawn: 5 * 60 + 30,
  sunrise: 6 * 60,
  noon: 12 * 60,
  sunset: 18 * 60,
  dusk: 18 * 60 + 30,
};

function hmsToMinutes(value) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function andConditionToExtra(andCfg) {
  if (!andCfg || !andCfg.enabled || !andCfg.entity_id) return null;
  const operator = andCfg.operator || "above";
  if (operator === "equals") {
    return { id: uid(), type: "state", operator: "is", entity_id: andCfg.entity_id, value: andCfg.value || "" };
  }
  return { id: uid(), type: "numeric", operator, entity_id: andCfg.entity_id, value: andCfg.value || "" };
}

function legacyClockCondition(kind, cfg, weekend) {
  if (kind === "time") {
    const value = (weekend ? cfg.weekend_time : cfg.time) || "00:00:00";
    return { id: uid(), type: "time", operator: "after", value };
  }
  const event = (weekend ? cfg.weekend_event : cfg.event) || "sunrise";
  const offset = (weekend ? cfg.weekend_offset_minutes : cfg.offset_minutes) || 0;
  let earliest = weekend ? "" : cfg.min_time || "";
  if (earliest === "00:00:00") earliest = "";
  return { id: uid(), type: "sun", operator: "after", event, offset_minutes: offset, earliest, latest: "" };
}

function legacyClockMinutes(condition) {
  if (condition.type === "time") return hmsToMinutes(condition.value);
  const minutes = (SUN_EVENT_APPROX_MINUTES[condition.event] || 0) + (condition.offset_minutes || 0);
  return ((minutes % 1440) + 1440) % 1440;
}

// Convert a batch of legacy-shape periods (id, normalized `sources` dict)
// into {periodId: condition_groups} - see the header comment above.
function migrateSourcesPeriods(entries) {
  const chain = [];
  const result = {};
  entries.forEach(([periodId]) => {
    result[periodId] = [];
  });

  entries.forEach(([periodId, sources]) => {
    [
      ["time", "schedule"],
      ["sun", "sun"],
    ].forEach(([kind, sourceKey]) => {
      const cfg = sources[sourceKey];
      if (!cfg || !cfg.enabled) return;
      const andExtra = andConditionToExtra(cfg.and_condition);
      const cond = legacyClockCondition(kind, cfg, false);
      // A weekend override makes the two variants mutually exclusive by
      // day (the old algorithm substituted one time_str for the other
      // rather than considering both at once) - tag the normal variant
      // "weekday" too in that case, not just the override "weekend".
      const dayTypeValue = cfg.weekend_enabled ? "weekday" : null;
      chain.push([legacyClockMinutes(cond), periodId, cond, dayTypeValue, andExtra]);
      if (cfg.weekend_enabled) {
        const weekendCond = legacyClockCondition(kind, cfg, true);
        chain.push([legacyClockMinutes(weekendCond), periodId, weekendCond, "weekend", andExtra]);
      }
    });
  });

  chain.sort((a, b) => a[0] - b[0]);
  const count = chain.length;

  function extraConditions(dayTypeValue, andExtra) {
    const extra = [];
    if (dayTypeValue) extra.push({ id: uid(), type: "day_type", operator: "is", value: dayTypeValue });
    if (andExtra) extra.push({ ...andExtra, id: uid() });
    return extra;
  }

  chain.forEach(([, periodId, cond, dayTypeValue, andExtra], i) => {
    const extra = extraConditions(dayTypeValue, andExtra);

    if (count === 1) {
      // The only clock condition in this whole batch - the old algorithm
      // always resolved to it regardless of time of day, so it must match
      // all 24h: "after X" OR "before X".
      const before = { ...cond, id: uid(), operator: "before" };
      result[periodId].push({ id: uid(), conditions: [{ ...cond }, ...extra] });
      result[periodId].push({ id: uid(), conditions: [before, ...extra] });
      return;
    }

    const nextCond = chain[(i + 1) % count][2];
    const before = { ...nextCond, id: uid(), operator: "before" };
    if (i === count - 1) {
      // Latest boundary of the chain - wraps past midnight into the
      // first one, so it needs two OR'd groups instead of one range.
      result[periodId].push({ id: uid(), conditions: [{ ...cond }, ...extra] });
      result[periodId].push({ id: uid(), conditions: [before, ...extra] });
    } else {
      result[periodId].push({ id: uid(), conditions: [{ ...cond }, before, ...extra] });
    }
  });

  const independentSources = [
    ["illuminance", "numeric", "above", (cfg) => String(cfg.threshold ?? 0)],
    ["boolean", "state", "is", () => "on"],
    ["sensor", "state", "is", (cfg) => cfg.value || ""],
  ];
  entries.forEach(([periodId, sources]) => {
    independentSources.forEach(([sourceKey, ctype, operator, valueFn]) => {
      const cfg = sources[sourceKey];
      if (!cfg || !cfg.enabled || !cfg.entity_id) return;
      const conditions = [{ id: uid(), type: ctype, operator, entity_id: cfg.entity_id, value: valueFn(cfg) }];
      const andExtra = andConditionToExtra(cfg.and_condition);
      if (andExtra) conditions.push(andExtra);
      result[periodId].push({ id: uid(), conditions });
    });
  });

  return result;
}

function normalizeLegacySources(existing) {
  const sources = {};
  LEGACY_SOURCE_TYPES.forEach((key) => {
    const defaults = LEGACY_DEFAULT_SOURCE_FIELDS[key];
    const saved = existing[key] || {};
    sources[key] = {
      enabled: false,
      ...defaults,
      ...saved,
      and_condition: { ...defaults.and_condition, ...(saved.and_condition || {}) },
    };
  });
  return sources;
}

function legacySourcesFromSingle(oldSource, oldConfig) {
  const sources = {};
  LEGACY_SOURCE_TYPES.forEach((key) => {
    sources[key] =
      key === oldSource
        ? { enabled: true, ...LEGACY_DEFAULT_SOURCE_FIELDS[key], ...oldConfig }
        : { enabled: false, ...LEGACY_DEFAULT_SOURCE_FIELDS[key] };
  });
  return sources;
}

// The single source of truth for turning a whole stored `periods` list
// (in whichever shape each entry was saved in) into the current {id,
// name, condition_groups} shape - mirrors const.py's
// _normalize_periods_list. Must see every legacy-shape entry at once (not
// one period at a time) since their implicit clock-boundary chain spans
// all of them together.
function normalizePeriodsList(rawPeriods) {
  const entries = rawPeriods.map((period) => {
    if (period.condition_groups) {
      return { kind: "new", id: period.id, name: period.name || "", payload: period.condition_groups };
    }
    if (period.sources) {
      return { kind: "legacy", id: period.id, name: period.name || "", payload: normalizeLegacySources(period.sources) };
    }
    const oldSource = period.source || "schedule";
    const oldConfig = period.config || {};
    return {
      kind: "legacy",
      id: period.id,
      name: period.name || "",
      payload: legacySourcesFromSingle(oldSource, oldConfig),
    };
  });

  const legacyEntries = entries.filter((e) => e.kind === "legacy").map((e) => [e.id, e.payload]);
  const migrated = legacyEntries.length ? migrateSourcesPeriods(legacyEntries) : {};

  return entries.map((e) => ({
    id: e.id,
    name: e.name,
    condition_groups: e.kind === "new" ? normalizeConditionGroups(e.payload) : migrated[e.id] || [],
  }));
}

// Schedules: a named, independent `periods` list of its own - a room picks
// which schedule governs it (room.schedule_id), so e.g. outdoor lighting can
// follow its own simple dusk-to-dawn window instead of the shared indoor
// morning/day/afternoon/evening/night one. Mirrors const.py's
// CONF_SCHEDULES/infer_schedules; every install has at least one schedule
// (DEFAULT_SCHEDULE_ID).
const DEFAULT_SCHEDULE_ID = "main";
const DEFAULT_SCHEDULE_NAME = "Main";

function normalizeSchedule(schedule) {
  return {
    id: schedule.id || uid(),
    name: schedule.name || "",
    periods: normalizePeriodsList(schedule.periods || []),
  };
}

// Keys must match actual astral.sun attribute names (what Home Assistant's
// get_astral_event_date looks up) - "noon"/"midnight", not "solar_noon"/
// "solar_midnight".
const SUN_EVENTS = [
  { key: "dawn", labelKey: "sun_event_dawn" },
  { key: "sunrise", labelKey: "sun_event_sunrise" },
  { key: "noon", labelKey: "sun_event_noon" },
  { key: "sunset", labelKey: "sun_event_sunset" },
  { key: "dusk", labelKey: "sun_event_dusk" },
  { key: "midnight", labelKey: "sun_event_midnight" },
];

const WEEKDAYS = [
  { key: "mon", labelKey: "weekday_mon" },
  { key: "tue", labelKey: "weekday_tue" },
  { key: "wed", labelKey: "weekday_wed" },
  { key: "thu", labelKey: "weekday_thu" },
  { key: "fri", labelKey: "weekday_fri" },
  { key: "sat", labelKey: "weekday_sat" },
  { key: "sun", labelKey: "weekday_sun" },
];

const DEFAULT_TRANSITIONS = { morning: 1, day: 0, afternoon: 0, evening: 2, night: 3 };
const DEFAULT_WEEKEND_DAYS = ["sat", "sun"];

// The 5 starting periods for a fresh install (or migrating from an old
// install that never had a `periods` list) - schedule-sourced, ids match
// the old fixed canonical names 1:1 so existing device behavior data
// (keyed by these same strings) needs no migration of its own.
const DEFAULT_PERIOD_IDS = ["morning", "day", "afternoon", "evening", "night"];
const DEFAULT_PERIOD_NAMES = {
  morning: "Morning",
  day: "Day",
  afternoon: "Afternoon",
  evening: "Evening",
  night: "Night",
};
const DEFAULT_SCHEDULE = { morning: "06:00:00", day: "10:00:00", afternoon: "13:00:00", evening: "18:00:00", night: "22:00:00" };

function buildDefaultPeriods() {
  return DEFAULT_PERIOD_IDS.map((id) => ({
    id,
    name: DEFAULT_PERIOD_NAMES[id],
    source: "schedule",
    config: { time: DEFAULT_SCHEDULE[id] },
  }));
}

// One-time migration for installs saved before periods were user-editable:
// they have the old global time_sources/time_mode plus parallel per-period
// dicts instead of a `periods` list. Mirrors const.py's infer_periods -
// picks, for every one of the 5 legacy periods, the single source that
// would have won under the old fixed fallback-chain precedence, since that
// one combination applied uniformly to every period before.
const TIME_SOURCE_PRECEDENCE = ["sensor", "boolean", "illuminance", "sun", "schedule"];
const DEFAULT_PERIOD_MAP = { morning: "morning", day: "day", afternoon: "afternoon", evening: "evening", night: "night" };
const DEFAULT_SUN_EVENTS = {
  morning: { event: "dawn", offset_minutes: 0 },
  day: { event: "sunrise", offset_minutes: 0 },
  afternoon: { event: "noon", offset_minutes: 0 },
  evening: { event: "sunset", offset_minutes: 0 },
  night: { event: "dusk", offset_minutes: 0 },
};
const DEFAULT_ILLUMINANCE_THRESHOLDS = { night: 0, morning: 10, evening: 50, afternoon: 300, day: 1000 };

// Mirrors custom_components/roomflow/const.py's EVENT_DEVICE_PROFILES - only
// the fields the card needs to render an input per match field; the actual
// event_type/click_type_field and matching happen backend-side.
const EVENT_DEVICE_PROFILES = {
  shelly_gen1_click: { event_type: "shelly.click", match_fields: ["device_id", "channel"] },
};

function buildPeriodsFromLegacy(cd) {
  const legacyKeys = [
    "time_mode", "time_sources", "time_sensor", "schedule", "sun_events",
    "illuminance_sensor", "illuminance_thresholds", "period_booleans",
  ];
  if (!legacyKeys.some((k) => cd[k] !== undefined)) {
    return buildDefaultPeriods();
  }

  const timeSources = cd.time_sources || (cd.time_mode ? [cd.time_mode] : cd.time_sensor ? ["sensor"] : []);
  const chosenSource = TIME_SOURCE_PRECEDENCE.find((s) => timeSources.includes(s)) || "schedule";

  const periodMap = cd.period_map || DEFAULT_PERIOD_MAP;
  const periodBooleans = cd.period_booleans || {};
  const illuminanceThresholds = cd.illuminance_thresholds || DEFAULT_ILLUMINANCE_THRESHOLDS;
  const sunEvents = cd.sun_events || DEFAULT_SUN_EVENTS;
  const schedule = cd.schedule || DEFAULT_SCHEDULE;

  return DEFAULT_PERIOD_IDS.map((id) => {
    const name = DEFAULT_PERIOD_NAMES[id];
    if (chosenSource === "sensor") {
      return { id, name, source: "sensor", config: { entity_id: cd.time_sensor, value: periodMap[id] || id } };
    }
    if (chosenSource === "boolean") {
      return { id, name, source: "boolean", config: { entity_id: periodBooleans[id] } };
    }
    if (chosenSource === "illuminance") {
      return {
        id, name, source: "illuminance",
        config: { entity_id: cd.illuminance_sensor, threshold: illuminanceThresholds[id] ?? 0 },
      };
    }
    if (chosenSource === "sun") {
      const ev = sunEvents[id] || DEFAULT_SUN_EVENTS[id];
      return { id, name, source: "sun", config: { event: ev.event, offset_minutes: ev.offset_minutes || 0 } };
    }
    return { id, name, source: "schedule", config: { time: schedule[id] || DEFAULT_SCHEDULE[id] } };
  });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const escapeAttr = escapeHtml;

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function parseDeviceKey(deviceKey) {
  const idx = deviceKey.indexOf(":");
  return { roomId: deviceKey.slice(0, idx), entityId: deviceKey.slice(idx + 1) };
}

function emptyVariant(base, withToggle) {
  const v = { ...base };
  if (withToggle) v.enabled = false;
  return v;
}

// ---------- i18n ----------
// The card has no build step, so this is a plain in-file lookup table
// (keyed by ISO language code) rather than separate translation files or
// Home Assistant's own frontend translation system. English is the
// canonical set of keys; every other language falls back to English for
// any key it doesn't have, so an incomplete/future translation never
// breaks rendering. Room/device/period/condition *names* the user typed
// in themselves are data, not UI copy, and are never looked up here.
const STRINGS = {
  en: {
    nav_rooms: "Rooms",
    nav_add_room: "Add room",
    nav_house: "House",
    nav_house_conditions: "Conditions & seasons",
    test_all_title: "Apply what every room should be doing right now",
    test_now_title: "Apply what this room should be doing right now",
    overview_sub: "What RoomFlow is doing right now, and what it has done lately.",
    settings_sub: "Periods of the day, weekend, home/away and backup.",
    room_buttons_help: "Physical buttons that act on the whole room. Buttons for a single lamp are set on that device.",
    period_picker_label: "Settings for",
    device_count_one: "1 device",
    device_count: "{n} devices",
    room_no_devices: "No devices in this room yet - add one below.",
    remove_device_title: "Remove from room",
    summary_on: "On",
    summary_off: "Off",
    summary_manual: "Manual - left alone by the schedule",
    summary_motion: "Motion",
    summary_only_season: "Only {name}",
    summary_off_season: "Off during {name}",
    control_mode_schedule_help: "Set automatically when the period starts.",
    control_mode_motion_help: "Turns on with motion, off again after a while.",
    control_mode_button_help: "The schedule leaves it alone - you switch it yourself. Exceptions below still apply.",
    normal_label: "Normally during {period}",
    normal_manual_help: "Manual this period - nothing is set automatically unless an exception below applies.",
    exceptions_label: "Exceptions",
    exceptions_help: "Used instead of the normal setting while they apply. Top wins: conditions, away, season, weekend.",
    exceptions_none: "No exceptions.",
    exceptions_unavailable: "No exceptions available - turn on weekend or home/away in Settings, or add a condition or season.",
    exception_remove_title: "Remove this exception",
    device_more: "More: transition, away, seasons, buttons",
    conditions_empty: "No conditions yet.",
    cond_active_when: "Active when",
    move_up_title: "Higher priority",
    move_down_title: "Lower priority",
    remove_condition_title: "Remove condition",
    auto_off_label: "Off at",
    auto_off_weekend_label: "weekends",
    force_period_header: "Force period",
    force_period_help: "Holds the schedule in the chosen period until its own conditions move on to another period (or the house empties). Every device is re-applied right away, manual changes included; motion-controlled devices keep following motion.",
    force_period_button: "Force",
    force_period_clear: "Release",
    force_period_active: "Forced: {period}",
    backup_header: "Backup",
    backup_help: "Download the whole RoomFlow configuration as a JSON file, or restore one. Importing replaces the current configuration completely.",
    backup_export: "Export configuration",
    backup_import: "Import configuration",
    backup_import_confirm: "Replace the entire RoomFlow configuration with \"{file}\" ({rooms} rooms)? The current configuration is overwritten - export it first if you may want it back.",
    backup_import_invalid: "That file isn't a RoomFlow configuration export.",
    backup_import_done: "Configuration imported.",
    backup_import_failed: "Import failed: {error}",
    tab_add_room: "+ Room",
    tab_buttons: "Buttons",
    tab_motion_sensors: "Motion sensors",
    tab_settings: "Settings",
    tab_overview: "Overview",
    test_all: "Test all",

    overview_status_header: "Current status",
    overview_device_log_header: "Device log",
    no_floor_label: "No floor assigned",
    overview_period_log_header: "Period log",
    overview_refresh: "Refresh",
    overview_log_empty: "No events yet",
    overview_no_rooms: "No rooms configured yet",
    log_source_schedule: "schedule",
    log_source_forced: "forced period",
    log_source_motion_on: "motion",
    log_source_motion_restored: "motion (restored)",
    log_source_motion_off: "motion timeout",
    log_source_motion_warn: "motion warning (dimmed)",
    log_source_motion_warn_expired: "motion warning (timed out)",
    log_source_button_off: "off button",
    log_source_button_toggle: "toggle button",
    log_source_button_dim: "dim button",
    button_log_header: "Button activity",
    button_log_help: "Every recognized press of a bound button entity, whether or not it was attached to anything - press your physical button and check here to confirm Home Assistant is actually seeing it.",
    log_outcome_ran: "ran",
    log_outcome_no_attachments: "not attached to anything",
    log_outcome_click_type_mismatch: "ignored (click type didn't match)",
    log_outcome_stale_reconnect: "ignored (stale reconnect echo, not a real press)",
    log_outcome_part_of_double: "held back (first tap of a double press)",

    add_room_header: "Add room",
    custom_name_option: "— Custom name —",
    room_name_placeholder: "Room name",
    add: "Add",
    add_room_help: "Picking an area adds its lights/outlets to the room automatically.",

    seconds: "seconds",
    day_type_condition_label: "Day-type condition (weekend):",
    home_away_condition_label: "Home/away condition:",
    status_enabled: "enabled",
    status_not_configured: "not configured",
    enable_more_conditions_help:
      "Set the relevant source below (Weekday/weekend and/or Home/away) to enable more conditions.",
    default_transition_header: "Default transition time",
    room_schedule_label: "Schedule",

    operator_above: "is above",
    operator_below: "is below",
    operator_equals: "equals",
    operator_after: "after",
    operator_before: "before",
    operator_between: "between",
    between_and: "and",
    operator_is: "is",
    operator_is_not: "is not",

    min_offset: "min offset",
    lx: "lx",
    value_placeholder: "value",
    earliest_label: "· earliest",
    latest_label: "· latest",

    condition_type_time: "Time",
    condition_type_sun: "Sun position",
    condition_type_numeric: "Numeric sensor",
    condition_type_state: "Sensor state",
    condition_type_day_type: "Weekday/weekend",
    condition_type_home: "Home/away",
    condition_value_weekday: "weekday",
    condition_value_weekend: "weekend",
    condition_value_home: "home",
    condition_value_away: "away",

    sun_event_dawn: "Dawn",
    sun_event_sunrise: "Sunrise",
    sun_event_noon: "Solar noon",
    sun_event_sunset: "Sunset",
    sun_event_dusk: "Dusk",
    sun_event_midnight: "Solar midnight",

    schedules_header: "Schedules",
    schedules_help:
      "Each schedule is its own independent, priority-ordered list of periods (top wins) - the first period with a true condition group is the current one for that schedule. A room follows one schedule at a time (set when adding it), so e.g. outdoor lighting can have its own simple on/off window instead of the shared indoor one. Each period is a list of OR'd groups (any group being true makes the period active); each group is a list of AND'd conditions (all of them must hold). Pick a condition type to add one.",
    and_within_group_help: "All conditions below must hold (AND)",
    or_between_groups_label: "or",
    add_condition_placeholder: "+ Add condition...",
    add_condition_group: "+ Add OR group",
    name_placeholder: "Name",
    add_period: "+ Add period",
    add_schedule: "+ Add schedule",
    schedule_name_placeholder: "Schedule name",
    schedule_fallback_name: "Schedule",
    new_schedule_name: "New schedule",

    day_type_sensor_help: 'For a plain on/off sensor (no "weekend"/"helg"-style text), pick what "on" means:',
    day_type_sensor_inverted_label:
      '"On" means weekday (e.g. a workday/jobbdag-style sensor) - unchecked means "on" = weekend',
    weekend_days_help: 'Which days count as "weekend":',
    weekday_weekend_header: "Weekday/weekend",
    option_not_used: "Not used",
    option_existing_sensor: "Existing sensor",
    option_weekday_selection: "Weekday selection",

    weekday_mon: "Monday",
    weekday_tue: "Tuesday",
    weekday_wed: "Wednesday",
    weekday_thu: "Thursday",
    weekday_fri: "Friday",
    weekday_sat: "Saturday",
    weekday_sun: "Sunday",

    home_away_header: "Home/away",
    option_person_entities: "Person entities",
    add_person: "+ Add",

    device_header: "Device",
    device_help: "Groups RoomFlow's own sensors (current period, day type, home state, per-period booleans).",
    no_area_option: "— No area —",

    buttons_header: "Physical buttons",
    buttons_help:
      'Define reusable button triggers here (e.g. a Zigbee button that shows up as an "event" or "sensor" entity in Home Assistant) - then pick which one controls what from each room or device.',
    add_button_trigger_header: "Add button trigger",
    new_button_entity_placeholder: "entity_id (e.g. event.kitchen_button)",
    button_trigger_name_placeholder: "Name (e.g. Kitchen button 1)",
    click_type_any: "Any press",
    click_type_single: "Single press",
    click_type_double: "Double press",
    click_type_long: "Long press",
    click_type_press: "Press (raw event.* entities, e.g. Plejd)",
    click_type_release: "Release (raw event.* entities, e.g. Plejd)",
    click_type_short_press_timed: "Short press (timed)",
    click_type_long_press_timed: "Long press (timed)",
    click_type_double_press_timed: "Double press (timed)",
    click_type_hold: "Hold",
    custom_long_press_threshold_label: "Custom long-press threshold",
    trigger_source_entity: "Entity",
    trigger_source_event: "Device event",
    event_profile_shelly_gen1_click: "Shelly (gen1) button",
    event_match_device_id_label: "Device ID",
    event_match_channel_label: "Channel",
    event_match_help:
      "Don't know these? Go to Developer Tools → Events, listen for `{event_type}`, press the button once, and copy the values shown.",
    copy_trigger_button: "Copy",
    import_trigger_button: "Paste trigger",
    room_buttons_header: "Buttons for the whole room",
    device_buttons_header: "Buttons",
    no_button_triggers_hint: "No button triggers yet - add one in the Buttons tab first.",
    choose_button_trigger_option: "Choose button trigger…",
    button_trigger_missing: "(trigger missing)",
    device_action_toggle: "Toggle",
    device_action_off: "Turn off",
    device_action_dim_up: "Dim up",
    device_action_dim_down: "Dim down",
    device_action_hold_dim: "Hold to dim",
    action_toggle: "Toggle on/off",
    action_off: "Turn off room",
    action_apply_now: "Run scheduled behavior now",
    action_force_period: "Force a specific period",
    action_toggle_condition: "Toggle a condition (e.g. a scene helper)",
    choose_condition_option: "Choose condition…",
    no_conditions_for_toggle_hint: "No conditions yet - add one below first.",

    motion_sensors_help:
      "Build named, reusable motion-sensor definitions here once, then pick which one each device subscribes to (per period) from its own control-mode setting - not a room-wide switch, so two devices in the same room can react to two different sensors, and two rooms can share one.",
    add_motion_sensor_header: "Add motion sensor",
    motion_sensor_name_placeholder: "Name (e.g. Bathroom mirror)",

    tab_house_conditions: "House & floors",
    house_conditions_help: "Conditions that apply to every room, or every room on one floor - plus seasons. A room's own conditions win over its floor's, which win over the house's.",
    house_conditions_header: "Whole house",
    house_conditions_box_help: "Applies to every room in the house when active.",
    seasons_header: "Seasons",
    seasons_help: "E.g. Winter or Christmas. Switch on by hand, or by date or calendar. Per device: only during the season, off during it, or its own setting.",
    season_name_placeholder: "e.g. Christmas",
    new_season_name: "New season",
    season_toggle_title: "Turn this season on/off",
    season_variant_toggle: "Own setting during {name}",
    season_auto_label: "Automatically",
    season_auto_from: "from",
    season_auto_to: "to",
    season_auto_title: "The season switches itself on on the first day and off after the last day (every year; may wrap the new year, e.g. 1 Dec - 6 Jan). You can still switch it by hand in between.",
    season_calendar_placeholder: "or calendar.…",
    season_calendar_title: "The season is on while this calendar has an event going on (e.g. a holiday calendar)",
    season_calendar_match_placeholder: "event contains…",
    season_calendar_match_title: "Only events whose title contains this text (empty = any event)",
    device_seasons_header: "Seasons",
    device_seasons_help: "Outside its season (or while hidden) the device is kept off.",
    season_mode_none: "Not affected",
    season_mode_only: "Only during this season",
    season_mode_hide: "Off during this season",
    season_mode_auto_label: "Automatic (label): only during this season",
    season_label_title: "HA label - lamps with this label are only used during this season",
    season_label_none: "No label",
    season_label_count: "{n} found, {r} in a room",
    season_label_not_in_room: "not added to any room",
    season_label_empty: "No lamps have this label.",
    season_mode_auto_hide_label: "Automatic (label): off during this season",
    season_hide_label_title: "HA label - lamps with this label are kept off during this season",
    season_hide_label_prefix: "Not",
    floor_conditions_box_help: "Applies to every room on this floor when active.",
    no_motion_sensors_hint: "No motion sensors yet - add one in the Motion sensors tab first.",
    motion_sensor_which_label: "Which motion sensor:",
    choose_motion_sensor_option: "Choose motion sensor…",
    motion_sensor_value_above: "Sensor value above",
    motion_label: "Motion",
    motion_sensor_hold_label: "This sensor's own hold time (stays \"on\" this long after real motion stops)",
    motion_sensor_hold_suffix: "seconds - subtracted from every timeout below",
    motion_or_logic_help: 'This counts as "active" if ANY condition below is currently true (OR logic).',
    add_motion_sensor: "+ Motion sensor",
    add_threshold: "+ Threshold (e.g. humidity)",
    add_threshold_rise: "Rises over its average (e.g. humidity)",
    motion_rise_label: "Value rises",
    turn_off_after: "Turn off after",
    turn_off_after_suffix: "minutes with no condition true (default for devices below with no override of their own)",
    dim_warning_label: "Dim as a warning before turning off",
    dim_to: "Dim to",
    brightness_for: "brightness for",
    minutes_before_off: "minutes before turning off - motion during this window restores full brightness instead.",

    condition_is: "is",
    custom_conditions_header: "Conditions in this room",
    custom_conditions_help: "When one of these is active, devices in the room use their exception for it instead of the normal setting. Top of the list wins.",
    add_condition: "+ Add condition",

    test_now: "Test now",
    remove_room: "Remove room",
    duplicate_room: "Duplicate",
    duplicate_room_prompt: "Name for the new room",
    assign_entity_hint: "This device was copied from another room - pick which real entity it should control:",
    assign_entity_placeholder: "Choose an entity...",
    assign_entity_button: "Assign",
    assign_entity_unassigned_label: "(not assigned yet)",
    add_device_option: "+ Add device…",

    control_mode_label: "Controlled by",
    control_mode_schedule: "Schedule",
    control_mode_motion: "Motion",
    control_mode_button: "Manual",
    motion_turns_on: "Turns on with motion",
    motion_turns_off: "Turns off with motion",
    away_default_label: "Default away behavior",
    away_default_help:
      "Applies to every period while away, unless a period above has its own away setting enabled",
    custom_setting_for: "Custom setting for {label}",
    on_label: "On",
    brightness_label: "Brightness:",
    color_temp_label: "Color temp (K):",

    variant_default: "Default",
    variant_weekend: "Weekend",
    variant_away: "Away",
    condition_fallback_name: "Condition",

    transition_time_label: "Transition time (sec) — default is {s}s:",
    device_off_after: "Off after",
    device_off_after_suffix: "minutes (blank = room default)",

    status_unavailable: "· unavailable",
    status_on: "· now: on",
    status_on_pct: "· now: on ({pct}%)",
    status_off: "· now: off",
    motion_timer_dim: "Dims in {time}",
    motion_timer_off: "Turns off in {time}",
    status_active: "Active",
    status_away: "Away",
    status_weekend: "Weekend",
    create_helper_title: "Create a new helper for this",
    auto_off_time_title: "Turn itself off automatically at this time every day (blank = never)",
    auto_off_time_weekend_title: "A different auto-off time for weekends (blank = same as weekdays, every day)",
    off_when_away_label: "Off when away",
    restore_buttons_label: "Restore after",
    cond_op_equals: "is",
    cond_op_above: "above",
    cond_op_below: "below",
    cond_op_rise: "rises by",
    cond_op_title: "\"is\" matches a state exactly (e.g. on). \"above\"/\"below\" compare a sensor's number with a fixed level. \"rises by\" compares it with its own recent average - better for e.g. bathroom humidity, whose normal level drifts between summer and winter.",
    cond_value_placeholder: "level",
    cond_rise_placeholder: "+ points",
    cond_baseline_label: "over the average of",
    cond_baseline_minutes_title: "Minutes the average is taken over",
    cond_minutes: "min",
    cond_hysteresis_label: "hysteresis",
    cond_hysteresis_auto: "auto",
    cond_max_label: "max",
    cond_hysteresis_title: "Hysteresis: how far back it must go before the condition ends, so it doesn't flicker on and off at the limit. Empty = 0 for above/below, half the rise for \"rises by\".",
    cond_hysteresis_placeholder: "hyst.",
    cond_max_minutes_title: "A rise that lasts longer than this is released and the average restarted (default 120 min)",
    cond_live_now: "now {value}",
    cond_live_avg: "avg {value}",
    cond_live_on_at: "on at {value}",
    cond_live_off_below: "off below {value}",
    cond_live_off_above: "off above {value}",
    restore_buttons_title: "When this condition ends, put button-controlled devices it turned on or changed back the way they were before it started",
    off_when_away_title: "Turn this condition off automatically when the house becomes empty (home -> away)",

    applying: "Applying…",
    done: "Done!",

    new_condition_name: "New condition",
    new_period_name: "New period",
    period_fallback_name: "Period",

    loading: "Loading…",
  },

  sv: {
    nav_rooms: "Rum",
    nav_add_room: "Lägg till rum",
    nav_house: "Huset",
    nav_house_conditions: "Villkor & säsonger",
    test_all_title: "Ställ in alla rum som de ska vara just nu",
    test_now_title: "Ställ in rummet som det ska vara just nu",
    overview_sub: "Vad RoomFlow gör just nu och vad som har hänt nyligen.",
    settings_sub: "Dygnets perioder, helg, hemma/borta och säkerhetskopia.",
    room_buttons_help: "Fysiska knappar som styr hela rummet. Knappar för en enskild lampa ställs in på enheten.",
    period_picker_label: "Inställningar för",
    device_count_one: "1 enhet",
    device_count: "{n} enheter",
    room_no_devices: "Inga enheter i rummet än – lägg till en nedan.",
    remove_device_title: "Ta bort från rummet",
    summary_on: "På",
    summary_off: "Av",
    summary_manual: "Manuell – schemat rör den inte",
    summary_motion: "Rörelse",
    summary_only_season: "Bara {name}",
    summary_off_season: "Av under {name}",
    control_mode_schedule_help: "Ställs in automatiskt när perioden börjar.",
    control_mode_motion_help: "Tänds vid rörelse och släcks igen efter en stund.",
    control_mode_button_help: "Schemat låter den vara – du styr den själv. Undantagen nedan gäller ändå.",
    normal_label: "Normalt under {period}",
    normal_manual_help: "Manuell den här perioden – inget ställs in automatiskt om inte ett undantag nedan gäller.",
    exceptions_label: "Undantag",
    exceptions_help: "Används i stället för det normala medan de gäller. Överst vinner: villkor, borta, säsong, helg.",
    exceptions_none: "Inga undantag.",
    exceptions_unavailable: "Inga undantag tillgängliga – slå på helg eller hemma/borta under Inställningar, eller lägg till ett villkor eller en säsong.",
    exception_remove_title: "Ta bort undantaget",
    device_more: "Mer: övergång, borta, säsonger, knappar",
    conditions_empty: "Inga villkor än.",
    cond_active_when: "Aktivt när",
    move_up_title: "Högre prioritet",
    move_down_title: "Lägre prioritet",
    remove_condition_title: "Ta bort villkoret",
    auto_off_label: "Av kl.",
    auto_off_weekend_label: "helger",
    force_period_header: "Tvinga period",
    force_period_help: "Håller schemat i vald period tills dess egna villkor går över till en annan period (eller huset blir tomt). Alla enheter tillämpas direkt, även manuellt ändrade; rörelsestyrda enheter fortsätter följa rörelse.",
    force_period_button: "Tvinga",
    force_period_clear: "Släpp",
    force_period_active: "Tvingad: {period}",
    backup_header: "Backup",
    backup_help: "Ladda ner hela RoomFlow-konfigurationen som en JSON-fil, eller återställ en. Import ersätter den nuvarande konfigurationen helt.",
    backup_export: "Exportera konfiguration",
    backup_import: "Importera konfiguration",
    backup_import_confirm: "Ersätta hela RoomFlow-konfigurationen med \"{file}\" ({rooms} rum)? Den nuvarande skrivs över - exportera den först om du kan vilja ha tillbaka den.",
    backup_import_invalid: "Filen är inte en exporterad RoomFlow-konfiguration.",
    backup_import_done: "Konfigurationen är importerad.",
    backup_import_failed: "Importen misslyckades: {error}",
    tab_add_room: "+ Rum",
    tab_buttons: "Knappar",
    tab_motion_sensors: "Rörelsesensorer",
    tab_settings: "Inställningar",
    tab_overview: "Översikt",
    test_all: "Testa alla",

    overview_status_header: "Aktuell status",
    overview_device_log_header: "Enhetslogg",
    no_floor_label: "Ingen våning tilldelad",
    overview_period_log_header: "Periodlogg",
    overview_refresh: "Uppdatera",
    overview_log_empty: "Inga händelser än",
    overview_no_rooms: "Inga rum tillagda än",
    log_source_schedule: "schema",
    log_source_forced: "tvingad period",
    log_source_motion_on: "rörelse",
    log_source_motion_restored: "rörelse (återställd)",
    log_source_motion_off: "rörelse (timeout)",
    log_source_motion_warn: "rörelsevarning (dimmad)",
    log_source_motion_warn_expired: "rörelsevarning (av)",
    log_source_button_off: "av-knapp",
    log_source_button_toggle: "toggle-knapp",
    log_source_button_dim: "dimmerknapp",
    button_log_header: "Knappaktivitet",
    button_log_help: "Varje registrerat tryck på en bunden knappentitet, oavsett om det var kopplat till något eller inte - tryck på din fysiska knapp och kolla här för att bekräfta att Home Assistant faktiskt ser den.",
    log_outcome_ran: "kördes",
    log_outcome_no_attachments: "inte kopplad till något",
    log_outcome_click_type_mismatch: "ignorerad (klicktyp matchade inte)",
    log_outcome_stale_reconnect: "ignorerad (gammal återanslutnings-signal, inte ett riktigt tryck)",
    log_outcome_part_of_double: "väntade (första trycket i ett dubbeltryck)",

    add_room_header: "Lägg till rum",
    custom_name_option: "— Eget namn —",
    room_name_placeholder: "Rumsnamn",
    add: "Lägg till",
    add_room_help: "Att välja en area lägger automatiskt till dess lampor/uttag i rummet.",

    seconds: "sekunder",
    day_type_condition_label: "Dagstyp-villkor (helg):",
    home_away_condition_label: "Hemma/borta-villkor:",
    status_enabled: "aktiverat",
    status_not_configured: "inte konfigurerat",
    enable_more_conditions_help:
      "Ställ in relevant källa nedan (Vardag/helg och/eller Hemma/borta) för att aktivera fler villkor.",
    default_transition_header: "Standard transitionstid",
    room_schedule_label: "Schema",

    operator_above: "är över",
    operator_below: "är under",
    operator_equals: "är lika med",
    operator_after: "efter",
    operator_before: "före",
    operator_between: "mellan",
    between_and: "och",
    operator_is: "är",
    operator_is_not: "är inte",

    min_offset: "min offset",
    lx: "lx",
    value_placeholder: "värde",
    earliest_label: "· tidigast",
    latest_label: "· senast",

    condition_type_time: "Klockslag",
    condition_type_sun: "Solens position",
    condition_type_numeric: "Numerisk sensor",
    condition_type_state: "Sensortillstånd",
    condition_type_day_type: "Vardag/helg",
    condition_type_home: "Hemma/borta",
    condition_value_weekday: "vardag",
    condition_value_weekend: "helg",
    condition_value_home: "hemma",
    condition_value_away: "borta",

    sun_event_dawn: "Gryning",
    sun_event_sunrise: "Soluppgång",
    sun_event_noon: "Solmiddag",
    sun_event_sunset: "Solnedgång",
    sun_event_dusk: "Skymning",
    sun_event_midnight: "Solmidnatt",

    schedules_header: "Scheman",
    schedules_help:
      "Varje schema är sin egen oberoende, prioritetsordnade lista av perioder (överst vinner) - den första perioden med en sann villkorsgrupp är den aktuella för det schemat. Ett rum följer ett schema åt gången (valt när det läggs till), så t.ex. ytterbelysning kan ha sitt eget enkla på/av-fönster istället för det delade inomhusschemat. Varje period är en lista av ELLER-ihopkopplade grupper (perioden är aktiv om NÅGON grupp är sann); varje grupp är en lista av OCH-ihopkopplade villkor (alla måste stämma). Välj en villkorstyp för att lägga till ett.",
    and_within_group_help: "Alla villkor nedan måste stämma (OCH)",
    or_between_groups_label: "eller",
    add_condition_placeholder: "+ Lägg till villkor...",
    add_condition_group: "+ Lägg till ELLER-grupp",
    name_placeholder: "Namn",
    add_period: "+ Lägg till period",
    add_schedule: "+ Lägg till schema",
    schedule_name_placeholder: "Schemanamn",
    schedule_fallback_name: "Schema",
    new_schedule_name: "Nytt schema",

    day_type_sensor_help: 'För en vanlig på/av-sensor (ingen "weekend"/"helg"-liknande text), välj vad "på" betyder:',
    day_type_sensor_inverted_label:
      '"På" betyder vardag (t.ex. en jobbdag-liknande sensor) - avkryssad betyder "på" = helg',
    weekend_days_help: 'Vilka dagar räknas som "helg":',
    weekday_weekend_header: "Vardag/helg",
    option_not_used: "Används inte",
    option_existing_sensor: "Befintlig sensor",
    option_weekday_selection: "Veckodagsval",

    weekday_mon: "Måndag",
    weekday_tue: "Tisdag",
    weekday_wed: "Onsdag",
    weekday_thu: "Torsdag",
    weekday_fri: "Fredag",
    weekday_sat: "Lördag",
    weekday_sun: "Söndag",

    home_away_header: "Hemma/borta",
    option_person_entities: "Personentiteter",
    add_person: "+ Lägg till",

    device_header: "Enhet",
    device_help: "Grupperar RoomFlows egna sensorer (aktuell period, dagstyp, hemma-status, per-period-booleaner).",
    no_area_option: "— Ingen area —",

    buttons_header: "Fysiska knappar",
    buttons_help:
      'Definiera återanvändbara knapptriggers här (t.ex. en Zigbee-knapp som visas som en "event"- eller "sensor"-entitet i Home Assistant) - välj sedan vilken som styr vad från varje rum eller enhet.',
    add_button_trigger_header: "Lägg till knapptrigger",
    new_button_entity_placeholder: "entity_id (t.ex. event.kitchen_button)",
    button_trigger_name_placeholder: "Namn (t.ex. Köksknapp 1)",
    click_type_any: "Vilket tryck som helst",
    click_type_single: "Enkeltryck",
    click_type_double: "Dubbeltryck",
    click_type_long: "Långtryck",
    click_type_press: "Nedtryck (rå event.*-entitet, t.ex. Plejd)",
    click_type_release: "Släpp (rå event.*-entitet, t.ex. Plejd)",
    click_type_short_press_timed: "Kort tryck (tidsbaserat)",
    click_type_long_press_timed: "Långt tryck (tidsbaserat)",
    click_type_double_press_timed: "Dubbeltryck (tidsbaserat)",
    click_type_hold: "Håll in",
    custom_long_press_threshold_label: "Egen tröskel för långtryck",
    trigger_source_entity: "Entitet",
    trigger_source_event: "Enhetsevent",
    event_profile_shelly_gen1_click: "Shelly (gen1) knapp",
    event_match_device_id_label: "Enhets-ID",
    event_match_channel_label: "Kanal",
    event_match_help:
      "Vet du inte dessa? Gå till Utvecklarverktyg → Events, lyssna på `{event_type}`, tryck på knappen en gång och kopiera värdena som visas.",
    copy_trigger_button: "Kopiera",
    import_trigger_button: "Klistra in trigger",
    room_buttons_header: "Knappar för hela rummet",
    device_buttons_header: "Knappar",
    no_button_triggers_hint: "Inga knapptriggers än - lägg till en i fliken Knappar först.",
    choose_button_trigger_option: "Välj knapptrigger…",
    button_trigger_missing: "(trigger saknas)",
    device_action_toggle: "Växla",
    device_action_off: "Stäng av",
    device_action_dim_up: "Dimma upp",
    device_action_dim_down: "Dimma ner",
    device_action_hold_dim: "Håll in för att dimma",
    action_toggle: "Växla på/av",
    action_off: "Stäng av rum",
    action_apply_now: "Kör schemalagt beteende nu",
    action_force_period: "Tvinga en specifik period",
    action_toggle_condition: "Toggla ett villkor (t.ex. en scen-hjälpare)",
    choose_condition_option: "Välj villkor…",
    no_conditions_for_toggle_hint: "Inga villkor än - lägg till ett nedan först.",

    motion_sensors_help:
      "Bygg namngivna, återanvändbara rörelsesensorer här en gång, välj sedan vilken varje enhet prenumererar på (per period) från dess egen styrningsinställning - inte en rumsomfattande brytare, så två enheter i samma rum kan reagera på olika sensorer, och två rum kan dela en.",
    add_motion_sensor_header: "Lägg till rörelsesensor",
    motion_sensor_name_placeholder: "Namn (t.ex. Badrumsspegel)",

    tab_house_conditions: "Hus & våningar",
    house_conditions_help: "Villkor som gäller alla rum, eller alla rum på en våning – plus säsonger. Rummets egna villkor vinner över våningens, som vinner över husets.",
    house_conditions_header: "Hela huset",
    house_conditions_box_help: "Gäller alla rum i huset när det är aktivt.",
    seasons_header: "Säsonger",
    seasons_help: "T.ex. Vinter eller Jul. Slå på för hand, eller efter datum eller kalender. Per enhet: bara under säsongen, av under den, eller en egen inställning.",
    season_name_placeholder: "t.ex. Jul",
    new_season_name: "Ny säsong",
    season_toggle_title: "Slå på/av säsongen",
    season_variant_toggle: "Egen inställning under {name}",
    season_auto_label: "Automatiskt",
    season_auto_from: "från",
    season_auto_to: "till",
    season_auto_title: "Säsongen slår på sig själv första dagen och av efter sista dagen (varje år; får gå över nyår, t.ex. 1 dec - 6 jan). Du kan fortfarande slå av och på den för hand däremellan.",
    season_calendar_placeholder: "eller calendar.…",
    season_calendar_title: "Säsongen är på medan den här kalendern har en pågående händelse (t.ex. en helgdagskalender)",
    season_calendar_match_placeholder: "händelsen innehåller…",
    season_calendar_match_title: "Bara händelser vars titel innehåller den här texten (tomt = alla händelser)",
    device_seasons_header: "Säsonger",
    device_seasons_help: "Utanför sin säsong (eller när den är bortplockad) hålls enheten avstängd.",
    season_mode_none: "Påverkas inte",
    season_mode_only: "Endast under säsongen",
    season_mode_hide: "Avstängd under säsongen",
    season_mode_auto_label: "Automatiskt (etikett): endast under säsongen",
    season_label_title: "HA-etikett – lampor med etiketten används bara under säsongen",
    season_label_none: "Ingen etikett",
    season_label_count: "{n} hittade, {r} i ett rum",
    season_label_not_in_room: "inte tillagd i något rum",
    season_label_empty: "Inga lampor har den här etiketten.",
    season_mode_auto_hide_label: "Automatiskt (etikett): avstängd under säsongen",
    season_hide_label_title: "HA-etikett – lampor med etiketten hålls avstängda under säsongen",
    season_hide_label_prefix: "Ej",
    floor_conditions_box_help: "Gäller alla rum på den här våningen när det är aktivt.",
    no_motion_sensors_hint: "Vill du styra med rörelse? Lägg först till en sensor under Huset → Rörelsesensorer.",
    motion_sensor_which_label: "Vilken rörelsesensor:",
    choose_motion_sensor_option: "Välj rörelsesensor…",
    motion_sensor_value_above: "Sensorvärde över",
    motion_label: "Rörelse",
    motion_sensor_hold_label: "Sensorns egen hålltid (visar \"på\" så här länge efter att rörelsen faktiskt upphört)",
    motion_sensor_hold_suffix: "sekunder - dras av från alla tidsgränser nedan",
    motion_or_logic_help: 'Detta räknas som "aktivt" om NÅGOT villkor nedan just nu är sant (ELLER-logik).',
    add_motion_sensor: "+ Rörelsesensor",
    add_threshold: "+ Tröskelvärde (t.ex. luftfuktighet)",
    add_threshold_rise: "Stiger över snittet (t.ex. luftfuktighet)",
    motion_rise_label: "Värdet stiger",
    turn_off_after: "Stäng av efter",
    turn_off_after_suffix: "minuter utan att något villkor är sant (standard för enheter nedan utan egen inställning)",
    dim_warning_label: "Dimra som en varning innan avstängning",
    dim_to: "Dimra till",
    brightness_for: "ljusstyrka i",
    minutes_before_off: "minuter innan avstängning - rörelse under det fönstret återställer full ljusstyrka istället.",

    condition_is: "är",
    custom_conditions_header: "Villkor i rummet",
    custom_conditions_help: "När ett av dessa är aktivt använder rummets enheter sitt undantag för det i stället för det normala. Överst i listan vinner.",
    add_condition: "+ Lägg till villkor",

    test_now: "Testa nu",
    remove_room: "Ta bort rum",
    duplicate_room: "Duplicera",
    duplicate_room_prompt: "Namn på det nya rummet",
    assign_entity_hint: "Den här enheten kopierades från ett annat rum - välj vilken riktig entitet den ska styra:",
    assign_entity_placeholder: "Välj en entitet...",
    assign_entity_button: "Tilldela",
    assign_entity_unassigned_label: "(inte tilldelad än)",
    add_device_option: "+ Lägg till enhet…",

    control_mode_label: "Styrs av",
    control_mode_schedule: "Schema",
    control_mode_motion: "Rörelse",
    control_mode_button: "Manuell",
    motion_turns_on: "Tänds av rörelse",
    motion_turns_off: "Släcks av rörelse",
    away_default_label: "När ingen är hemma (alla perioder)",
    away_default_help:
      "Gäller alla perioder när du är borta, om inte en period ovan har egen inställning för borta aktiverad",
    custom_setting_for: "Egen inställning för {label}",
    on_label: "På",
    brightness_label: "Ljusstyrka:",
    color_temp_label: "Färgtemp (K):",

    variant_default: "Standard",
    variant_weekend: "Helg",
    variant_away: "Borta",
    condition_fallback_name: "Villkor",

    transition_time_label: "Transitionstid (sek) — standard är {s}s:",
    device_off_after: "Av efter",
    device_off_after_suffix: "minuter (tomt = rummets standard)",

    status_unavailable: "· otillgänglig",
    status_on: "· nu: på",
    status_on_pct: "· nu: på ({pct}%)",
    status_off: "· nu: av",
    motion_timer_dim: "Dimmas om {time}",
    motion_timer_off: "Släcks om {time}",
    status_active: "Aktiv",
    status_away: "Borta",
    status_weekend: "Helg",
    create_helper_title: "Skapa en ny hjälpare för det här",
    auto_off_time_title: "Stäng av sig själv automatiskt vid den här tiden varje dag (tomt = aldrig)",
    auto_off_time_weekend_title: "Egen avstängningstid för helger (tomt = samma som vardagar, varje dag)",
    off_when_away_label: "Av vid borta",
    restore_buttons_label: "Återställ efteråt",
    cond_op_equals: "är",
    cond_op_above: "över",
    cond_op_below: "under",
    cond_op_rise: "stiger med",
    cond_op_title: "\"är\" matchar ett tillstånd exakt (t.ex. on). \"över\"/\"under\" jämför en sensors värde med en fast nivå. \"stiger med\" jämför med sensorns eget snitt den senaste tiden - bättre för t.ex. luftfuktighet i badrummet, där normalnivån skiljer sig mellan sommar och vinter.",
    cond_value_placeholder: "nivå",
    cond_rise_placeholder: "+ enheter",
    cond_baseline_label: "över snittet för",
    cond_baseline_minutes_title: "Antal minuter snittet räknas över",
    cond_minutes: "min",
    cond_hysteresis_label: "hysteres",
    cond_hysteresis_auto: "auto",
    cond_max_label: "max",
    cond_hysteresis_title: "Hysteres: hur långt tillbaka värdet måste gå innan villkoret slutar, så att det inte slår av och på vid gränsen. Tomt = 0 för över/under, halva ökningen för \"stiger med\".",
    cond_hysteresis_placeholder: "hyst.",
    cond_max_minutes_title: "En ökning som varar längre än så här släpps och snittet börjar om (standard 120 min)",
    cond_live_now: "nu {value}",
    cond_live_avg: "snitt {value}",
    cond_live_on_at: "på vid {value}",
    cond_live_off_below: "av under {value}",
    cond_live_off_above: "av över {value}",
    restore_buttons_title: "När villkoret slutar ställs knappstyrda enheter som det tände eller ändrade tillbaka som de var innan det började",
    off_when_away_title: "Stäng av det här villkoret automatiskt när huset blir tomt (hemma -> borta)",

    applying: "Tillämpar…",
    done: "Klart!",

    new_condition_name: "Nytt villkor",
    new_period_name: "Ny period",
    period_fallback_name: "Period",

    loading: "Laddar…",
  },

  no: {
    force_period_header: "Tving periode",
    force_period_help: "Holder planen i valgt periode til dens egne betingelser går over til en annen periode (eller huset blir tomt). Alle enheter brukes med en gang, også manuelt endrede; bevegelsesstyrte enheter fortsetter å følge bevegelse.",
    force_period_button: "Tving",
    force_period_clear: "Slipp",
    force_period_active: "Tvunget: {period}",
    backup_header: "Sikkerhetskopi",
    backup_help: "Last ned hele RoomFlow-konfigurasjonen som en JSON-fil, eller gjenopprett en. Import erstatter den nåværende konfigurasjonen helt.",
    backup_export: "Eksporter konfigurasjon",
    backup_import: "Importer konfigurasjon",
    backup_import_confirm: "Erstatte hele RoomFlow-konfigurasjonen med \"{file}\" ({rooms} rom)? Den nåværende overskrives - eksporter den først hvis du kan ville ha den tilbake.",
    backup_import_invalid: "Filen er ikke en eksportert RoomFlow-konfigurasjon.",
    backup_import_done: "Konfigurasjonen er importert.",
    backup_import_failed: "Importen mislyktes: {error}",
    tab_add_room: "+ Rom",
    tab_buttons: "Knapper",
    tab_motion_sensors: "Bevegelsessensorer",
    tab_settings: "Innstillinger",
    test_all: "Test alle",

    add_room_header: "Legg til rom",
    custom_name_option: "— Eget navn —",
    room_name_placeholder: "Romnavn",
    add: "Legg til",
    add_room_help: "Å velge et område legger automatisk til dets lys/stikkontakter i rommet.",

    seconds: "sekunder",
    day_type_condition_label: "Dagstype-betingelse (helg):",
    home_away_condition_label: "Hjemme/borte-betingelse:",
    status_enabled: "aktivert",
    status_not_configured: "ikke konfigurert",
    enable_more_conditions_help:
      "Sett relevant kilde nedenfor (Hverdag/helg og/eller Hjemme/borte) for å aktivere flere betingelser.",
    default_transition_header: "Standard overgangstid per periode",
    default_transition_help:
      "Gjelder alle lys, med mindre en enkelt enhet har sin egen overgangstid satt.",

    weekend_override_time: "Annet tidspunkt i helgen",
    weekend_override_sun: "Annen solhendelse i helgen",

    operator_above: "er over",
    operator_below: "er under",
    operator_equals: "er lik",
    and_condition_label: "Krev også en sensorbetingelse",

    never_before: "· aldri før",
    min_time_title:
      "Gulv - det beregnede starttidspunktet er aldri tidligere enn dette, selv om solhendelsen er det. 00:00 = ingen begrensning.",
    min_offset: "min offset",
    lx: "lx",
    value_placeholder: "verdi",

    source_schedule: "Tidsplan",
    source_sun: "Solens posisjon",
    source_illuminance: "Lyssensor",
    source_boolean: "Eksisterende boolsk",
    source_sensor: "Eksisterende sensor",

    sun_event_dawn: "Demring",
    sun_event_sunrise: "Soloppgang",
    sun_event_noon: "Middag",
    sun_event_sunset: "Solnedgang",
    sun_event_dusk: "Skumring",
    sun_event_midnight: "Solmidnatt",

    periods_header: "Tid-på-døgnet-perioder",
    periods_help:
      'Prioritetsrekkefølge (øverst vinner) - den første perioden med en aktivert kilde som for øyeblikket er "aktiv" er den gjeldende perioden. Legg til, fjern, gi nytt navn eller endre rekkefølge fritt; kryss av for hvilke kilder du vil at hver periode skal bruke - hvis mer enn én er krysset av, er perioden aktiv når NOEN av dem sier det.',
    periods_help_weekend_yes: "Tidsplan-/sol-kilder kan også ha et annet tidspunkt i helger.",
    periods_help_weekend_no: "Sett en Hverdag/helg-kilde nedenfor for å låse opp et helgeunntak for tidsplan-/sol-kilder.",
    name_placeholder: "Navn",
    add_period: "+ Legg til periode",

    day_type_sensor_help: 'For en vanlig på/av-sensor (ingen "weekend"/"helg"-lignende tekst), velg hva "på" betyr:',
    day_type_sensor_inverted_label:
      '"På" betyr hverdag (f.eks. en hverdag/jobbdag-lignende sensor) - avkrysset betyr "på" = helg',
    weekend_days_help: 'Hvilke dager teller som "helg":',
    weekday_weekend_header: "Hverdag/helg",
    option_not_used: "Ikke i bruk",
    option_existing_sensor: "Eksisterende sensor",
    option_weekday_selection: "Ukedagsvalg",

    weekday_mon: "Mandag",
    weekday_tue: "Tirsdag",
    weekday_wed: "Onsdag",
    weekday_thu: "Torsdag",
    weekday_fri: "Fredag",
    weekday_sat: "Lørdag",
    weekday_sun: "Søndag",

    home_away_header: "Hjemme/borte",
    option_person_entities: "Personentiteter",
    add_person: "+ Legg til",

    device_header: "Enhet",
    device_help: "Grupperer RoomFlows egne sensorer (gjeldende periode, dagstype, hjemme-status, per-periode-boolske).",
    no_area_option: "— Ingen sone —",

    buttons_header: "Fysiske knapper",
    buttons_help:
      'Definer gjenbrukbare knappetriggere her (f.eks. en Zigbee-knapp som vises som en "event"- eller "sensor"-entitet i Home Assistant) - velg deretter hvilken som styrer hva fra hvert rom eller enhet.',
    add_button_trigger_header: "Legg til knappetrigger",
    new_button_entity_placeholder: "entity_id (f.eks. event.kitchen_button)",
    button_trigger_name_placeholder: "Navn (f.eks. Kjøkkenknapp 1)",
    click_type_any: "Hvilket som helst trykk",
    click_type_single: "Enkelttrykk",
    click_type_double: "Dobbelttrykk",
    click_type_long: "Langt trykk",
    click_type_press: "Nedtrykk (rå event.*-entitet, f.eks. Plejd)",
    click_type_release: "Slipp (rå event.*-entitet, f.eks. Plejd)",
    click_type_short_press_timed: "Kort trykk (tidsbasert)",
    click_type_long_press_timed: "Langt trykk (tidsbasert)",
    click_type_double_press_timed: "Dobbelttrykk (tidsbasert)",
    click_type_hold: "Hold inne",
    custom_long_press_threshold_label: "Egen terskel for langt trykk",
    trigger_source_entity: "Entitet",
    trigger_source_event: "Enhetshendelse",
    event_profile_shelly_gen1_click: "Shelly (gen1) knapp",
    event_match_device_id_label: "Enhets-ID",
    event_match_channel_label: "Kanal",
    event_match_help:
      "Vet du ikke disse? Gå til Utviklerverktøy → Events, lytt etter `{event_type}`, trykk på knappen én gang, og kopier verdiene som vises.",
    copy_trigger_button: "Kopier",
    import_trigger_button: "Lim inn trigger",
    room_buttons_header: "Romknapper",
    device_buttons_header: "Knapper",
    no_button_triggers_hint: "Ingen knappetriggere ennå - legg til én i fanen Knapper først.",
    choose_button_trigger_option: "Velg knappetrigger…",
    button_trigger_missing: "(trigger mangler)",
    device_action_toggle: "Veksle",
    device_action_off: "Slå av",
    action_toggle: "Veksle på/av",
    action_off: "Slå av rom",
    action_apply_now: "Kjør planlagt atferd nå",
    action_force_period: "Tving frem en bestemt periode",

    motion_sensors_help:
      "Bygg navngitte, gjenbrukbare bevegelsessensor-definisjoner her én gang, velg deretter hvilken hver enhet abonnerer på (per periode) fra sin egen styringsmodus - ikke en romomfattende bryter, så to enheter i samme rom kan reagere på forskjellige sensorer, og to rom kan dele én.",
    add_motion_sensor_header: "Legg til bevegelsessensor",
    motion_sensor_name_placeholder: "Navn (f.eks. Baderomsspeil)",
    no_motion_sensors_hint: "Ingen bevegelsessensorer ennå - legg til én i fanen Bevegelsessensorer først.",
    motion_sensor_which_label: "Hvilken bevegelsessensor:",
    choose_motion_sensor_option: "Velg bevegelsessensor…",
    motion_sensor_value_above: "Sensorverdi over",
    motion_label: "Bevegelse",
    motion_or_logic_help: 'Dette regnes som "aktivt" hvis NOEN betingelse nedenfor for øyeblikket er sann (ELLER-logikk).',
    add_motion_sensor: "+ Bevegelsessensor",
    add_threshold: "+ Terskel (f.eks. luftfuktighet)",
    turn_off_after: "Slå av etter",
    turn_off_after_suffix: "minutter uten at noen betingelse er sann (standard for enheter nedenfor uten egen innstilling)",
    dim_warning_label: "Demp som en advarsel før avslåing",
    dim_to: "Demp til",
    brightness_for: "lysstyrke i",
    minutes_before_off: "minutter før avslåing - bevegelse i det vinduet gjenoppretter full lysstyrke i stedet.",

    condition_is: "er",
    custom_conditions_header: "Egendefinerte betingelser",
    custom_conditions_help:
      "Romspesifikke unntak, sjekket i prioritert rekkefølge (øverst vinner) - over borte/helg/standard. Hver betingelse får sin egen morgen/dag/ettermiddag/kveld/natt-atferdsvariant per enhet nedenfor, akkurat som helg/borte.",
    add_condition: "+ Legg til betingelse",

    test_now: "Test nå",
    remove_room: "Fjern rom",
    duplicate_room: "Dupliser",
    duplicate_room_prompt: "Navn på det nye rommet",
    assign_entity_hint: "Denne enheten ble kopiert fra et annet rom - velg hvilken ekte entitet den skal styre:",
    assign_entity_placeholder: "Velg en entitet...",
    assign_entity_button: "Tildel",
    assign_entity_unassigned_label: "(ikke tildelt ennå)",
    add_device_option: "+ Legg til enhet…",

    control_mode_label: "Styres av",
    control_mode_schedule: "Tidsplan",
    control_mode_motion: "Bevegelsessensor",
    control_mode_button: "Knapp/manuell modus",
    motion_turns_on: "Slås på av bevegelse",
    motion_turns_off: "Slås av av bevegelse",
    away_default_label: "Standard borte-oppførsel",
    away_default_help:
      "Gjelder alle perioder når du er borte, med mindre en periode ovenfor har egen borte-innstilling aktivert",
    custom_setting_for: "Egendefinert innstilling for {label}",
    on_label: "På",
    brightness_label: "Lysstyrke:",
    color_temp_label: "Fargetemp (K):",

    variant_default: "Standard",
    variant_weekend: "Helg",
    variant_away: "Borte",
    condition_fallback_name: "Betingelse",

    transition_time_label: "Overgangstid (sek) — standard er {s}s:",
    device_off_after: "Av etter",
    device_off_after_suffix: "minutter (tomt = romstandard)",

    status_unavailable: "· utilgjengelig",
    status_on: "· nå: på",
    status_on_pct: "· nå: på ({pct}%)",
    status_off: "· nå: av",
    motion_timer_dim: "Dimmes om {time}",
    motion_timer_off: "Slukkes om {time}",
    status_active: "Aktiv",
    status_away: "Borte",
    status_weekend: "Helg",
    create_helper_title: "Opprett en ny hjelper for dette",

    applying: "Bruker…",
    done: "Ferdig!",

    new_condition_name: "Ny betingelse",
    new_period_name: "Ny periode",
    period_fallback_name: "Periode",

    loading: "Laster…",
  },

  da: {
    force_period_header: "Gennemtving periode",
    force_period_help: "Holder planen i den valgte periode, indtil dens egne betingelser skifter til en anden periode (eller huset bliver tomt). Alle enheder anvendes med det samme, også manuelt ændrede; bevægelsesstyrede enheder følger fortsat bevægelse.",
    force_period_button: "Gennemtving",
    force_period_clear: "Slip",
    force_period_active: "Gennemtvunget: {period}",
    backup_header: "Backup",
    backup_help: "Download hele RoomFlow-konfigurationen som en JSON-fil, eller gendan en. Import erstatter den nuværende konfiguration fuldstændigt.",
    backup_export: "Eksportér konfiguration",
    backup_import: "Importér konfiguration",
    backup_import_confirm: "Erstat hele RoomFlow-konfigurationen med \"{file}\" ({rooms} rum)? Den nuværende overskrives - eksportér den først, hvis du måske vil have den tilbage.",
    backup_import_invalid: "Filen er ikke en eksporteret RoomFlow-konfiguration.",
    backup_import_done: "Konfigurationen er importeret.",
    backup_import_failed: "Import mislykkedes: {error}",
    tab_add_room: "+ Rum",
    tab_buttons: "Knapper",
    tab_motion_sensors: "Bevægelsessensorer",
    tab_settings: "Indstillinger",
    test_all: "Test alle",

    add_room_header: "Tilføj rum",
    custom_name_option: "— Eget navn —",
    room_name_placeholder: "Rumnavn",
    add: "Tilføj",
    add_room_help: "At vælge et område tilføjer automatisk dets lys/stikkontakter til rummet.",

    seconds: "sekunder",
    day_type_condition_label: "Dagstype-betingelse (weekend):",
    home_away_condition_label: "Hjemme/væk-betingelse:",
    status_enabled: "aktiveret",
    status_not_configured: "ikke konfigureret",
    enable_more_conditions_help:
      "Angiv den relevante kilde nedenfor (Hverdag/weekend og/eller Hjemme/væk) for at aktivere flere betingelser.",
    default_transition_header: "Standard overgangstid per periode",
    default_transition_help:
      "Gælder for alle lys, medmindre en bestemt enhed har sin egen overgangstid indstillet.",

    weekend_override_time: "Andet tidspunkt i weekenden",
    weekend_override_sun: "Anden solbegivenhed i weekenden",

    operator_above: "er over",
    operator_below: "er under",
    operator_equals: "er lig med",
    and_condition_label: "Kræv også en sensorbetingelse",

    never_before: "· aldrig før",
    min_time_title:
      "Gulv - det beregnede starttidspunkt er aldrig tidligere end dette, selv hvis solbegivenheden er det. 00:00 = ingen begrænsning.",
    min_offset: "min offset",
    lx: "lx",
    value_placeholder: "værdi",

    source_schedule: "Tidsplan",
    source_sun: "Solens position",
    source_illuminance: "Lyssensor",
    source_boolean: "Eksisterende boolean",
    source_sensor: "Eksisterende sensor",

    sun_event_dawn: "Daggry",
    sun_event_sunrise: "Solopgang",
    sun_event_noon: "Middag",
    sun_event_sunset: "Solnedgang",
    sun_event_dusk: "Skumring",
    sun_event_midnight: "Solmidnat",

    periods_header: "Tid-på-dagen-perioder",
    periods_help:
      'Prioritetsrækkefølge (øverst vinder) - den første periode med en aktiveret kilde, der lige nu er "aktiv", er den aktuelle periode. Tilføj, fjern, omdøb eller omorganiser frit; afkryds hvilke kilder du vil have hver periode til at bruge - hvis mere end én er afkrydset, er perioden aktiv, når NOGEN af dem siger det.',
    periods_help_weekend_yes: "Tidsplan-/sol-kilder kan også have et andet tidspunkt i weekender.",
    periods_help_weekend_no: "Angiv en Hverdag/weekend-kilde nedenfor for at låse op for en weekendundtagelse på tidsplan-/sol-kilder.",
    name_placeholder: "Navn",
    add_period: "+ Tilføj periode",

    day_type_sensor_help: 'For en almindelig til/fra-sensor (ingen "weekend"-lignende tekst), vælg hvad "til" betyder:',
    day_type_sensor_inverted_label:
      '"Til" betyder hverdag (f.eks. en hverdag-lignende sensor) - afkrydset betyder "til" = weekend',
    weekend_days_help: 'Hvilke dage tæller som "weekend":',
    weekday_weekend_header: "Hverdag/weekend",
    option_not_used: "Ikke brugt",
    option_existing_sensor: "Eksisterende sensor",
    option_weekday_selection: "Ugedagsvalg",

    weekday_mon: "Mandag",
    weekday_tue: "Tirsdag",
    weekday_wed: "Onsdag",
    weekday_thu: "Torsdag",
    weekday_fri: "Fredag",
    weekday_sat: "Lørdag",
    weekday_sun: "Søndag",

    home_away_header: "Hjemme/væk",
    option_person_entities: "Personentiteter",
    add_person: "+ Tilføj",

    device_header: "Enhed",
    device_help: "Grupperer RoomFlows egne sensorer (aktuel periode, dagstype, hjemme-status, per-periode-booleans).",
    no_area_option: "— Intet område —",

    buttons_header: "Fysiske knapper",
    buttons_help:
      'Definér genbrugelige knaptriggere her (f.eks. en Zigbee-knap, der vises som en "event"- eller "sensor"-entitet i Home Assistant) - vælg derefter hvilken der styrer hvad fra hvert rum eller enhed.',
    add_button_trigger_header: "Tilføj knaptrigger",
    new_button_entity_placeholder: "entity_id (f.eks. event.kitchen_button)",
    button_trigger_name_placeholder: "Navn (f.eks. Køkkenknap 1)",
    click_type_any: "Alle tryk",
    click_type_single: "Enkelt tryk",
    click_type_double: "Dobbelt tryk",
    click_type_long: "Langt tryk",
    click_type_press: "Nedtryk (rå event.*-enhed, f.eks. Plejd)",
    click_type_release: "Slip (rå event.*-enhed, f.eks. Plejd)",
    click_type_short_press_timed: "Kort tryk (tidsbaseret)",
    click_type_long_press_timed: "Langt tryk (tidsbaseret)",
    click_type_double_press_timed: "Dobbelttryk (tidsbaseret)",
    click_type_hold: "Hold nede",
    custom_long_press_threshold_label: "Egen tærskel for langt tryk",
    trigger_source_entity: "Entitet",
    trigger_source_event: "Enhedshændelse",
    event_profile_shelly_gen1_click: "Shelly (gen1) knap",
    event_match_device_id_label: "Enheds-ID",
    event_match_channel_label: "Kanal",
    event_match_help:
      "Kender du ikke disse? Gå til Udviklerværktøjer → Events, lyt efter `{event_type}`, tryk på knappen én gang, og kopiér de viste værdier.",
    copy_trigger_button: "Kopiér",
    import_trigger_button: "Indsæt trigger",
    room_buttons_header: "Rumknapper",
    device_buttons_header: "Knapper",
    no_button_triggers_hint: "Ingen knaptriggere endnu - tilføj én under fanen Knapper først.",
    choose_button_trigger_option: "Vælg knaptrigger…",
    button_trigger_missing: "(trigger mangler)",
    device_action_toggle: "Skift",
    device_action_off: "Sluk",
    action_toggle: "Skift til/fra",
    action_off: "Sluk rum",
    action_apply_now: "Kør planlagt adfærd nu",
    action_force_period: "Gennemtving en bestemt periode",

    motion_sensors_help:
      "Byg navngivne, genbrugelige bevægelsessensor-definitioner her én gang, vælg derefter hvilken hver enhed abonnerer på (pr. periode) fra dens egen styretilstand - ikke en rumdækkende kontakt, så to enheder i samme rum kan reagere på forskellige sensorer, og to rum kan dele én.",
    add_motion_sensor_header: "Tilføj bevægelsessensor",
    motion_sensor_name_placeholder: "Navn (f.eks. Badeværelsesspejl)",
    no_motion_sensors_hint: "Ingen bevægelsessensorer endnu - tilføj én under fanen Bevægelsessensorer først.",
    motion_sensor_which_label: "Hvilken bevægelsessensor:",
    choose_motion_sensor_option: "Vælg bevægelsessensor…",
    motion_sensor_value_above: "Sensorværdi over",
    motion_label: "Bevægelse",
    motion_or_logic_help: 'Dette betragtes som "aktivt", hvis NOGEN betingelse nedenfor lige nu er sand (ELLER-logik).',
    add_motion_sensor: "+ Bevægelsessensor",
    add_threshold: "+ Tærskel (f.eks. luftfugtighed)",
    turn_off_after: "Sluk efter",
    turn_off_after_suffix: "minutter uden at nogen betingelse er sand (standard for enheder nedenfor uden egen indstilling)",
    dim_warning_label: "Dæmp som en advarsel før slukning",
    dim_to: "Dæmp til",
    brightness_for: "lysstyrke i",
    minutes_before_off: "minutter før slukning - bevægelse i det vindue genopretter fuld lysstyrke i stedet.",

    condition_is: "er",
    custom_conditions_header: "Brugerdefinerede betingelser",
    custom_conditions_help:
      "Rumspecifikke undtagelser, tjekket i prioriteret rækkefølge (øverst vinder) - over væk/weekend/standard. Hver betingelse får sin egen morgen/dag/eftermiddag/aften/nat-adfærdsvariant per enhed nedenfor, ligesom weekend/væk.",
    add_condition: "+ Tilføj betingelse",

    test_now: "Test nu",
    remove_room: "Fjern rum",
    duplicate_room: "Dupliker",
    duplicate_room_prompt: "Navn på det nye rum",
    assign_entity_hint: "Denne enhed blev kopieret fra et andet rum - vælg hvilken rigtig enhed den skal styre:",
    assign_entity_placeholder: "Vælg en enhed...",
    assign_entity_button: "Tildel",
    assign_entity_unassigned_label: "(ikke tildelt endnu)",
    add_device_option: "+ Tilføj enhed…",

    control_mode_label: "Styres af",
    control_mode_schedule: "Tidsplan",
    control_mode_motion: "Bevægelsessensor",
    control_mode_button: "Knap/manuel tilstand",
    motion_turns_on: "Tændes af bevægelse",
    motion_turns_off: "Slukkes af bevægelse",
    away_default_label: "Standard borte-adfærd",
    away_default_help:
      "Gælder alle perioder når du er væk, medmindre en periode ovenfor har egen borte-indstilling aktiveret",
    custom_setting_for: "Brugerdefineret indstilling for {label}",
    on_label: "Til",
    brightness_label: "Lysstyrke:",
    color_temp_label: "Farvetemp. (K):",

    variant_default: "Standard",
    variant_weekend: "Weekend",
    variant_away: "Væk",
    condition_fallback_name: "Betingelse",

    transition_time_label: "Overgangstid (sek) — standard er {s}s:",
    device_off_after: "Fra efter",
    device_off_after_suffix: "minutter (tomt = rumstandard)",

    status_unavailable: "· utilgængelig",
    status_on: "· nu: til",
    status_on_pct: "· nu: til ({pct}%)",
    status_off: "· nu: fra",
    motion_timer_dim: "Dæmpes om {time}",
    motion_timer_off: "Slukkes om {time}",
    status_active: "Aktiv",
    status_away: "Ikke hjemme",
    status_weekend: "Weekend",
    create_helper_title: "Opret en ny hjælper til dette",

    applying: "Anvender…",
    done: "Færdig!",

    new_condition_name: "Ny betingelse",
    new_period_name: "Ny periode",
    period_fallback_name: "Periode",

    loading: "Indlæser…",
  },

  fi: {
    force_period_header: "Pakota jakso",
    force_period_help: "Pitää aikataulun valitussa jaksossa, kunnes sen omat ehdot vaihtuvat toiseen jaksoon (tai talo tyhjenee). Kaikki laitteet päivitetään heti, myös käsin muutetut; liiketunnistimella ohjatut laitteet seuraavat edelleen liikettä.",
    force_period_button: "Pakota",
    force_period_clear: "Vapauta",
    force_period_active: "Pakotettu: {period}",
    backup_header: "Varmuuskopio",
    backup_help: "Lataa koko RoomFlow-määritys JSON-tiedostona tai palauta se. Tuonti korvaa nykyisen määrityksen kokonaan.",
    backup_export: "Vie määritys",
    backup_import: "Tuo määritys",
    backup_import_confirm: "Korvataanko koko RoomFlow-määritys tiedostolla \"{file}\" ({rooms} huonetta)? Nykyinen määritys korvataan - vie se ensin, jos saatat haluta sen takaisin.",
    backup_import_invalid: "Tiedosto ei ole viety RoomFlow-määritys.",
    backup_import_done: "Määritys tuotu.",
    backup_import_failed: "Tuonti epäonnistui: {error}",
    tab_add_room: "+ Huone",
    tab_buttons: "Painikkeet",
    tab_motion_sensors: "Liiketunnistimet",
    tab_settings: "Asetukset",
    test_all: "Testaa kaikki",

    add_room_header: "Lisää huone",
    custom_name_option: "— Oma nimi —",
    room_name_placeholder: "Huoneen nimi",
    add: "Lisää",
    add_room_help: "Alueen valitseminen lisää automaattisesti sen valot/pistorasiat huoneeseen.",

    seconds: "sekuntia",
    day_type_condition_label: "Päivätyyppiehto (viikonloppu):",
    home_away_condition_label: "Koti/poissa-ehto:",
    status_enabled: "käytössä",
    status_not_configured: "ei määritetty",
    enable_more_conditions_help:
      "Aseta asiaankuuluva lähde alla (Arki/viikonloppu ja/tai Koti/poissa) ottaaksesi käyttöön lisää ehtoja.",
    default_transition_header: "Oletussiirtymäaika jaksoa kohti",
    default_transition_help:
      "Koskee jokaista valoa, ellei yksittäiselle laitteelle ole asetettu omaa siirtymäaikaa.",

    weekend_override_time: "Eri aika viikonloppuna",
    weekend_override_sun: "Eri auringon tapahtuma viikonloppuna",

    operator_above: "on yli",
    operator_below: "on alle",
    operator_equals: "on yhtä suuri kuin",
    and_condition_label: "Vaadi myös anturiehto",

    never_before: "· ei koskaan ennen",
    min_time_title:
      "Alaraja - ratkaistu alkamisaika ei ole koskaan tätä aikaisempi, vaikka auringon tapahtuma olisi. 00:00 = ei alarajaa.",
    min_offset: "min siirtymä",
    lx: "lx",
    value_placeholder: "arvo",

    source_schedule: "Aikataulu",
    source_sun: "Auringon asema",
    source_illuminance: "Valaistusanturi",
    source_boolean: "Olemassa oleva totuusarvo",
    source_sensor: "Olemassa oleva anturi",

    sun_event_dawn: "Sarastus",
    sun_event_sunrise: "Auringonnousu",
    sun_event_noon: "Keskipäivä",
    sun_event_sunset: "Auringonlasku",
    sun_event_dusk: "Hämärä",
    sun_event_midnight: "Aurinko-keskiyö",

    periods_header: "Vuorokaudenajan jaksot",
    periods_help:
      'Tärkeysjärjestys (ylin voittaa) - ensimmäinen jakso, jonka jokin käytössä oleva lähde on juuri nyt "aktiivinen", on nykyinen jakso. Lisää, poista, nimeä uudelleen tai järjestä uudelleen vapaasti; valitse, mitä lähteitä kunkin jakson tulisi käyttää - jos useampi kuin yksi on valittu, jakso on aktiivinen, kun MIKÄ TAHANSA niistä sanoo niin.',
    periods_help_weekend_yes: "Aikataulu-/aurinkolähteillä voi myös olla eri aika viikonloppuisin.",
    periods_help_weekend_no: "Aseta Arki/viikonloppu-lähde alla ottaaksesi käyttöön viikonloppupoikkeuksen aikataulu-/aurinkolähteille.",
    name_placeholder: "Nimi",
    add_period: "+ Lisää jakso",

    day_type_sensor_help: 'Tavalliselle päällä/pois-anturille (ei "weekend"-tyylistä tekstiä), valitse mitä "päällä" tarkoittaa:',
    day_type_sensor_inverted_label:
      '"Päällä" tarkoittaa arkea (esim. työpäivä-tyylinen anturi) - ei valittuna tarkoittaa "päällä" = viikonloppu',
    weekend_days_help: 'Mitkä päivät lasketaan "viikonlopuksi":',
    weekday_weekend_header: "Arki/viikonloppu",
    option_not_used: "Ei käytössä",
    option_existing_sensor: "Olemassa oleva anturi",
    option_weekday_selection: "Viikonpäivävalinta",

    weekday_mon: "Maanantai",
    weekday_tue: "Tiistai",
    weekday_wed: "Keskiviikko",
    weekday_thu: "Torstai",
    weekday_fri: "Perjantai",
    weekday_sat: "Lauantai",
    weekday_sun: "Sunnuntai",

    home_away_header: "Koti/poissa",
    option_person_entities: "Henkilöentiteetit",
    add_person: "+ Lisää",

    device_header: "Laite",
    device_help: "Ryhmittelee RoomFlow'n omat anturit (nykyinen jakso, päivätyyppi, kotitila, jaksokohtaiset totuusarvot).",
    no_area_option: "— Ei aluetta —",

    buttons_header: "Fyysiset painikkeet",
    buttons_help:
      'Määritä uudelleenkäytettäviä painiketriggereitä täällä (esim. Zigbee-painike, joka näkyy Home Assistantissa "event"- tai "sensor"-entiteettinä) - valitse sitten, mikä ohjaa mitäkin kustakin huoneesta tai laitteesta.',
    add_button_trigger_header: "Lisää painiketrigger",
    new_button_entity_placeholder: "entity_id (esim. event.kitchen_button)",
    button_trigger_name_placeholder: "Nimi (esim. Keittiön painike 1)",
    click_type_any: "Mikä tahansa painallus",
    click_type_single: "Yksi painallus",
    click_type_double: "Kaksoispainallus",
    click_type_long: "Pitkä painallus",
    click_type_press: "Painallus (raaka event.*-entiteetti, esim. Plejd)",
    click_type_release: "Vapautus (raaka event.*-entiteetti, esim. Plejd)",
    click_type_short_press_timed: "Lyhyt painallus (ajastettu)",
    click_type_long_press_timed: "Pitkä painallus (ajastettu)",
    click_type_double_press_timed: "Kaksoispainallus (ajastettu)",
    click_type_hold: "Pidä painettuna",
    custom_long_press_threshold_label: "Oma kynnysarvo pitkälle painallukselle",
    trigger_source_entity: "Entiteetti",
    trigger_source_event: "Laitetapahtuma",
    event_profile_shelly_gen1_click: "Shelly (gen1) -painike",
    event_match_device_id_label: "Laitetunnus",
    event_match_channel_label: "Kanava",
    event_match_help:
      "Etkö tiedä näitä? Mene Kehittäjätyökalut → Events, kuuntele tapahtumaa `{event_type}`, paina painiketta kerran ja kopioi näytetyt arvot.",
    copy_trigger_button: "Kopioi",
    import_trigger_button: "Liitä triggeri",
    room_buttons_header: "Huoneen painikkeet",
    device_buttons_header: "Painikkeet",
    no_button_triggers_hint: "Ei vielä painiketriggereitä - lisää yksi Painikkeet-välilehdellä ensin.",
    choose_button_trigger_option: "Valitse painiketrigger…",
    button_trigger_missing: "(trigger puuttuu)",
    device_action_toggle: "Vaihda",
    device_action_off: "Sammuta",
    action_toggle: "Vaihda päällä/pois",
    action_off: "Sammuta huone",
    action_apply_now: "Aja ajastettu toiminta nyt",
    action_force_period: "Pakota tietty jakso",

    motion_sensors_help:
      "Rakenna nimettyjä, uudelleenkäytettäviä liiketunnistin-määrityksiä täällä kerran, valitse sitten kunkin laitteen kohdalla (jaksoittain) mihin se tilaa - ei huonekohtainen kytkin, joten kaksi laitetta samassa huoneessa voi reagoida eri antureihin, ja kaksi huonetta voi jakaa yhden.",
    add_motion_sensor_header: "Lisää liiketunnistin",
    motion_sensor_name_placeholder: "Nimi (esim. Kylpyhuoneen peili)",
    no_motion_sensors_hint: "Ei vielä liiketunnistimia - lisää yksi Liiketunnistimet-välilehdellä ensin.",
    motion_sensor_which_label: "Mikä liiketunnistin:",
    choose_motion_sensor_option: "Valitse liiketunnistin…",
    motion_sensor_value_above: "Anturin arvo yli",
    motion_label: "Liike",
    motion_or_logic_help: 'Tämä lasketaan "aktiiviseksi", jos MIKÄ TAHANSA alla oleva ehto on juuri nyt tosi (TAI-logiikka).',
    add_motion_sensor: "+ Liikeanturi",
    add_threshold: "+ Kynnysarvo (esim. ilmankosteus)",
    turn_off_after: "Sammuta",
    turn_off_after_suffix: "minuutin kuluttua, jos mikään ehto ei ole tosi (oletus laitteille, joilla ei ole omaa asetusta)",
    dim_warning_label: "Himmennä varoituksena ennen sammutusta",
    dim_to: "Himmennä tasolle",
    brightness_for: "kirkkaus",
    minutes_before_off: "minuutiksi ennen sammutusta - liike tänä aikana palauttaa täyden kirkkauden sen sijaan.",

    condition_is: "on",
    custom_conditions_header: "Omat ehdot",
    custom_conditions_help:
      "Huonekohtaiset ohitukset, tarkistettu tärkeysjärjestyksessä (ylin voittaa) - poissa/viikonloppu/oletuksen yläpuolella. Jokainen ehto saa oman aamu/päivä/iltapäivä/ilta/yö-toimintavarianttinsa laitteittain alla, aivan kuten viikonloppu/poissa.",
    add_condition: "+ Lisää ehto",

    test_now: "Testaa nyt",
    remove_room: "Poista huone",
    duplicate_room: "Monista",
    duplicate_room_prompt: "Uuden huoneen nimi",
    assign_entity_hint: "Tämä laite kopioitiin toisesta huoneesta - valitse mitä oikeaa entiteettiä sen tulee ohjata:",
    assign_entity_placeholder: "Valitse entiteetti...",
    assign_entity_button: "Määritä",
    assign_entity_unassigned_label: "(ei vielä määritetty)",
    add_device_option: "+ Lisää laite…",

    control_mode_label: "Ohjaustapa",
    control_mode_schedule: "Aikataulu",
    control_mode_motion: "Liiketunnistin",
    control_mode_button: "Painike/manuaalitila",
    motion_turns_on: "Syttyy liikkeestä",
    motion_turns_off: "Sammuu liikkeestä",
    away_default_label: "Oletuspoissaolokäytös",
    away_default_help:
      "Koskee kaikkia jaksoja poissa ollessa, ellei yllä olevalla jaksolla ole omaa poissaoloasetusta käytössä",
    custom_setting_for: "Oma asetus kohteelle {label}",
    on_label: "Päällä",
    brightness_label: "Kirkkaus:",
    color_temp_label: "Värilämpötila (K):",

    variant_default: "Oletus",
    variant_weekend: "Viikonloppu",
    variant_away: "Poissa",
    condition_fallback_name: "Ehto",

    transition_time_label: "Siirtymäaika (s) — oletus on {s}s:",
    device_off_after: "Pois",
    device_off_after_suffix: "minuutin kuluttua (tyhjä = huoneen oletus)",

    status_unavailable: "· ei saatavilla",
    status_on: "· nyt: päällä",
    status_on_pct: "· nyt: päällä ({pct}%)",
    status_off: "· nyt: pois",
    motion_timer_dim: "Himmenee {time} kuluttua",
    motion_timer_off: "Sammuu {time} kuluttua",
    status_active: "Aktiivinen",
    status_away: "Poissa",
    status_weekend: "Viikonloppu",
    create_helper_title: "Luo uusi apuväline tätä varten",

    applying: "Otetaan käyttöön…",
    done: "Valmis!",

    new_condition_name: "Uusi ehto",
    new_period_name: "Uusi jakso",
    period_fallback_name: "Jakso",

    loading: "Ladataan…",
  },

  de: {
    force_period_header: "Zeitraum erzwingen",
    force_period_help: "Hält den Zeitplan im gewählten Zeitraum, bis seine eigenen Bedingungen zu einem anderen Zeitraum wechseln (oder das Haus leer wird). Alle Geräte werden sofort neu angewendet, auch manuell geänderte; bewegungsgesteuerte Geräte folgen weiter der Bewegung.",
    force_period_button: "Erzwingen",
    force_period_clear: "Freigeben",
    force_period_active: "Erzwungen: {period}",
    backup_header: "Sicherung",
    backup_help: "Die gesamte RoomFlow-Konfiguration als JSON-Datei herunterladen oder wiederherstellen. Ein Import ersetzt die aktuelle Konfiguration vollständig.",
    backup_export: "Konfiguration exportieren",
    backup_import: "Konfiguration importieren",
    backup_import_confirm: "Die gesamte RoomFlow-Konfiguration durch \"{file}\" ({rooms} Räume) ersetzen? Die aktuelle wird überschrieben - exportiere sie vorher, falls du sie zurückhaben möchtest.",
    backup_import_invalid: "Diese Datei ist kein RoomFlow-Konfigurationsexport.",
    backup_import_done: "Konfiguration importiert.",
    backup_import_failed: "Import fehlgeschlagen: {error}",
    tab_add_room: "+ Raum",
    tab_buttons: "Tasten",
    tab_motion_sensors: "Bewegungssensoren",
    tab_settings: "Einstellungen",
    test_all: "Alle testen",

    add_room_header: "Raum hinzufügen",
    custom_name_option: "— Eigener Name —",
    room_name_placeholder: "Raumname",
    add: "Hinzufügen",
    add_room_help: "Die Auswahl eines Bereichs fügt dessen Lampen/Steckdosen automatisch zum Raum hinzu.",

    seconds: "Sekunden",
    day_type_condition_label: "Tagestyp-Bedingung (Wochenende):",
    home_away_condition_label: "Zuhause/Abwesend-Bedingung:",
    status_enabled: "aktiviert",
    status_not_configured: "nicht konfiguriert",
    enable_more_conditions_help:
      "Stelle die entsprechende Quelle unten ein (Werktag/Wochenende und/oder Zuhause/Abwesend), um weitere Bedingungen zu aktivieren.",
    default_transition_header: "Standard-Übergangszeit pro Zeitraum",
    default_transition_help:
      "Gilt für jede Lampe, sofern nicht ein einzelnes Gerät seine eigene Übergangszeit hat.",

    weekend_override_time: "Andere Uhrzeit am Wochenende",
    weekend_override_sun: "Anderes Sonnenereignis am Wochenende",

    operator_above: "ist über",
    operator_below: "ist unter",
    operator_equals: "ist gleich",
    and_condition_label: "Zusätzlich eine Sensorbedingung erfordern",

    never_before: "· nie vor",
    min_time_title:
      "Untergrenze - die berechnete Startzeit liegt nie früher als diese, auch wenn das Sonnenereignis es ist. 00:00 = keine Untergrenze.",
    min_offset: "Min. Versatz",
    lx: "lx",
    value_placeholder: "Wert",

    source_schedule: "Zeitplan",
    source_sun: "Sonnenposition",
    source_illuminance: "Helligkeitssensor",
    source_boolean: "Vorhandener Boolean",
    source_sensor: "Vorhandener Sensor",

    sun_event_dawn: "Morgendämmerung",
    sun_event_sunrise: "Sonnenaufgang",
    sun_event_noon: "Mittag",
    sun_event_sunset: "Sonnenuntergang",
    sun_event_dusk: "Abenddämmerung",
    sun_event_midnight: "Solare Mitternacht",

    periods_header: "Tageszeit-Zeiträume",
    periods_help:
      'Prioritätsreihenfolge (oben gewinnt) - der erste Zeitraum mit einer aktivierten Quelle, die gerade "aktiv" ist, ist der aktuelle Zeitraum. Füge frei hinzu, entferne, benenne um oder ordne neu an; kreuze an, welche Quellen jeder Zeitraum verwenden soll - wenn mehr als eine angekreuzt ist, ist der Zeitraum aktiv, wenn IRGENDEINE davon zutrifft.',
    periods_help_weekend_yes: "Zeitplan-/Sonnen-Quellen können am Wochenende auch eine abweichende Uhrzeit haben.",
    periods_help_weekend_no: "Stelle unten eine Werktag/Wochenende-Quelle ein, um eine Wochenend-Ausnahme für Zeitplan-/Sonnen-Quellen freizuschalten.",
    name_placeholder: "Name",
    add_period: "+ Zeitraum hinzufügen",

    day_type_sensor_help: 'Für einen einfachen An/Aus-Sensor (kein "Wochenende"-artiger Text) wähle, was "an" bedeutet:',
    day_type_sensor_inverted_label:
      '"An" bedeutet Werktag (z. B. ein Werktag-artiger Sensor) - nicht angekreuzt bedeutet "an" = Wochenende',
    weekend_days_help: 'Welche Tage als "Wochenende" zählen:',
    weekday_weekend_header: "Werktag/Wochenende",
    option_not_used: "Nicht verwendet",
    option_existing_sensor: "Vorhandener Sensor",
    option_weekday_selection: "Wochentagsauswahl",

    weekday_mon: "Montag",
    weekday_tue: "Dienstag",
    weekday_wed: "Mittwoch",
    weekday_thu: "Donnerstag",
    weekday_fri: "Freitag",
    weekday_sat: "Samstag",
    weekday_sun: "Sonntag",

    home_away_header: "Zuhause/Abwesend",
    option_person_entities: "Personen-Entitäten",
    add_person: "+ Hinzufügen",

    device_header: "Gerät",
    device_help: "Gruppiert RoomFlows eigene Sensoren (aktueller Zeitraum, Tagestyp, Zuhause-Status, Zeitraum-Booleans).",
    no_area_option: "— Kein Bereich —",

    buttons_header: "Physische Tasten",
    buttons_help:
      'Definiere hier wiederverwendbare Tasten-Trigger (z. B. eine Zigbee-Taste, die als "event"- oder "sensor"-Entität erscheint) - wähle dann pro Raum oder Gerät, welcher was steuert.',
    add_button_trigger_header: "Tasten-Trigger hinzufügen",
    new_button_entity_placeholder: "entity_id (z. B. event.kitchen_button)",
    button_trigger_name_placeholder: "Name (z. B. Küchentaste 1)",
    click_type_any: "Beliebiger Druck",
    click_type_single: "Einfacher Druck",
    click_type_double: "Doppelter Druck",
    click_type_long: "Langer Druck",
    click_type_press: "Drücken (rohe event.*-Entität, z. B. Plejd)",
    click_type_release: "Loslassen (rohe event.*-Entität, z. B. Plejd)",
    click_type_short_press_timed: "Kurzer Druck (zeitbasiert)",
    click_type_long_press_timed: "Langer Druck (zeitbasiert)",
    click_type_double_press_timed: "Doppelter Druck (zeitbasiert)",
    click_type_hold: "Halten",
    custom_long_press_threshold_label: "Eigener Schwellenwert für langen Druck",
    trigger_source_entity: "Entität",
    trigger_source_event: "Geräteereignis",
    event_profile_shelly_gen1_click: "Shelly (Gen1)-Taste",
    event_match_device_id_label: "Geräte-ID",
    event_match_channel_label: "Kanal",
    event_match_help:
      "Kennst du diese nicht? Gehe zu Entwicklertools → Events, lausche auf `{event_type}`, drücke die Taste einmal und kopiere die angezeigten Werte.",
    copy_trigger_button: "Kopieren",
    import_trigger_button: "Trigger einfügen",
    room_buttons_header: "Raumtasten",
    device_buttons_header: "Tasten",
    no_button_triggers_hint: "Noch keine Tasten-Trigger - füge zuerst einen im Tab Tasten hinzu.",
    choose_button_trigger_option: "Tasten-Trigger wählen…",
    button_trigger_missing: "(Trigger fehlt)",
    device_action_toggle: "Umschalten",
    device_action_off: "Ausschalten",
    action_toggle: "An/Aus umschalten",
    action_off: "Raum ausschalten",
    action_apply_now: "Geplantes Verhalten jetzt ausführen",
    action_force_period: "Bestimmten Zeitraum erzwingen",

    motion_sensors_help:
      "Erstelle hier einmal benannte, wiederverwendbare Bewegungssensor-Definitionen und wähle dann pro Gerät (und Zeitraum) in dessen eigener Steuerungsart, welche davon es abonniert - kein raumweiter Schalter, sodass zwei Geräte im selben Raum auf unterschiedliche Sensoren reagieren können und zwei Räume sich einen teilen können.",
    add_motion_sensor_header: "Bewegungssensor hinzufügen",
    motion_sensor_name_placeholder: "Name (z. B. Badezimmerspiegel)",
    no_motion_sensors_hint: "Noch keine Bewegungssensoren - füge zuerst einen im Tab Bewegungssensoren hinzu.",
    motion_sensor_which_label: "Welcher Bewegungssensor:",
    choose_motion_sensor_option: "Bewegungssensor wählen…",
    motion_sensor_value_above: "Sensorwert über",
    motion_label: "Bewegung",
    motion_or_logic_help: 'Dies gilt als "aktiv", wenn IRGENDEINE Bedingung unten gerade wahr ist (ODER-Logik).',
    add_motion_sensor: "+ Bewegungssensor",
    add_threshold: "+ Schwellenwert (z. B. Luftfeuchtigkeit)",
    turn_off_after: "Ausschalten nach",
    turn_off_after_suffix: "Minuten ohne wahre Bedingung (Standard für Geräte unten ohne eigene Einstellung)",
    dim_warning_label: "Als Warnung dimmen vor dem Ausschalten",
    dim_to: "Dimmen auf",
    brightness_for: "Helligkeit für",
    minutes_before_off: "Minuten vor dem Ausschalten - Bewegung in diesem Fenster stellt stattdessen die volle Helligkeit wieder her.",

    condition_is: "ist",
    custom_conditions_header: "Benutzerdefinierte Bedingungen",
    custom_conditions_help:
      "Raumspezifische Ausnahmen, geprüft in Prioritätsreihenfolge (oben gewinnt) - über Abwesend/Wochenende/Standard. Jede Bedingung erhält ihre eigene Morgen/Tag/Nachmittag/Abend/Nacht-Verhaltensvariante pro Gerät unten, genau wie Wochenende/Abwesend.",
    add_condition: "+ Bedingung hinzufügen",

    test_now: "Jetzt testen",
    remove_room: "Raum entfernen",
    duplicate_room: "Duplizieren",
    duplicate_room_prompt: "Name für den neuen Raum",
    assign_entity_hint: "Dieses Gerät wurde aus einem anderen Raum kopiert - wähle, welche echte Entität es steuern soll:",
    assign_entity_placeholder: "Entität wählen...",
    assign_entity_button: "Zuweisen",
    assign_entity_unassigned_label: "(noch nicht zugewiesen)",
    add_device_option: "+ Gerät hinzufügen…",

    control_mode_label: "Gesteuert durch",
    control_mode_schedule: "Zeitplan",
    control_mode_motion: "Bewegungssensor",
    control_mode_button: "Taste/manueller Modus",
    motion_turns_on: "Schaltet bei Bewegung ein",
    motion_turns_off: "Schaltet bei Bewegung aus",
    away_default_label: "Standard-Abwesenheitsverhalten",
    away_default_help:
      "Gilt für alle Zeiträume während der Abwesenheit, außer ein Zeitraum oben hat eine eigene Abwesenheitseinstellung aktiviert",
    custom_setting_for: "Eigene Einstellung für {label}",
    on_label: "An",
    brightness_label: "Helligkeit:",
    color_temp_label: "Farbtemp. (K):",

    variant_default: "Standard",
    variant_weekend: "Wochenende",
    variant_away: "Abwesend",
    condition_fallback_name: "Bedingung",

    transition_time_label: "Übergangszeit (Sek.) — Standard ist {s}s:",
    device_off_after: "Aus nach",
    device_off_after_suffix: "Minuten (leer = Raumstandard)",

    status_unavailable: "· nicht verfügbar",
    status_on: "· jetzt: an",
    status_on_pct: "· jetzt: an ({pct}%)",
    status_off: "· jetzt: aus",
    motion_timer_dim: "Dimmt in {time}",
    motion_timer_off: "Schaltet in {time} aus",
    status_active: "Aktiv",
    status_away: "Abwesend",
    status_weekend: "Wochenende",
    create_helper_title: "Einen neuen Helfer dafür erstellen",

    applying: "Wird angewendet…",
    done: "Fertig!",

    new_condition_name: "Neue Bedingung",
    new_period_name: "Neuer Zeitraum",
    period_fallback_name: "Zeitraum",

    loading: "Lädt…",
  },

  fr: {
    force_period_header: "Forcer une période",
    force_period_help: "Maintient le planning dans la période choisie jusqu'à ce que ses propres conditions passent à une autre période (ou que la maison se vide). Tous les appareils sont réappliqués immédiatement, y compris ceux modifiés manuellement ; les appareils pilotés par le mouvement continuent de suivre le mouvement.",
    force_period_button: "Forcer",
    force_period_clear: "Libérer",
    force_period_active: "Forcée : {period}",
    backup_header: "Sauvegarde",
    backup_help: "Télécharger toute la configuration RoomFlow en fichier JSON, ou en restaurer une. L'import remplace entièrement la configuration actuelle.",
    backup_export: "Exporter la configuration",
    backup_import: "Importer une configuration",
    backup_import_confirm: "Remplacer toute la configuration RoomFlow par « {file} » ({rooms} pièces) ? La configuration actuelle sera écrasée - exportez-la d'abord si vous pourriez la vouloir.",
    backup_import_invalid: "Ce fichier n'est pas un export de configuration RoomFlow.",
    backup_import_done: "Configuration importée.",
    backup_import_failed: "Échec de l'import : {error}",
    tab_add_room: "+ Pièce",
    tab_buttons: "Boutons",
    tab_motion_sensors: "Détecteurs de mouvement",
    tab_settings: "Paramètres",
    test_all: "Tout tester",

    add_room_header: "Ajouter une pièce",
    custom_name_option: "— Nom personnalisé —",
    room_name_placeholder: "Nom de la pièce",
    add: "Ajouter",
    add_room_help: "Choisir une zone ajoute automatiquement ses lumières/prises à la pièce.",

    seconds: "secondes",
    day_type_condition_label: "Condition de type de jour (week-end) :",
    home_away_condition_label: "Condition présent/absent :",
    status_enabled: "activée",
    status_not_configured: "non configurée",
    enable_more_conditions_help:
      "Configurez la source concernée ci-dessous (Semaine/week-end et/ou Présent/absent) pour activer plus de conditions.",
    default_transition_header: "Temps de transition par défaut par période",
    default_transition_help:
      "S'applique à toutes les lumières, sauf si un appareil a son propre temps de transition défini.",

    weekend_override_time: "Heure différente le week-end",
    weekend_override_sun: "Événement solaire différent le week-end",

    operator_above: "est supérieur à",
    operator_below: "est inférieur à",
    operator_equals: "est égal à",
    and_condition_label: "Exiger aussi une condition de capteur",

    never_before: "· jamais avant",
    min_time_title:
      "Plancher - l'heure de début calculée n'est jamais plus tôt que ceci, même si l'événement solaire l'est. 00:00 = pas de plancher.",
    min_offset: "décalage (min)",
    lx: "lx",
    value_placeholder: "valeur",

    source_schedule: "Horaire fixe",
    source_sun: "Position du soleil",
    source_illuminance: "Capteur de luminosité",
    source_boolean: "Booléen existant",
    source_sensor: "Capteur existant",

    sun_event_dawn: "Aube",
    sun_event_sunrise: "Lever du soleil",
    sun_event_noon: "Midi solaire",
    sun_event_sunset: "Coucher du soleil",
    sun_event_dusk: "Crépuscule",
    sun_event_midnight: "Minuit solaire",

    periods_header: "Périodes de la journée",
    periods_help:
      "Ordre de priorité (le premier l'emporte) - la première période avec une source activée actuellement « active » est la période actuelle. Ajoutez, supprimez, renommez ou réorganisez librement ; cochez les sources que chaque période doit utiliser - si plusieurs sont cochées, la période est active quand N'IMPORTE LAQUELLE d'entre elles le dit.",
    periods_help_weekend_yes: "Les sources horaire fixe/soleil peuvent aussi avoir une heure différente le week-end.",
    periods_help_weekend_no: "Configurez une source Semaine/week-end ci-dessous pour débloquer une dérogation week-end sur les sources horaire fixe/soleil.",
    name_placeholder: "Nom",
    add_period: "+ Ajouter une période",

    day_type_sensor_help: "Pour un simple capteur allumé/éteint (pas de texte type « week-end »), choisissez ce que « allumé » signifie :",
    day_type_sensor_inverted_label:
      "« Allumé » signifie semaine (par ex. un capteur de type jour ouvré) - non coché signifie « allumé » = week-end",
    weekend_days_help: "Quels jours comptent comme « week-end » :",
    weekday_weekend_header: "Semaine/week-end",
    option_not_used: "Non utilisé",
    option_existing_sensor: "Capteur existant",
    option_weekday_selection: "Sélection des jours",

    weekday_mon: "Lundi",
    weekday_tue: "Mardi",
    weekday_wed: "Mercredi",
    weekday_thu: "Jeudi",
    weekday_fri: "Vendredi",
    weekday_sat: "Samedi",
    weekday_sun: "Dimanche",

    home_away_header: "Présent/absent",
    option_person_entities: "Entités personne",
    add_person: "+ Ajouter",

    device_header: "Appareil",
    device_help: "Regroupe les propres capteurs de RoomFlow (période actuelle, type de jour, état de présence, booléens par période).",
    no_area_option: "— Aucune zone —",

    buttons_header: "Boutons physiques",
    buttons_help:
      "Définissez ici des déclencheurs de bouton réutilisables (par ex. un bouton Zigbee apparaissant comme une entité « event » ou « sensor ») - choisissez ensuite lequel contrôle quoi depuis chaque pièce ou appareil.",
    add_button_trigger_header: "Ajouter un déclencheur de bouton",
    new_button_entity_placeholder: "entity_id (par ex. event.kitchen_button)",
    button_trigger_name_placeholder: "Nom (par ex. Bouton cuisine 1)",
    click_type_any: "Appui quelconque",
    click_type_single: "Appui simple",
    click_type_double: "Double appui",
    click_type_long: "Appui long",
    click_type_press: "Appui (entité event.* brute, ex. Plejd)",
    click_type_release: "Relâchement (entité event.* brute, ex. Plejd)",
    click_type_short_press_timed: "Appui court (chronométré)",
    click_type_long_press_timed: "Appui long (chronométré)",
    click_type_double_press_timed: "Double appui (chronométré)",
    click_type_hold: "Maintenir",
    custom_long_press_threshold_label: "Seuil personnalisé pour appui long",
    trigger_source_entity: "Entité",
    trigger_source_event: "Événement d'appareil",
    event_profile_shelly_gen1_click: "Bouton Shelly (gen1)",
    event_match_device_id_label: "ID de l'appareil",
    event_match_channel_label: "Canal",
    event_match_help:
      "Vous ne les connaissez pas ? Allez dans Outils de développement → Events, écoutez `{event_type}`, appuyez une fois sur le bouton et copiez les valeurs affichées.",
    copy_trigger_button: "Copier",
    import_trigger_button: "Coller un déclencheur",
    room_buttons_header: "Boutons de la pièce",
    device_buttons_header: "Boutons",
    no_button_triggers_hint: "Aucun déclencheur de bouton pour l'instant - ajoutez-en un dans l'onglet Boutons d'abord.",
    choose_button_trigger_option: "Choisir un déclencheur de bouton…",
    button_trigger_missing: "(déclencheur manquant)",
    device_action_toggle: "Basculer",
    device_action_off: "Éteindre",
    action_toggle: "Basculer allumé/éteint",
    action_off: "Éteindre la pièce",
    action_apply_now: "Exécuter le comportement programmé maintenant",
    action_force_period: "Forcer une période spécifique",

    motion_sensors_help:
      "Créez ici, une seule fois, des définitions de détecteur de mouvement nommées et réutilisables, puis choisissez, pour chaque appareil (par période) dans son propre mode de contrôle, à laquelle il s'abonne - pas un interrupteur pour toute la pièce, donc deux appareils dans la même pièce peuvent réagir à des capteurs différents, et deux pièces peuvent en partager un.",
    add_motion_sensor_header: "Ajouter un détecteur de mouvement",
    motion_sensor_name_placeholder: "Nom (ex. Miroir de la salle de bain)",
    no_motion_sensors_hint: "Aucun détecteur de mouvement pour l'instant - ajoutez-en un dans l'onglet Détecteurs de mouvement d'abord.",
    motion_sensor_which_label: "Quel détecteur de mouvement :",
    choose_motion_sensor_option: "Choisir un détecteur de mouvement…",
    motion_sensor_value_above: "Valeur du capteur supérieure à",
    motion_label: "Mouvement",
    motion_or_logic_help: "Ceci est considéré « actif » si N'IMPORTE QUELLE condition ci-dessous est actuellement vraie (logique OU).",
    add_motion_sensor: "+ Capteur de mouvement",
    add_threshold: "+ Seuil (par ex. humidité)",
    turn_off_after: "Éteindre après",
    turn_off_after_suffix: "minutes sans qu'aucune condition ne soit vraie (par défaut pour les appareils ci-dessous sans réglage propre)",
    dim_warning_label: "Tamiser comme avertissement avant extinction",
    dim_to: "Tamiser à",
    brightness_for: "de luminosité pendant",
    minutes_before_off: "minutes avant extinction - un mouvement pendant cette fenêtre restaure la pleine luminosité à la place.",

    condition_is: "est",
    custom_conditions_header: "Conditions personnalisées",
    custom_conditions_help:
      "Dérogations propres à la pièce, vérifiées par ordre de priorité (le premier l'emporte) - au-dessus de absence/week-end/par défaut. Chaque condition obtient sa propre variante de comportement matin/journée/après-midi/soir/nuit par appareil ci-dessous, exactement comme week-end/absence.",
    add_condition: "+ Ajouter une condition",

    test_now: "Tester maintenant",
    remove_room: "Supprimer la pièce",
    duplicate_room: "Dupliquer",
    duplicate_room_prompt: "Nom de la nouvelle pièce",
    assign_entity_hint: "Cet appareil a été copié depuis une autre pièce - choisissez quelle entité réelle il doit contrôler :",
    assign_entity_placeholder: "Choisir une entité...",
    assign_entity_button: "Assigner",
    assign_entity_unassigned_label: "(pas encore assigné)",
    add_device_option: "+ Ajouter un appareil…",

    control_mode_label: "Contrôlé par",
    control_mode_schedule: "Horaire",
    control_mode_motion: "Détecteur de mouvement",
    control_mode_button: "Bouton / manuel uniquement",
    motion_turns_on: "S'allume avec le mouvement",
    motion_turns_off: "S'éteint avec le mouvement",
    away_default_label: "Comportement d'absence par défaut",
    away_default_help:
      "S'applique à toutes les périodes en cas d'absence, sauf si une période ci-dessus a son propre réglage d'absence activé",
    custom_setting_for: "Réglage personnalisé pour {label}",
    on_label: "Allumé",
    brightness_label: "Luminosité :",
    color_temp_label: "Temp. de couleur (K) :",

    variant_default: "Par défaut",
    variant_weekend: "Week-end",
    variant_away: "Absence",
    condition_fallback_name: "Condition",

    transition_time_label: "Temps de transition (s) — par défaut {s}s :",
    device_off_after: "Éteint après",
    device_off_after_suffix: "minutes (vide = valeur par défaut de la pièce)",

    status_unavailable: "· indisponible",
    status_on: "· actuellement : allumé",
    status_on_pct: "· actuellement : allumé ({pct}%)",
    status_off: "· actuellement : éteint",
    motion_timer_dim: "S'atténue dans {time}",
    motion_timer_off: "S'éteint dans {time}",
    status_active: "Actif",
    status_away: "Absent",
    status_weekend: "Week-end",
    create_helper_title: "Créer un nouvel assistant pour ça",

    applying: "Application…",
    done: "Terminé !",

    new_condition_name: "Nouvelle condition",
    new_period_name: "Nouvelle période",
    period_fallback_name: "Période",

    loading: "Chargement…",
  },

  nl: {
    force_period_header: "Periode forceren",
    force_period_help: "Houdt het schema in de gekozen periode tot de eigen voorwaarden naar een andere periode gaan (of het huis leeg raakt). Alle apparaten worden direct opnieuw toegepast, ook handmatig gewijzigde; bewegingsgestuurde apparaten blijven beweging volgen.",
    force_period_button: "Forceren",
    force_period_clear: "Vrijgeven",
    force_period_active: "Geforceerd: {period}",
    backup_header: "Back-up",
    backup_help: "Download de hele RoomFlow-configuratie als JSON-bestand, of zet er een terug. Importeren vervangt de huidige configuratie volledig.",
    backup_export: "Configuratie exporteren",
    backup_import: "Configuratie importeren",
    backup_import_confirm: "De hele RoomFlow-configuratie vervangen door \"{file}\" ({rooms} kamers)? De huidige wordt overschreven - exporteer die eerst als je hem misschien terug wilt.",
    backup_import_invalid: "Dit bestand is geen RoomFlow-configuratie-export.",
    backup_import_done: "Configuratie geïmporteerd.",
    backup_import_failed: "Importeren mislukt: {error}",
    tab_add_room: "+ Kamer",
    tab_buttons: "Knoppen",
    tab_motion_sensors: "Bewegingssensoren",
    tab_settings: "Instellingen",
    test_all: "Alles testen",

    add_room_header: "Kamer toevoegen",
    custom_name_option: "— Eigen naam —",
    room_name_placeholder: "Kamernaam",
    add: "Toevoegen",
    add_room_help: "Het kiezen van een gebied voegt automatisch de bijbehorende lampen/stopcontacten toe aan de kamer.",

    seconds: "seconden",
    day_type_condition_label: "Dagtype-voorwaarde (weekend):",
    home_away_condition_label: "Thuis/afwezig-voorwaarde:",
    status_enabled: "ingeschakeld",
    status_not_configured: "niet geconfigureerd",
    enable_more_conditions_help:
      "Stel de relevante bron hieronder in (Doordeweeks/weekend en/of Thuis/afwezig) om meer voorwaarden in te schakelen.",
    default_transition_header: "Standaard overgangstijd per periode",
    default_transition_help:
      "Geldt voor elke lamp, tenzij een specifiek apparaat een eigen overgangstijd heeft ingesteld.",

    weekend_override_time: "Andere tijd in het weekend",
    weekend_override_sun: "Andere zonnegebeurtenis in het weekend",

    operator_above: "is hoger dan",
    operator_below: "is lager dan",
    operator_equals: "is gelijk aan",
    and_condition_label: "Ook een sensorvoorwaarde vereisen",

    never_before: "· nooit voor",
    min_time_title:
      "Bodemwaarde - de berekende starttijd is nooit eerder dan dit, zelfs als de zonnegebeurtenis dat wel is. 00:00 = geen bodemwaarde.",
    min_offset: "min. verschuiving",
    lx: "lx",
    value_placeholder: "waarde",

    source_schedule: "Schema",
    source_sun: "Zonpositie",
    source_illuminance: "Lichtsterktesensor",
    source_boolean: "Bestaande boolean",
    source_sensor: "Bestaande sensor",

    sun_event_dawn: "Dageraad",
    sun_event_sunrise: "Zonsopgang",
    sun_event_noon: "Zonnemiddag",
    sun_event_sunset: "Zonsondergang",
    sun_event_dusk: "Schemering",
    sun_event_midnight: "Zonnemiddernacht",

    periods_header: "Tijdstip-van-de-dag-periodes",
    periods_help:
      'Prioriteitsvolgorde (bovenaan wint) - de eerste periode met een ingeschakelde bron die op dit moment "actief" is, is de huidige periode. Voeg vrij toe, verwijder, hernoem of herschik; vink aan welke bronnen elke periode moet gebruiken - als er meer dan één is aangevinkt, is de periode actief wanneer OM HET EVEN WELKE daarvan dat aangeeft.',
    periods_help_weekend_yes: "Schema-/zonbronnen kunnen ook een afwijkende tijd hebben in het weekend.",
    periods_help_weekend_no: "Stel hieronder een Doordeweeks/weekend-bron in om een weekendoverride voor schema-/zonbronnen te ontgrendelen.",
    name_placeholder: "Naam",
    add_period: "+ Periode toevoegen",

    day_type_sensor_help: 'Voor een gewone aan/uit-sensor (geen "weekend"-achtige tekst), kies wat "aan" betekent:',
    day_type_sensor_inverted_label:
      '"Aan" betekent doordeweeks (bijv. een werkdag-achtige sensor) - niet aangevinkt betekent "aan" = weekend',
    weekend_days_help: 'Welke dagen tellen als "weekend":',
    weekday_weekend_header: "Doordeweeks/weekend",
    option_not_used: "Niet gebruikt",
    option_existing_sensor: "Bestaande sensor",
    option_weekday_selection: "Weekdagselectie",

    weekday_mon: "Maandag",
    weekday_tue: "Dinsdag",
    weekday_wed: "Woensdag",
    weekday_thu: "Donderdag",
    weekday_fri: "Vrijdag",
    weekday_sat: "Zaterdag",
    weekday_sun: "Zondag",

    home_away_header: "Thuis/afwezig",
    option_person_entities: "Persoon-entiteiten",
    add_person: "+ Toevoegen",

    device_header: "Apparaat",
    device_help: "Groepeert RoomFlows eigen sensoren (huidige periode, dagtype, thuisstatus, periodeboolean).",
    no_area_option: "— Geen gebied —",

    buttons_header: "Fysieke knoppen",
    buttons_help:
      'Definieer hier herbruikbare knoptriggers (bijv. een Zigbee-knop die verschijnt als een "event"- of "sensor"-entiteit) - kies daarna per kamer of apparaat welke wat bestuurt.',
    add_button_trigger_header: "Knoptrigger toevoegen",
    new_button_entity_placeholder: "entity_id (bijv. event.kitchen_button)",
    button_trigger_name_placeholder: "Naam (bijv. Keukenknop 1)",
    click_type_any: "Elke druk",
    click_type_single: "Enkele druk",
    click_type_double: "Dubbele druk",
    click_type_long: "Lange druk",
    click_type_press: "Indrukken (ruwe event.*-entiteit, bijv. Plejd)",
    click_type_release: "Loslaten (ruwe event.*-entiteit, bijv. Plejd)",
    click_type_short_press_timed: "Korte druk (getimed)",
    click_type_long_press_timed: "Lange druk (getimed)",
    click_type_double_press_timed: "Dubbele druk (getimed)",
    click_type_hold: "Ingedrukt houden",
    custom_long_press_threshold_label: "Aangepaste drempel voor lange druk",
    trigger_source_entity: "Entiteit",
    trigger_source_event: "Apparaatgebeurtenis",
    event_profile_shelly_gen1_click: "Shelly (gen1) knop",
    event_match_device_id_label: "Apparaat-ID",
    event_match_channel_label: "Kanaal",
    event_match_help:
      "Weet je deze niet? Ga naar Ontwikkelaarstools → Events, luister naar `{event_type}`, druk één keer op de knop en kopieer de getoonde waarden.",
    copy_trigger_button: "Kopiëren",
    import_trigger_button: "Trigger plakken",
    room_buttons_header: "Kamerknoppen",
    device_buttons_header: "Knoppen",
    no_button_triggers_hint: "Nog geen knoptriggers - voeg er eerst een toe op het tabblad Knoppen.",
    choose_button_trigger_option: "Kies knoptrigger…",
    button_trigger_missing: "(trigger ontbreekt)",
    device_action_toggle: "Omschakelen",
    device_action_off: "Uitschakelen",
    action_toggle: "Aan/uit omschakelen",
    action_off: "Kamer uitschakelen",
    action_apply_now: "Gepland gedrag nu uitvoeren",
    action_force_period: "Specifieke periode forceren",

    motion_sensors_help:
      "Bouw hier eenmalig benoemde, herbruikbare bewegingssensor-definities, en kies daarna per apparaat (per periode) in diens eigen besturingsmodus op welke het zich abonneert - geen schakelaar voor de hele kamer, dus twee apparaten in dezelfde kamer kunnen op verschillende sensoren reageren, en twee kamers kunnen er één delen.",
    add_motion_sensor_header: "Bewegingssensor toevoegen",
    motion_sensor_name_placeholder: "Naam (bijv. Badkamerspiegel)",
    no_motion_sensors_hint: "Nog geen bewegingssensoren - voeg er eerst een toe op het tabblad Bewegingssensoren.",
    motion_sensor_which_label: "Welke bewegingssensor:",
    choose_motion_sensor_option: "Kies bewegingssensor…",
    motion_sensor_value_above: "Sensorwaarde boven",
    motion_label: "Beweging",
    motion_or_logic_help: 'Dit wordt als "actief" beschouwd als OM HET EVEN WELKE voorwaarde hieronder op dit moment waar is (OF-logica).',
    add_motion_sensor: "+ Bewegingssensor",
    add_threshold: "+ Drempelwaarde (bijv. vochtigheid)",
    turn_off_after: "Uitschakelen na",
    turn_off_after_suffix: "minuten zonder dat een voorwaarde waar is (standaard voor apparaten hieronder zonder eigen instelling)",
    dim_warning_label: "Dimmen als waarschuwing vóór uitschakelen",
    dim_to: "Dimmen naar",
    brightness_for: "helderheid gedurende",
    minutes_before_off: "minuten vóór uitschakelen - beweging tijdens dat venster herstelt in plaats daarvan volledige helderheid.",

    condition_is: "is",
    custom_conditions_header: "Aangepaste voorwaarden",
    custom_conditions_help:
      "Kamerspecifieke overrides, gecontroleerd op volgorde van prioriteit (bovenaan wint) - boven afwezig/weekend/standaard. Elke voorwaarde krijgt zijn eigen ochtend/dag/middag/avond/nacht-gedragsvariant per apparaat hieronder, net als weekend/afwezig.",
    add_condition: "+ Voorwaarde toevoegen",

    test_now: "Nu testen",
    remove_room: "Kamer verwijderen",
    duplicate_room: "Dupliceren",
    duplicate_room_prompt: "Naam voor de nieuwe kamer",
    assign_entity_hint: "Dit apparaat is gekopieerd uit een andere kamer - kies welke echte entiteit het moet aansturen:",
    assign_entity_placeholder: "Kies een entiteit...",
    assign_entity_button: "Toewijzen",
    assign_entity_unassigned_label: "(nog niet toegewezen)",
    add_device_option: "+ Apparaat toevoegen…",

    control_mode_label: "Bestuurd door",
    control_mode_schedule: "Schema",
    control_mode_motion: "Bewegingssensor",
    control_mode_button: "Knop/handmatige modus",
    motion_turns_on: "Gaat aan bij beweging",
    motion_turns_off: "Gaat uit bij beweging",
    away_default_label: "Standaard afwezigheidsgedrag",
    away_default_help:
      "Geldt voor elke periode tijdens afwezigheid, tenzij een periode hierboven een eigen afwezigheidsinstelling heeft geactiveerd",
    custom_setting_for: "Aangepaste instelling voor {label}",
    on_label: "Aan",
    brightness_label: "Helderheid:",
    color_temp_label: "Kleurtemp. (K):",

    variant_default: "Standaard",
    variant_weekend: "Weekend",
    variant_away: "Afwezig",
    condition_fallback_name: "Voorwaarde",

    transition_time_label: "Overgangstijd (sec) — standaard is {s}s:",
    device_off_after: "Uit na",
    device_off_after_suffix: "minuten (leeg = kamerstandaard)",

    status_unavailable: "· niet beschikbaar",
    status_on: "· nu: aan",
    status_on_pct: "· nu: aan ({pct}%)",
    status_off: "· nu: uit",
    motion_timer_dim: "Dimt over {time}",
    motion_timer_off: "Gaat over {time} uit",
    status_active: "Actief",
    status_away: "Afwezig",
    status_weekend: "Weekend",
    create_helper_title: "Nieuwe helper hiervoor maken",

    applying: "Bezig met toepassen…",
    done: "Klaar!",

    new_condition_name: "Nieuwe voorwaarde",
    new_period_name: "Nieuwe periode",
    period_fallback_name: "Periode",

    loading: "Bezig met laden…",
  },
};

function t(lang, key, vars) {
  let str = (STRINGS[lang] && STRINGS[lang][key]) ?? STRINGS.en[key] ?? key;
  if (vars) {
    Object.keys(vars).forEach((k) => {
      str = str.replace(new RegExp(`\\{${k}\\}`, "g"), vars[k]);
    });
  }
  return str;
}

function detectLang(hass) {
  const code = ((hass && hass.language) || "en").slice(0, 2).toLowerCase();
  return STRINGS[code] ? code : "en";
}

// ---------- icons ----------
// Small icon() helper renders a native <ha-icon>, themed automatically by
// Home Assistant (color/size via CSS custom properties in RF_STYLES below)
// - no separate icon assets or sprite sheets needed.
function icon(name, extraStyle, className) {
  return `<ha-icon icon="${name}" class="${className || ""}" style="${extraStyle || ""}"></ha-icon>`;
}

// ---------- native HA form components, with a plain-HTML fallback ----------
// ha-icon is always part of Home Assistant's core frontend bundle, but
// ha-textfield/ha-switch are only pulled in by more specialized panels
// (e.g. settings dialogs, config flows) and aren't guaranteed to be
// registered as custom elements yet just because the frontend is running -
// depends on what else the user has opened in that browser session. An
// unregistered custom element renders as an empty, non-interactive box (no
// value shown, nothing happens on click) - not an error, just silently
// broken. customElements.get() is a reliable, synchronous way to check
// "is this actually going to work" before using it, so every field falls
// back to a plain native element instead of risking that silent failure.
function textField(attrsHtml) {
  return typeof customElements !== "undefined" && customElements.get("ha-textfield")
    ? `<ha-textfield ${attrsHtml}></ha-textfield>`
    : `<input ${attrsHtml} />`;
}
// Brightness 0-255 as a whole percentage, as HA itself shows it.
function pct(brightness) {
  return Math.round(((brightness ?? 255) / 255) * 100);
}
function switchEl(attrsHtml) {
  return typeof customElements !== "undefined" && customElements.get("ha-switch")
    ? `<ha-switch ${attrsHtml}></ha-switch>`
    : `<input type="checkbox" ${attrsHtml} />`;
}

const PERIOD_ICONS = {
  morning: "mdi:weather-sunset-up",
  day: "mdi:white-balance-sunny",
  afternoon: "mdi:weather-sunny",
  evening: "mdi:weather-sunset-down",
  night: "mdi:weather-night",
};
const DEFAULT_PERIOD_ICON = "mdi:clock-outline";
function periodIcon(periodId) {
  return PERIOD_ICONS[periodId] || DEFAULT_PERIOD_ICON;
}

function deviceIcon(device) {
  if (device.type === "outlet") return "mdi:power-plug-outline";
  if (!device.supports_color_temp && !device.supports_brightness) return "mdi:lightbulb-outline";
  return "mdi:lightbulb-on-outline";
}

const VARIANT_ICONS = {
  default: "mdi:calendar-check-outline",
  weekend: "mdi:calendar-weekend-outline",
  away: "mdi:home-export-outline",
  condition: "mdi:tune-variant",
  season: "mdi:calendar-star",
};

const CONDITION_TYPE_ICONS = {
  time: "mdi:clock-time-eight-outline",
  sun: "mdi:weather-sunny",
  numeric: "mdi:thermometer-lines",
  state: "mdi:toggle-switch-outline",
  day_type: "mdi:calendar-weekend-outline",
  home: "mdi:home-export-outline",
};

// One shared stylesheet, injected once per render into the card's own
// light-DOM innerHTML (RoomFlowCard has no shadow root) - re-parsing a
// <style> tag on every render is cheap and keeps every rule scoped under
// .rf-root so it can never leak into the surrounding dashboard.
const RF_STYLES = `
<style>
  .rf-root { font-size: 0.95em; }
  .rf-root ha-icon { --mdc-icon-size: 20px; color: var(--secondary-text-color); }

  .rf-btn {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--primary-color); color: var(--text-primary-color, #fff);
    border: none; border-radius: 8px; padding: 7px 14px; cursor: pointer;
    font-size: 0.9em; font-family: inherit; white-space: nowrap;
  }
  .rf-btn ha-icon { color: inherit; --mdc-icon-size: 18px; }
  .rf-btn.rf-btn-flat {
    background: none; color: var(--primary-color); padding: 7px 10px;
  }
  .rf-btn.rf-btn-danger { background: none; color: var(--error-color, #db4437); padding: 7px 10px; }
  .rf-btn:disabled { opacity: 0.4; cursor: default; }

  .rf-icon-btn {
    display: inline-flex; align-items: center; justify-content: center;
    background: none; border: none; cursor: pointer; border-radius: 50%;
    width: 32px; height: 32px; color: var(--secondary-text-color);
  }
  .rf-icon-btn:hover { background: var(--divider-color); }
  .rf-icon-btn:disabled { opacity: 0.3; cursor: default; background: none; }
  .rf-icon-btn ha-icon { --mdc-icon-size: 18px; }
  .rf-icon-btn.rf-danger:hover { color: var(--error-color, #db4437); }

  .rf-card {
    background: var(--secondary-background-color); border-radius: 12px;
    padding: 12px; margin-bottom: 12px;
  }
  .rf-card-title {
    display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 4px;
  }
  .rf-help { opacity: 0.7; font-size: 0.85em; margin-top: 4px; }

  .rf-section { margin-top: 22px; }
  .rf-section-title { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 1.05em; }

  .rf-room-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .rf-room-header h2 { display: flex; align-items: center; gap: 8px; font-size: 1.15em; margin: 0; font-weight: 600; }

  .rf-chip-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .rf-chip {
    display: flex; align-items: center; gap: 4px;
    padding: 5px 12px; border-radius: 999px; cursor: pointer;
    background: var(--card-background-color); border: 1px solid var(--divider-color);
    font-size: 0.85em; color: var(--primary-text-color); font-family: inherit;
  }
  .rf-chip ha-icon { --mdc-icon-size: 16px; }
  .rf-chip.active { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  .rf-chip.active ha-icon { color: inherit; }

  .rf-device {
    background: var(--card-background-color); border: 1px solid var(--divider-color);
    border-radius: 12px; margin-bottom: 10px; overflow: hidden;
  }
  .rf-device-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 12px; cursor: pointer;
  }
  .rf-device-header .rf-caret { --mdc-icon-size: 20px; opacity: 0.5; flex: none; }
  .rf-device.rf-open .rf-device-header { border-bottom: 1px solid var(--divider-color); }
  .rf-device-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .rf-device-name .rf-device-icon { --mdc-icon-size: 22px; color: var(--state-icon-active-color, var(--paper-item-icon-active-color, #fdd835)); flex: none; }
  .rf-device-name .rf-device-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rf-device-name small { opacity: 0.65; margin-left: 4px; }
  .rf-device-body { padding: 10px 12px; }

  .rf-badge {
    font-size: 0.72em; padding: 2px 9px; border-radius: 999px; white-space: nowrap;
    background: var(--divider-color); color: var(--primary-text-color); margin-left: 8px;
  }
  .rf-badge.rf-on { background: #4caf5026; color: #2e7d32; }
  .rf-badge.rf-off { background: var(--divider-color); color: var(--secondary-text-color); }

  .rf-status-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 0; border-bottom: 1px solid var(--divider-color); flex-wrap: wrap;
  }
  .rf-status-row:last-child { border-bottom: none; }
  .rf-status-icon-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .rf-status-room-group { padding-left: 20px; }
  .rf-status-icon {
    --mdc-icon-size: 20px;
    display: flex; align-items: center; justify-content: center;
    width: 34px; height: 34px; border-radius: 999px; flex: none;
    background: var(--divider-color); color: var(--secondary-text-color);
  }
  .rf-status-icon.rf-on { background: #4caf5026; color: #2e7d32; }
  .rf-status-icon.rf-off { background: var(--divider-color); color: var(--secondary-text-color); }
  .rf-status-chip {
    display: flex; align-items: center; gap: 4px;
    padding: 0 10px; height: 34px; border-radius: 999px; flex: none;
    background: var(--divider-color); color: var(--secondary-text-color);
    font-size: 0.85em; white-space: nowrap;
  }
  .rf-status-chip ha-icon { --mdc-icon-size: 18px; }
  .rf-status-chip.rf-on { background: #2196f326; color: #1565c0; }

  .rf-field-error { outline: 2px solid var(--error-color, #db4437); border-radius: 4px; }

  .rf-log-list { display: flex; flex-direction: column; max-height: 320px; overflow-y: auto; }
  .rf-log-row {
    display: flex; align-items: center; gap: 8px; padding: 6px 0;
    border-bottom: 1px solid var(--divider-color); font-size: 0.88em; flex-wrap: wrap;
  }
  .rf-log-row:last-child { border-bottom: none; }
  .rf-log-time { opacity: 0.6; flex: none; font-variant-numeric: tabular-nums; }
  .rf-log-floor-header {
    display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 0.9em;
    opacity: 0.75; margin: 12px 0 4px; text-transform: uppercase; letter-spacing: 0.02em;
  }
  .rf-log-floor-header:first-child { margin-top: 0; }

  .rf-variant {
    border-radius: 8px; padding: 8px 10px; margin-top: 8px;
    border-left: 3px solid var(--divider-color); background: var(--secondary-background-color);
  }
  .rf-variant.rf-disabled { opacity: 0.55; }
  .rf-variant-default { border-left-color: var(--primary-color); }
  .rf-variant-weekend { border-left-color: #8e6fce; }
  .rf-variant-away { border-left-color: #ff8a50; }
  .rf-variant-condition { border-left-color: #26a69a; }
  .rf-variant-season { border-left-color: #ab47bc; }
  .rf-variant-title { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 0.92em; }
  .rf-variant-title ha-icon { --mdc-icon-size: 17px; }

  .rf-condition-group {
    margin-top: 6px;
    padding: 8px;
    border: 1px solid var(--divider-color);
    border-radius: 8px;
  }
  .rf-or-divider {
    text-align: center;
    font-size: 0.8em;
    font-weight: 600;
    opacity: 0.6;
    margin: 4px 0;
    text-transform: uppercase;
  }

  .rf-slider-row { margin-top: 6px; }
  .rf-slider-row input[type="range"] { width: 100%; accent-color: var(--primary-color); }

  .rf-root ha-textfield { --mdc-typography-subtitle1-font-size: 0.92em; }
  .rf-root ha-switch { flex: none; vertical-align: middle; }

  .rf-empty { opacity: 0.65; font-size: 0.9em; padding: 8px 0; }

  /* ---------- App shell (v0.0.73 redesign) ---------- */
  :host, roomflow-card { display: block; }
  .rf-app {
    display: flex; flex-direction: column; min-height: 100vh;
    background: var(--primary-background-color); color: var(--primary-text-color);
  }
  .rf-app.rf-in-card { min-height: 0; background: none; }
  .rf-toolbar {
    position: sticky; top: 0; z-index: 4;
    display: flex; align-items: center; gap: 4px; height: 56px; padding: 0 8px 0 4px;
    background: var(--app-header-background-color, var(--primary-color));
    color: var(--app-header-text-color, var(--text-primary-color, #fff));
    border-bottom: var(--app-header-border-bottom, none);
    box-sizing: border-box;
  }
  .rf-toolbar ha-menu-button { color: inherit; }
  .rf-toolbar-title { flex: 1; font-size: 20px; font-weight: 400; margin-left: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .rf-toolbar .rf-btn { background: rgba(255, 255, 255, 0.16); color: inherit; }
  .rf-toolbar ha-icon { color: inherit; }
  .rf-in-card .rf-toolbar { position: static; background: none; color: var(--primary-text-color); border-bottom: 1px solid var(--divider-color); }
  .rf-in-card .rf-toolbar .rf-btn { background: var(--primary-color); color: var(--text-primary-color, #fff); }

  .rf-layout { display: flex; flex: 1; min-height: 0; min-width: 0; }
  .rf-layout > * { min-width: 0; }
  .rf-app { max-width: 100%; overflow-x: clip; }
  .rf-nav {
    flex: none; width: 232px; box-sizing: border-box; padding: 12px 8px;
    border-right: 1px solid var(--divider-color); background: var(--card-background-color);
    position: sticky; top: 56px; align-self: flex-start; max-height: calc(100vh - 56px); overflow-y: auto;
  }
  .rf-nav-heading {
    font-size: 0.75em; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase;
    color: var(--secondary-text-color); padding: 14px 12px 6px;
  }
  .rf-nav-heading:first-child { padding-top: 4px; }
  .rf-nav-item {
    display: flex; align-items: center; gap: 12px; width: 100%; box-sizing: border-box;
    padding: 9px 12px; border: none; border-radius: 10px; background: none; cursor: pointer;
    font: inherit; font-size: 0.95em; color: var(--primary-text-color); text-align: left;
  }
  .rf-nav-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rf-nav-item:hover { background: var(--secondary-background-color); }
  .rf-nav-item.active {
    background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.14); color: var(--primary-color); font-weight: 600;
  }
  .rf-nav-item.active ha-icon { color: var(--primary-color); }
  .rf-nav-item.rf-nav-add { color: var(--primary-color); }
  .rf-nav-item.rf-nav-add ha-icon { color: var(--primary-color); }
  .rf-main { flex: 1; min-width: 0; padding: 20px 24px 40px; box-sizing: border-box; }
  .rf-main-inner { max-width: 960px; margin: 0 auto; }

  @media (max-width: 870px) {
    .rf-layout { flex-direction: column; }
    .rf-nav {
      width: auto; max-width: 100%; max-height: none; position: static; align-self: stretch;
      display: flex; gap: 6px; overflow-x: auto; overscroll-behavior-x: contain; touch-action: pan-x pan-y;
      -webkit-overflow-scrolling: touch; scrollbar-width: thin;
      padding: 8px; border-right: none; border-bottom: 1px solid var(--divider-color);
    }
    .rf-nav-heading { display: none; }
    .rf-nav-item { width: auto; flex: none; padding: 7px 12px; border: 1px solid var(--divider-color); border-radius: 999px; }
    .rf-main { padding: 14px 12px 32px; }
    .rf-device-header .rf-badge { display: none; }
    .rf-page-title h2 { font-size: 1.25em; }
    .rf-toolbar-title { font-size: 18px; margin-left: 4px; }
  }

  /* Form controls: native inputs/selects styled to sit alongside HA's own */
  .rf-root select,
  .rf-root input:not([type="range"]):not([type="checkbox"]):not([type="radio"]) {
    font: inherit; font-size: 0.92em; color: var(--primary-text-color);
    background: var(--card-background-color); border: 1px solid var(--divider-color);
    border-radius: 8px; padding: 7px 9px; box-sizing: border-box; min-height: 36px;
  }
  .rf-root select:focus, .rf-root input:focus { outline: 2px solid rgba(var(--rgb-primary-color, 3, 169, 244), 0.4); outline-offset: 0; border-color: var(--primary-color); }

  /* Page header */
  .rf-page-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
  .rf-page-title { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .rf-page-title h2 { margin: 0; font-size: 1.5em; font-weight: 400; }
  .rf-page-title .rf-page-icon {
    --mdc-icon-size: 26px; display: flex; align-items: center; justify-content: center; flex: none;
    width: 44px; height: 44px; border-radius: 12px;
    background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.12); color: var(--primary-color);
  }
  .rf-page-title .rf-page-icon ha-icon { color: var(--primary-color); --mdc-icon-size: 26px; }
  .rf-page-sub { font-size: 0.85em; color: var(--secondary-text-color); margin-top: 2px; }
  .rf-page-actions { display: flex; align-items: center; gap: 4px; }

  /* Collapsible sections */
  .rf-block {
    background: var(--card-background-color); border: 1px solid var(--divider-color);
    border-radius: 14px; margin-bottom: 14px; overflow: hidden;
  }
  .rf-block-head {
    display: flex; align-items: center; gap: 10px; padding: 14px 16px; cursor: pointer; user-select: none;
  }
  .rf-block-head .rf-block-title { flex: 1; font-weight: 600; }
  .rf-block-head .rf-count {
    font-size: 0.78em; padding: 1px 8px; border-radius: 999px;
    background: var(--secondary-background-color); color: var(--secondary-text-color);
  }
  .rf-block-head .rf-caret { opacity: 0.5; }
  .rf-block-body { padding: 0 16px 16px; }
  .rf-block-body > .rf-help:first-child { margin-top: 0; margin-bottom: 8px; }
  .rf-block .rf-card { background: var(--secondary-background-color); }

  /* Period picker */
  .rf-period-bar {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px;
  }
  .rf-period-bar-label { font-size: 0.85em; color: var(--secondary-text-color); }
  .rf-segment {
    display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 3px;
    background: var(--secondary-background-color); border-radius: 12px;
  }
  .rf-segment button, .rf-segment label {
    display: inline-flex; align-items: center; gap: 6px; border: none; background: none; cursor: pointer;
    font: inherit; font-size: 0.88em; padding: 6px 12px; border-radius: 9px; color: var(--secondary-text-color);
  }
  .rf-segment ha-icon { --mdc-icon-size: 17px; }
  .rf-segment .active, .rf-segment label.active {
    background: var(--card-background-color); color: var(--primary-text-color); font-weight: 600;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
  }
  .rf-segment .active ha-icon { color: var(--primary-color); }
  .rf-segment input[type="radio"] { position: absolute; opacity: 0; width: 0; height: 0; pointer-events: none; }

  /* Device cards */
  .rf-device { border-radius: 14px; }
  .rf-device-header { padding: 12px 14px; gap: 10px; }
  .rf-device-main { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1; }
  .rf-device-avatar {
    display: flex; align-items: center; justify-content: center; flex: none;
    width: 38px; height: 38px; border-radius: 50%; background: var(--secondary-background-color);
  }
  .rf-device-avatar.rf-on { background: rgba(255, 193, 7, 0.18); }
  .rf-device-avatar.rf-on ha-icon { color: #f9a825; }
  .rf-device-titles { min-width: 0; flex: 1; }
  .rf-device-titles .rf-device-text { font-weight: 500; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rf-device-summary { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 0.82em; color: var(--secondary-text-color); margin-top: 2px; }
  .rf-device-summary ha-icon { --mdc-icon-size: 15px; }
  .rf-tag {
    display: inline-flex; align-items: center; gap: 3px; padding: 1px 8px; border-radius: 999px;
    font-size: 0.92em; background: var(--secondary-background-color); color: var(--secondary-text-color); white-space: nowrap;
  }
  .rf-tag ha-icon { --mdc-icon-size: 13px; }
  .rf-tag-weekend { background: #8e6fce22; color: #7c5cbf; }
  .rf-tag-away { background: #ff8a5022; color: #e0662f; }
  .rf-tag-condition { background: #26a69a22; color: #1b8a7f; }
  .rf-tag-season { background: #ab47bc22; color: #9234a8; }
  .rf-device-body { padding: 14px; display: flex; flex-direction: column; gap: 14px; }
  .rf-sub-title {
    display: flex; align-items: center; gap: 8px; font-size: 0.78em; font-weight: 600;
    letter-spacing: 0.05em; text-transform: uppercase; color: var(--secondary-text-color); margin-bottom: 6px;
  }
  .rf-device-body .rf-variant { margin-top: 0; }
  .rf-variant + .rf-variant { margin-top: 8px; }
  .rf-variant { border-radius: 10px; padding: 10px 12px; }
  .rf-variant-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .rf-variant-controls { display: grid; grid-template-columns: auto 1fr 1fr; align-items: center; gap: 8px 16px; margin-top: 8px; }
  .rf-variant-controls .rf-slider-row { margin-top: 0; display: flex; align-items: center; gap: 8px; font-size: 0.85em; }
  .rf-variant-controls .rf-slider-row input[type="range"] { flex: 1; min-width: 80px; }
  .rf-variant-controls .rf-slider-val { min-width: 48px; text-align: right; font-variant-numeric: tabular-nums; color: var(--secondary-text-color); }
  @media (max-width: 600px) { .rf-variant-controls { grid-template-columns: 1fr; } }
  .rf-add-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .rf-add-chip {
    display: inline-flex; align-items: center; gap: 4px; cursor: pointer; font: inherit; font-size: 0.85em;
    padding: 5px 12px; border-radius: 999px; border: 1px dashed var(--divider-color);
    background: none; color: var(--primary-text-color);
  }
  .rf-add-chip:hover { border-color: var(--primary-color); color: var(--primary-color); }
  .rf-add-chip ha-icon { --mdc-icon-size: 15px; }
  .rf-more { border-top: 1px solid var(--divider-color); padding-top: 10px; }
  .rf-more > summary { cursor: pointer; font-size: 0.9em; color: var(--primary-color); list-style: none; display: flex; align-items: center; gap: 6px; }
  .rf-more > summary::-webkit-details-marker { display: none; }
  .rf-more[open] > summary { margin-bottom: 10px; }

  /* Settings sections read as cards like everything else */
  .rf-main .rf-section {
    background: var(--card-background-color); border: 1px solid var(--divider-color);
    border-radius: 14px; padding: 14px 16px; margin: 0 0 14px;
  }
  .rf-main .rf-section-title { margin-bottom: 4px; }
  .rf-main > .rf-main-inner > .rf-card, .rf-main .rf-card {
    background: var(--card-background-color); border: 1px solid var(--divider-color); border-radius: 14px; padding: 14px 16px;
  }
  .rf-main .rf-block .rf-card, .rf-main .rf-device .rf-card { background: var(--secondary-background-color); border: none; }

  /* Condition cards */
  .rf-cond {
    border: 1px solid var(--divider-color); border-radius: 12px; padding: 10px 12px; margin-top: 8px;
    background: var(--card-background-color);
  }
  .rf-cond-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .rf-cond-line + .rf-cond-line { margin-top: 8px; }
  .rf-cond-name { flex: 1 1 140px; min-width: 120px; }
  .rf-cond-entity { flex: 2 1 200px; min-width: 160px; }
  .rf-cond-label { font-size: 0.85em; color: var(--secondary-text-color); white-space: nowrap; }
  .rf-cond-options { font-size: 0.85em; color: var(--secondary-text-color); gap: 14px; }
  .rf-cond-options label { display: flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; }
  .rf-cond-actions { display: flex; align-items: center; margin-left: auto; }
</style>
`;

// RoomFlow's panel is a standalone page, not a Lovelace dashboard - so a
// custom icon pack registered as a Lovelace resource (a room/device icon
// like "phu:some-icon" only resolves once that resource's own JS has run
// once in the page) never automatically loads here the way it does on a
// real dashboard. A previous fix loaded every registered resource from
// the backend on every single page load house-wide (add_extra_js_url),
// which raced Home Assistant's own frontend bootstrap and could break
// the whole UI, not just icons here (see RoomFlow's CHANGELOG). Doing it
// from here instead - once, client-side, only when this panel/card is
// actually used - runs well after that bootstrap has already finished,
// so there's no race: dynamic import() of an already-loaded module URL
// is a cache hit anyway, and importing one for the first time this late
// is exactly what a normal dashboard page does for its own cards.
let _lovelaceResourcesEnsured = false;
async function _ensureLovelaceResourcesLoaded(hass) {
  if (_lovelaceResourcesEnsured) return;
  _lovelaceResourcesEnsured = true;
  try {
    const resources = await hass.callWS({ type: "lovelace/resources" });
    await Promise.all(
      (resources || [])
        .filter((r) => r.type === "module" && r.url)
        .map((r) => import(/* @vite-ignore */ r.url).catch(() => {}))
    );
  } catch (err) {
    console.warn("RoomFlow: could not preload Lovelace resources for icon support", err);
  }
}

class RoomFlowCard extends HTMLElement {
  constructor() {
    super();
    this._config_data = {
      rooms: [],
      buttons: [],
      default_transitions: { ...DEFAULT_TRANSITIONS },
    };
    this._areas = [];
    this._entities = [];
    this._activeTab = {}; // deviceKey -> period
    this._activeRoomPeriod = {}; // room.id -> period, drives every device's tab in that room at once
    this._openDevices = {}; // deviceKey -> bool, undefined defaults to open (matches pre-collapse behavior)
    this._openSeasonLabels = {}; // "<seasonId>|only|hide" -> bool, collapsed by default
    this._activeRoomId = null; // room.id | "__add__" | "__buttons__" | "__motion__" | "__settings__"
    this._newTriggerSource = "entity"; // "entity" | "event", drives the Add-button-trigger form only, not persisted
    this._newTriggerProfile = Object.keys(EVENT_DEVICE_PROFILES)[0];
    this._importTriggerOpen = false; // toggles the "paste trigger" textarea in the Buttons tab
    this._saveTimeout = null;
    this._lang = "en";

    this.addEventListener("click", (e) => this._onClick(e));
    this.addEventListener("change", (e) => this._onChange(e));
    this.addEventListener("input", (e) => this._onInput(e));
  }

  // Card-wide translation lookup - see the STRINGS table and t()/detectLang()
  // near the top of this file.
  _t(key, vars) {
    return t(this._lang, key, vars);
  }

  // Custom element constructors must not add child nodes (the spec
  // forbids it and browsers enforce it - "A newly constructed custom
  // element must not have child nodes"). The initial placeholder has to
  // wait until here instead.
  connectedCallback() {
    if (!this.hasChildNodes()) {
      this.innerHTML = `<ha-card><div style='padding:16px'>${this._t("loading")}</div></ha-card>`;
    }
    // Ticks the Overview tab's motion dim/off countdowns (see
    // _motionTimersHtml) once a second - a plain DOM text update, not a
    // full _render(), so it's cheap enough to run regardless of which
    // tab is actually showing.
    if (!this._motionTimerInterval) {
      this._motionTimerInterval = setInterval(() => this._tickMotionTimers(), 1000);
    }
  }

  disconnectedCallback() {
    clearInterval(this._motionTimerInterval);
    this._motionTimerInterval = null;
  }

  // setConfig is only called when the card is used inside a dashboard (not
  // when used as a sidebar panel via panel_custom).
  setConfig(config) {
    this._config = config || {};
  }

  set hass(hass) {
    const firstRun = !this._hass;
    this._hass = hass;
    this._lang = detectLang(hass);
    if (firstRun) {
      // Not awaited - the card renders immediately without waiting for
      // this. Icons from a pack that wasn't ready yet at that first
      // render (e.g. a "phu:..." room icon) come out blank the first
      // time, so re-render once this resolves to pick them up - _render
      // is a full, idempotent re-render safe to call again, and a no-op
      // if _loadAll hasn't populated _config_data yet (it'll render with
      // the icons already available once it does).
      _ensureLovelaceResourcesLoaded(hass).then(() => this._render());
      this._loadAll();
    } else if (this._activeRoomId) {
      // Only refresh live-status text, don't fully re-render on every tick
      this._updateLiveStatusTexts();
      const menu = this.querySelector("ha-menu-button");
      if (menu) menu.hass = hass;
    }
  }

  async _loadAll() {
    const [config, areas, entities, floors] = await Promise.all([
      this._hass.callWS({ type: "roomflow/get_config" }),
      this._hass.callWS({ type: "roomflow/list_areas" }),
      this._hass.callWS({ type: "roomflow/list_entities" }),
      this._hass.callWS({ type: "roomflow/list_floors" }),
    ]);
    // HA's own label registry, for linking a season to a label - optional,
    // so a failure here (no permission, older core) never blocks loading.
    const labels = await this._hass.callWS({ type: "config/label_registry/list" }).catch(() => []);
    this._config_data = config && config.rooms ? config : { rooms: [] };
    this._areas = areas;
    this._entities = entities;
    this._floors = floors;
    this._labels = labels || [];
    this._migrateConfig();
    this._render();
  }

  // A room's floor follows its HA Area's floor assignment (Settings ->
  // Areas -> floor) - RoomFlow has no floor concept of its own, it just
  // reads the one HA's own floor registry already provides. Returns null
  // if the room has no area, or that area isn't assigned to a floor.
  _floorForRoom(roomId) {
    const room = (this._config_data.rooms || []).find((r) => r.id === roomId);
    if (!room || !room.area_id) return null;
    const area = (this._areas || []).find((a) => a.area_id === room.area_id);
    if (!area || !area.floor_id) return null;
    return (this._floors || []).find((f) => f.floor_id === area.floor_id) || null;
  }

  _hasDayType() {
    return (this._config_data.day_type_mode || "none") !== "none";
  }

  _hasHome() {
    return (this._config_data.home_mode || "none") !== "none";
  }

  // A room's icon follows the HA Area it's linked to (set via Settings ->
  // Areas -> pick icon), same as the rest of the HA UI - falls back to a
  // generic room icon for a manually-named room with no area, or an area
  // that hasn't had a custom icon set.
  _roomIcon(room) {
    const area = room.area_id && this._areas.find((a) => a.area_id === room.area_id);
    return (area && area.icon) || "mdi:sofa-outline";
  }

  _schedule(scheduleId) {
    const schedules = this._config_data.schedules || [];
    return schedules.find((s) => s.id === scheduleId) || schedules[0];
  }

  _roomSchedule(room) {
    return this._schedule(room.schedule_id);
  }

  _roomPeriods(room) {
    const schedule = this._roomSchedule(room);
    return (schedule && schedule.periods) || [];
  }

  _migrateConfig() {
    const cd = this._config_data;
    if (!cd.rooms) cd.rooms = [];
    if (!cd.buttons) cd.buttons = [];
    if (!cd.motion_sensors) cd.motion_sensors = [];
    if (!cd.button_triggers) cd.button_triggers = [];
    if (!cd.house_conditions) cd.house_conditions = [];
    if (!cd.floor_conditions) cd.floor_conditions = [];
    if (!cd.seasons) cd.seasons = [];

    // Schedules: a named, independent periods list of its own (see
    // DEFAULT_SCHEDULE_ID docs above) - a room follows one via its
    // schedule_id. Older installs have either the pre-existing global
    // time_sources/time_mode plus parallel per-period dicts, or a flat
    // top-level `periods` list from before schedules existed (both
    // predate condition_groups too, in which case normalizePeriodsList
    // handles that layer) - migrate either into a single "Main" schedule
    // so every room without an explicit schedule_id keeps following
    // exactly the same periods as before.
    if (!cd.schedules) {
      const periods = cd.periods || buildPeriodsFromLegacy(cd);
      cd.schedules = [{ id: DEFAULT_SCHEDULE_ID, name: DEFAULT_SCHEDULE_NAME, periods }];
    }
    delete cd.periods;
    cd.schedules = cd.schedules.map(normalizeSchedule);
    if (!cd.schedules.length) {
      cd.schedules = [{ id: DEFAULT_SCHEDULE_ID, name: DEFAULT_SCHEDULE_NAME, periods: [] }];
    }

    // default_transitions used to be a flat {period_id: seconds} map,
    // shared by every room via the single old global periods list. Now
    // that periods live inside per-schedule lists, it nests one level
    // deeper by schedule id - detected by value type (old shape's values
    // are plain numbers, new shape's are objects), mirroring __init__.py's
    // _migrate_default_transitions_nesting.
    if (!cd.default_transitions) {
      cd.default_transitions = { [DEFAULT_SCHEDULE_ID]: { ...DEFAULT_TRANSITIONS } };
    } else {
      const values = Object.values(cd.default_transitions);
      const looksFlat = values.length > 0 && typeof values[0] === "number";
      if (looksFlat) cd.default_transitions = { [DEFAULT_SCHEDULE_ID]: cd.default_transitions };
    }
    cd.schedules.forEach((s) => {
      if (!cd.default_transitions[s.id]) cd.default_transitions[s.id] = {};
    });

    // Day-type/home-away: infer "sensor" if an older bare sensor field is
    // already set and no explicit mode was ever saved.
    if (!cd.day_type_mode) cd.day_type_mode = cd.day_type_sensor ? "sensor" : "none";
    if (!cd.weekend_days) cd.weekend_days = [...DEFAULT_WEEKEND_DAYS];
    if (!cd.home_mode) cd.home_mode = cd.home_sensor ? "sensor" : "none";
    if (!cd.person_entities) cd.person_entities = [];

    if (!cd.device_name) cd.device_name = "RoomFlow";
    if (cd.area_id === undefined) cd.area_id = null;

    cd.rooms.forEach((room) => {
      // A room follows one schedule (schedule_id) - fall back to the
      // first schedule if unset or dangling (its schedule was deleted),
      // same graceful-degradation as const.py's periods_for_schedule.
      if (!room.schedule_id || !cd.schedules.some((s) => s.id === room.schedule_id)) {
        room.schedule_id = cd.schedules[0].id;
      }
      // Motion moved from a room-scoped concept to a shared, named
      // library (cd.motion_sensors) that devices subscribe to
      // individually per period - a room no longer "has motion" itself.
      // Migrate a legacy room.motion with real triggers into its own
      // definition once, then point this room's motion-mode devices at
      // it below (fresh control entries and any already-migrated ones
      // from before motion_sensor_id existed alike), so nothing changes
      // behavior until edited via the new Motion sensors tab. Runs once
      // per room - room.motion is deleted afterward.
      let migratedDefinitionId = null;
      if (room.motion && room.motion.enabled && (room.motion.triggers || []).length) {
        const definition = {
          id: uid(),
          name: room.name,
          triggers: room.motion.triggers,
          timeout_minutes: room.motion.timeout_minutes || 10,
          warn_enabled: !!room.motion.warn_enabled,
          warn_minutes: room.motion.warn_minutes ?? 3,
          warn_brightness: room.motion.warn_brightness ?? 25,
        };
        cd.motion_sensors.push(definition);
        migratedDefinitionId = definition.id;
      }
      delete room.motion;

      if (!room.custom_conditions) room.custom_conditions = [];
      if (!room.buttons) room.buttons = [];
      const roomPeriods = this._roomPeriods(room);
      (room.devices || []).forEach((device) => {
        if (!device.transitions) device.transitions = {};
        if (!device.motion) device.motion = { enabled: false, off_delay_minutes: null };
        if (!device.control) device.control = {};
        if (!device.buttons) device.buttons = [];
        if (!device.away_default) {
          device.away_default = { enabled: false, state: "off" };
          if (device.supports_brightness) device.away_default.brightness = 255;
          if (device.supports_color_temp) device.away_default.color_temp_kelvin = 3000;
        }
        const behaviors = device.behaviors || {};
        roomPeriods.forEach((p) => {
          const raw = behaviors[p.id];
          const base = { state: "off" };
          if (device.supports_brightness) base.brightness = 255;
          if (device.supports_color_temp) base.color_temp_kelvin = 3000;

          if (!raw) {
            behaviors[p.id] = {
              default: { ...base, enabled: true },
              weekend: emptyVariant(base, true),
              away: emptyVariant(base, true),
            };
          } else if (!raw.default && !raw.weekend && !raw.away) {
            // Legacy format: the whole object was the behavior itself
            behaviors[p.id] = {
              default: { ...raw, enabled: true },
              weekend: emptyVariant({ ...raw }, true),
              away: emptyVariant({ ...raw }, true),
            };
          } else {
            if (!raw.default) raw.default = { ...base, enabled: true };
            else if (raw.default.enabled === undefined) raw.default.enabled = true;
            if (!raw.weekend) raw.weekend = emptyVariant(raw.default, true);
            if (!raw.away) raw.away = emptyVariant(raw.default, true);
          }

          // Per-period control mode: migrate from the old device-wide
          // motion.enabled flag / default.enabled toggle so existing
          // configs keep behaving exactly the same until edited via the
          // new control-mode selector.
          if (!device.control[p.id]) {
            const defaultEnabled = behaviors[p.id].default.enabled !== false;
            let mode = "schedule";
            if (device.motion.enabled) mode = "motion";
            else if (!defaultEnabled) mode = "button";
            device.control[p.id] = { mode, motion_sensor_id: null, motion_on: true, motion_off: true };
          }
          // Backfill motion_sensor_id for any "motion" mode entry that
          // predates shared motion-sensor definitions - fresh (just
          // created above) or already-migrated from an earlier session
          // alike.
          if (device.control[p.id].mode === "motion" && !device.control[p.id].motion_sensor_id && migratedDefinitionId) {
            device.control[p.id].motion_sensor_id = migratedDefinitionId;
          }
        });
        device.behaviors = behaviors;
      });
    });

    // Buttons moved the same way motion did: from a flat list bundling
    // "which entity" + "which room/device" + "which action" into one
    // entry, to a shared, named trigger catalog (cd.button_triggers) that
    // rooms/devices attach to individually - so the same physical button
    // signal can drive more than one attachment, and (new) a trigger can
    // be scoped to a specific click type instead of firing on any state
    // change. Migrate each legacy cd.buttons entry into a find-or-created
    // trigger definition (deduped by entity_id, click_type "any" - the
    // old behavior) plus a routed attachment, once - cd.buttons is
    // deleted afterward.
    if ((cd.buttons || []).length) {
      cd.buttons.forEach((old) => {
        if (!old.entity_id) return;
        let trigger = cd.button_triggers.find((t) => t.entity_id === old.entity_id && t.click_type === "any");
        if (!trigger) {
          trigger = { id: uid(), name: old.entity_id, entity_id: old.entity_id, click_type: "any" };
          cd.button_triggers.push(trigger);
        }

        const room = cd.rooms.find((r) => r.id === old.room_id);
        if (!room) return;

        if (old.action === "apply_now" || old.action === "force_period") {
          room.buttons.push({ id: uid(), trigger_id: trigger.id, action: old.action, force_period: old.force_period || null });
          return;
        }
        // toggle / off
        const targetDevice = old.target_entity_id
          ? (room.devices || []).find((d) => d.entity_id === old.target_entity_id)
          : null;
        if (targetDevice) {
          targetDevice.buttons.push({ id: uid(), trigger_id: trigger.id, action: old.action });
        } else {
          room.buttons.push({ id: uid(), trigger_id: trigger.id, action: old.action });
        }
      });
    }
    delete cd.buttons;
  }

  _scheduleSave() {
    if (this._saveTimeout) clearTimeout(this._saveTimeout);
    this._saveTimeout = setTimeout(() => {
      this._hass
        .callWS({
          type: "roomflow/save_config",
          config: this._config_data,
        })
        .catch((err) => {
          // Was previously a silent failure - a rejected save (backend
          // exception, connection drop mid-request) left the change only
          // in memory, with zero indication anything went wrong until the
          // next reload quietly dropped it. Now at least visible.
          console.error("RoomFlow: failed to save config", err);
        });
    }, 400);
  }

  _buildDevice(entity, scheduleId) {
    const type = entity.domain === "light" ? "light" : "outlet";
    const supportsBrightness = !!entity.supports_brightness;
    const supportsColorTemp = !!entity.supports_color_temp;

    const base = { state: "off" };
    if (supportsBrightness) base.brightness = 255;
    if (supportsColorTemp) base.color_temp_kelvin = 3000;

    const behaviors = {};
    const control = {};
    const periods = (this._schedule(scheduleId) || {}).periods || [];
    periods.forEach((p) => {
      behaviors[p.id] = {
        default: { ...base },
        weekend: emptyVariant(base, true),
        away: emptyVariant(base, true),
      };
      control[p.id] = { mode: "schedule", motion_sensor_id: null, motion_on: true, motion_off: true };
    });

    const awayDefault = { enabled: false, state: "off" };
    if (supportsBrightness) awayDefault.brightness = 255;
    if (supportsColorTemp) awayDefault.color_temp_kelvin = 3000;

    return {
      entity_id: entity.entity_id,
      name: entity.name,
      type: type,
      supports_brightness: supportsBrightness,
      supports_color_temp: supportsColorTemp,
      transitions: {},
      behaviors: behaviors,
      control: control,
      away_default: awayDefault,
      buttons: [],
    };
  }

  _addRoom(name, areaId, scheduleId) {
    const schedule = this._schedule(scheduleId);
    // Lights/outlets already assigned to this area in Home Assistant are
    // added automatically, so a room tied to an area starts pre-populated
    // instead of empty.
    const devices = areaId
      ? this._entities.filter((e) => e.area_id === areaId).map((e) => this._buildDevice(e, schedule.id))
      : [];
    const room = { id: uid(), name: name, area_id: areaId || null, schedule_id: schedule.id, devices: devices };
    this._config_data.rooms.push(room);
    this._activeRoomId = room.id;
    this._scheduleSave();
    this._render();
  }

  _duplicateRoom(roomId) {
    const source = this._config_data.rooms.find((r) => r.id === roomId);
    if (!source) return;
    const suggested = `${source.name} (${this._t("duplicate_room").toLowerCase()})`;
    const name = window.prompt(this._t("duplicate_room_prompt"), suggested);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return;

    const clone = JSON.parse(JSON.stringify(source));
    clone.id = uid();
    clone.name = trimmed;
    // A duplicate is a template, not a second copy of the same physical
    // room - area and every reference to a specific piece of hardware
    // (device entity_id, custom-condition helper entity_id, and any
    // button wired to a physical trigger) has to be re-picked for the new
    // room rather than silently sharing the source room's hardware.
    clone.area_id = null;
    clone.devices.forEach((d) => {
      // A stable-but-fake placeholder, not a blank string - devices are
      // keyed by entity_id throughout the card (deviceKey, parseDeviceKey),
      // so multiple blanked devices in the same room would collide onto
      // the same key. "unassigned.<uid>" stays unique per device, looks
      // like a normal entity_id (existing lookups/service calls fail
      // safely against it), and is what _renderDevice's assign-entity bar
      // checks for to prompt picking a real entity.
      d.entity_id = `unassigned.${uid()}`;
      d.buttons = [];
    });
    (clone.custom_conditions || []).forEach((c) => {
      c.entity_id = "";
    });
    clone.buttons = [];

    this._config_data.rooms.push(clone);
    this._activeRoomId = clone.id;
    this._scheduleSave();
    this._render();
  }

  _removeRoom(roomId) {
    this._config_data.rooms = this._config_data.rooms.filter((r) => r.id !== roomId);
    if (this._activeRoomId === roomId) {
      const remaining = this._config_data.rooms;
      this._activeRoomId = remaining.length ? remaining[0].id : "__add__";
    }
    this._scheduleSave();
    this._render();
  }

  _addDevice(roomId, entityId) {
    const entity = this._entities.find((e) => e.entity_id === entityId);
    if (!entity) return;
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    room.devices.push(this._buildDevice(entity, room.schedule_id));
    this._scheduleSave();
    this._render();
  }

  _removeDevice(roomId, entityId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    room.devices = room.devices.filter((d) => d.entity_id !== entityId);
    this._scheduleSave();
    this._render();
  }

  _setDeviceEntity(roomId, placeholderEntityId, newEntityId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return;
    const device = room.devices.find((d) => d.entity_id === placeholderEntityId);
    const entity = this._entities.find((e) => e.entity_id === newEntityId);
    if (!device || !entity) return;
    // Point a duplicated-room placeholder device at its real physical
    // entity - keeps the cloned behaviors/control/transitions (the whole
    // point of duplicating a room) but re-derives type/capability flags
    // from the entity actually chosen, since the source room's entity
    // might not match this one's capabilities.
    device.entity_id = entity.entity_id;
    device.type = entity.domain === "light" ? "light" : "outlet";
    device.supports_brightness = !!entity.supports_brightness;
    device.supports_color_temp = !!entity.supports_color_temp;
    this._scheduleSave();
    this._render();
  }

  _addButtonTrigger(name, entityId, clickType, longPressMs) {
    const trigger = {
      id: uid(),
      name: name || entityId,
      entity_id: entityId,
      click_type: clickType || "any",
    };
    if (longPressMs) {
      trigger.long_press_ms = longPressMs;
    }
    this._config_data.button_triggers.push(trigger);
    this._scheduleSave();
    this._render();
  }

  _removeButtonTrigger(triggerId) {
    this._config_data.button_triggers = this._config_data.button_triggers.filter((t) => t.id !== triggerId);
    this._scheduleSave();
    this._render();
  }

  _addEventButtonTrigger(name, profileId, eventMatch, clickType) {
    this._config_data.button_triggers.push({
      id: uid(),
      name: name || this._t(`event_profile_${profileId}`),
      source: "event",
      profile: profileId,
      event_match: eventMatch,
      click_type: clickType || "any",
    });
    this._scheduleSave();
    this._render();
  }

  _copyButtonTrigger(triggerId) {
    const t = (this._config_data.button_triggers || []).find((x) => x.id === triggerId);
    if (!t) return;
    const shared = { name: t.name, click_type: t.click_type };
    if (t.source === "event") {
      Object.assign(shared, { source: "event", profile: t.profile, event_match: t.event_match });
    } else {
      shared.entity_id = t.entity_id;
    }
    navigator.clipboard?.writeText(JSON.stringify(shared, null, 2)).then(
      () => this._flashCopyFeedback(triggerId, true),
      () => this._flashCopyFeedback(triggerId, false)
    );
  }

  _flashCopyFeedback(triggerId, ok) {
    const btn = this.querySelector(`[data-copy-button-trigger="${triggerId}"]`);
    if (!btn) return;
    const original = btn.innerHTML;
    btn.innerHTML = icon(ok ? "mdi:check" : "mdi:alert-circle-outline");
    setTimeout(() => {
      btn.innerHTML = original;
    }, 1500);
  }

  _importButtonTrigger(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed.name !== "string") return false;
    const isEntityTrigger = typeof parsed.entity_id === "string" && parsed.entity_id;
    const isEventTrigger =
      parsed.source === "event" &&
      EVENT_DEVICE_PROFILES[parsed.profile] &&
      parsed.event_match &&
      typeof parsed.event_match === "object";
    if (!isEntityTrigger && !isEventTrigger) return false;

    const trigger = { id: uid(), name: parsed.name, click_type: parsed.click_type || "any" };
    if (isEventTrigger) {
      Object.assign(trigger, { source: "event", profile: parsed.profile, event_match: parsed.event_match });
    } else {
      trigger.entity_id = parsed.entity_id;
    }
    this._config_data.button_triggers.push(trigger);
    this._scheduleSave();
    this._importTriggerOpen = false;
    this._render();
    return true;
  }

  _addRoomButton(roomId, triggerId, action, forcePeriod, conditionId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room || !triggerId) return;
    room.buttons.push({
      id: uid(),
      trigger_id: triggerId,
      action: action,
      force_period: action === "force_period" ? forcePeriod : null,
      condition_id: action === "toggle_condition" ? conditionId : null,
    });
    this._scheduleSave();
    this._render();
  }

  _removeRoomButton(roomId, buttonId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return;
    room.buttons = room.buttons.filter((b) => b.id !== buttonId);
    this._scheduleSave();
    this._render();
  }

  _addDeviceButton(roomId, entityId, triggerId, action) {
    const device = this._findDevice(roomId, entityId);
    if (!device || !triggerId) return;
    device.buttons.push({ id: uid(), trigger_id: triggerId, action: action });
    this._scheduleSave();
    this._render();
  }

  _removeDeviceButton(roomId, entityId, buttonId) {
    const device = this._findDevice(roomId, entityId);
    if (!device) return;
    device.buttons = device.buttons.filter((b) => b.id !== buttonId);
    this._scheduleSave();
    this._render();
  }

  _findMotionSensor(definitionId) {
    return (this._config_data.motion_sensors || []).find((m) => m.id === definitionId);
  }

  _addMotionSensorDefinition(name) {
    this._config_data.motion_sensors.push({
      id: uid(),
      name: name || this._t("motion_sensor_name_placeholder"),
      triggers: [],
      timeout_minutes: 10,
      warn_enabled: false,
      warn_minutes: 3,
      warn_brightness: 25,
    });
    this._scheduleSave();
    this._render();
  }

  _removeMotionSensorDefinition(definitionId) {
    this._config_data.motion_sensors = this._config_data.motion_sensors.filter((m) => m.id !== definitionId);
    this._scheduleSave();
    this._render();
  }

  _updateMotion(definitionId, field, value) {
    const definition = this._findMotionSensor(definitionId);
    if (!definition) return;
    definition[field] = value;
    this._scheduleSave();
  }

  _addMotionTrigger(definitionId, type) {
    const definition = this._findMotionSensor(definitionId);
    if (!definition) return;
    const trigger = { id: uid(), type: type, entity_id: "" };
    if (type === "threshold_above") trigger.threshold = 60;
    if (type === "threshold_rise") trigger.rise = 10;
    definition.triggers.push(trigger);
    this._scheduleSave();
    this._render();
  }

  _removeMotionTrigger(definitionId, triggerId) {
    const definition = this._findMotionSensor(definitionId);
    if (!definition) return;
    definition.triggers = definition.triggers.filter((t) => t.id !== triggerId);
    this._scheduleSave();
    this._render();
  }

  _updateMotionTrigger(definitionId, triggerId, field, value) {
    const definition = this._findMotionSensor(definitionId);
    if (!definition) return;
    const trigger = definition.triggers.find((t) => t.id === triggerId);
    if (!trigger) return;
    trigger[field] = value;
    this._scheduleSave();
  }

  // A condition's entity_id used to require a manually pre-created
  // input_boolean helper (Settings -> Helpers) - this button used to
  // create one on the spot via the core input_boolean/create websocket
  // command. RoomFlow now owns this entity itself instead: marking the
  // condition "managed" makes the backend's switch platform create and
  // fully maintain a real switch entity for it (see switch.py) - created
  // the moment this saves, removed automatically if the condition ever
  // is, named/grouped to match. No separate helper-creation call needed,
  // and nothing left behind to clean up by hand.
  async _createConditionInputBoolean(scope, roomId, conditionId) {
    let condition;
    let scopeId;
    if (scope === "room") {
      const room = this._config_data.rooms.find((r) => r.id === roomId);
      if (!room) return;
      condition = (room.custom_conditions || []).find((c) => c.id === conditionId);
      scopeId = roomId;
    } else if (scope === "house") {
      condition = (this._config_data.house_conditions || []).find((c) => c.id === conditionId);
      scopeId = "house";
    } else {
      condition = (this._config_data.floor_conditions || []).find((c) => c.id === conditionId);
      scopeId = condition?.floor_id || "house";
    }
    if (!condition) return;

    // A condition's own id is only unique within its own list (e.g. every
    // room's "Natt" condition shares the literal id "natt") - the entity
    // id has to be qualified by scope too, matching switch.py exactly.
    condition.managed = true;
    condition.entity_id = `switch.roomflow_condition_${scope}_${scopeId}_${condition.id}`;
    this._scheduleSave();
    this._render();
  }

  // Room-level custom conditions: an ORDERED list (order = priority, top =
  // highest), unlike motion triggers which are unordered/OR-combined. Each
  // one gets its own per-period behavior variant on every device in the
  // room, same shape as the built-in weekend/away variants.
  async _addCustomCondition(roomId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return;
    if (!room.custom_conditions) room.custom_conditions = [];
    const condition = { id: uid(), name: this._t("new_condition_name"), entity_id: "", state: "on" };
    room.custom_conditions.push(condition);
    this._scheduleSave();
    this._render();
    // A brand-new condition's helper is created automatically, right
    // away - no reason to make every single one a manual extra step
    // when the common case is "yes, make me one". The button next to
    // the field (_createConditionInputBoolean) still covers the rest:
    // a fresh helper if this one's since been pointed elsewhere or the
    // field was cleared out.
    await this._createConditionInputBoolean("room", roomId, condition.id);
  }

  _removeCustomCondition(roomId, conditionId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return;
    room.custom_conditions = (room.custom_conditions || []).filter((c) => c.id !== conditionId);
    this._scheduleSave();
    this._render();
  }

  _updateCustomCondition(roomId, conditionId, field, value) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return;
    const condition = (room.custom_conditions || []).find((c) => c.id === conditionId);
    if (!condition) return;
    condition[field] = value;
    this._scheduleSave();
  }

  _moveCustomCondition(roomId, conditionId, direction) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room || !room.custom_conditions) return;
    const index = room.custom_conditions.findIndex((c) => c.id === conditionId);
    if (index === -1) return;
    const swapWith = direction === "up" ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= room.custom_conditions.length) return;
    const conditions = room.custom_conditions;
    [conditions[index], conditions[swapWith]] = [conditions[swapWith], conditions[index]];
    this._scheduleSave();
    this._render();
  }

  // House-wide and per-floor conditions: same shape/semantics as a room's
  // own custom_conditions, just living at the top level of the config
  // instead of on one room - cfg.house_conditions applies to every room,
  // cfg.floor_conditions (each tagged with a floor_id) applies to every
  // room whose HA Area is on that floor. See _active_room_conditions in
  // the backend for the actual room > floor > house precedence.

  async _addHouseCondition() {
    if (!this._config_data.house_conditions) this._config_data.house_conditions = [];
    const condition = { id: uid(), name: this._t("new_condition_name"), entity_id: "", state: "on" };
    this._config_data.house_conditions.push(condition);
    this._scheduleSave();
    this._render();
    await this._createConditionInputBoolean("house", null, condition.id);
  }

  _removeHouseCondition(conditionId) {
    this._config_data.house_conditions = (this._config_data.house_conditions || []).filter((c) => c.id !== conditionId);
    this._scheduleSave();
    this._render();
  }

  _updateHouseCondition(conditionId, field, value) {
    const condition = (this._config_data.house_conditions || []).find((c) => c.id === conditionId);
    if (!condition) return;
    condition[field] = value;
    this._scheduleSave();
  }

  _moveHouseCondition(conditionId, direction) {
    const conditions = this._config_data.house_conditions;
    if (!conditions) return;
    const index = conditions.findIndex((c) => c.id === conditionId);
    if (index === -1) return;
    const swapWith = direction === "up" ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= conditions.length) return;
    [conditions[index], conditions[swapWith]] = [conditions[swapWith], conditions[index]];
    this._scheduleSave();
    this._render();
  }

  // Seasons (Vinter, Jul, ...): a house-wide ordered list, each one backed
  // by its own RoomFlow-managed switch (switch.roomflow_season_<id>, see
  // switch.py) - the id is a slug of the name given at creation so the
  // entity id stays readable, and never changes on a later rename. A
  // device opts in per season via device.seasons = {season_id: "only" |
  // "hide"} - see SEASON_MODE_* in const.py.
  _addSeason(name) {
    if (!this._config_data.seasons) this._config_data.seasons = [];
    const seasons = this._config_data.seasons;
    const displayName = name || this._t("new_season_name");
    const base =
      displayName
        .toLowerCase()
        .replace(/[åä]/g, "a")
        .replace(/ö/g, "o")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || uid();
    let id = base;
    for (let n = 2; seasons.some((s) => s.id === id); n++) id = `${base}_${n}`;
    // Pre-link HA labels by name: "Jul" -> only during, "Ej Jul" -> off during.
    // Off-label prefix matched in any UI language ("Ej Jul", "Not Jul", ...),
    // since label names needn't follow the HA frontend language.
    const labelNamed = (...names) =>
      (this._labels || []).find((l) => names.some((n) => l.name.toLowerCase() === n.toLowerCase()))?.label_id || null;
    const hidePrefixes = [...new Set(Object.values(STRINGS).map((s) => s.season_hide_label_prefix).filter(Boolean))];
    seasons.push({
      id,
      name: displayName,
      entity_id: `switch.roomflow_season_${id}`,
      state: "on",
      managed: true,
      label_id: labelNamed(displayName),
      hide_label_id: labelNamed(...hidePrefixes.map((p) => `${p} ${displayName}`)),
    });
    this._scheduleSave();
    this._render();
  }

  _removeSeason(seasonId) {
    this._config_data.seasons = (this._config_data.seasons || []).filter((s) => s.id !== seasonId);
    this._config_data.rooms.forEach((room) =>
      (room.devices || []).forEach((device) => {
        if (device.seasons) delete device.seasons[seasonId];
        Object.values(device.behaviors || {}).forEach((byVariant) => {
          if (byVariant) delete byVariant[`season:${seasonId}`];
        });
      })
    );
    this._scheduleSave();
    this._render();
  }

  _updateSeason(seasonId, field, value) {
    const season = (this._config_data.seasons || []).find((s) => s.id === seasonId);
    if (!season) return;
    season[field] = value;
    this._scheduleSave();
  }

  _moveSeason(seasonId, direction) {
    const seasons = this._config_data.seasons;
    if (!seasons) return;
    const index = seasons.findIndex((s) => s.id === seasonId);
    if (index === -1) return;
    const swapWith = direction === "up" ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= seasons.length) return;
    [seasons[index], seasons[swapWith]] = [seasons[swapWith], seasons[index]];
    this._scheduleSave();
    this._render();
  }

  _setDeviceSeason(deviceKey, seasonId, mode) {
    const { roomId, entityId } = parseDeviceKey(deviceKey);
    const device = this._findDevice(roomId, entityId);
    if (!device) return;
    if (!device.seasons) device.seasons = {};
    if (mode) device.seasons[seasonId] = mode;
    else delete device.seasons[seasonId];
    this._scheduleSave();
    this._render();
  }

  async _addFloorCondition(floorId) {
    if (!this._config_data.floor_conditions) this._config_data.floor_conditions = [];
    const condition = {
      id: uid(),
      name: this._t("new_condition_name"),
      entity_id: "",
      state: "on",
      floor_id: floorId,
    };
    this._config_data.floor_conditions.push(condition);
    this._scheduleSave();
    this._render();
    await this._createConditionInputBoolean("floor", null, condition.id);
  }

  _removeFloorCondition(conditionId) {
    this._config_data.floor_conditions = (this._config_data.floor_conditions || []).filter((c) => c.id !== conditionId);
    this._scheduleSave();
    this._render();
  }

  _updateFloorCondition(conditionId, field, value) {
    const condition = (this._config_data.floor_conditions || []).find((c) => c.id === conditionId);
    if (!condition) return;
    condition[field] = value;
    this._scheduleSave();
  }

  _moveFloorCondition(conditionId, direction) {
    const all = this._config_data.floor_conditions;
    if (!all) return;
    const condition = all.find((c) => c.id === conditionId);
    if (!condition) return;
    // Move only within this condition's own floor's subset - conditions
    // for different floors are interleaved in one flat array, but "up/
    // down" should only reorder relative to siblings on the same floor.
    const siblings = all.filter((c) => c.floor_id === condition.floor_id);
    const siblingIndex = siblings.findIndex((c) => c.id === conditionId);
    const swapWith = direction === "up" ? siblingIndex - 1 : siblingIndex + 1;
    if (swapWith < 0 || swapWith >= siblings.length) return;
    const a = all.indexOf(condition);
    const b = all.indexOf(siblings[swapWith]);
    [all[a], all[b]] = [all[b], all[a]];
    this._scheduleSave();
    this._render();
  }

  // The combined, priority-ordered list of conditions that can affect one
  // room's devices - room's own first (highest priority), then its
  // floor's, then the house's - mirroring _active_room_conditions in the
  // backend exactly, so the device period editor offers a variant row for
  // every condition that could actually win for this room, in the same
  // order they'd be checked.
  _conditionsForRoom(room) {
    const floor = this._floorForRoom(room.id);
    const floorConditions = floor
      ? (this._config_data.floor_conditions || []).filter((c) => c.floor_id === floor.floor_id)
      : [];
    return [
      ...(room.custom_conditions || []),
      ...floorConditions,
      ...(this._config_data.house_conditions || []),
    ];
  }

  // Time-of-day periods: a top-level ORDERED list (order = priority, top =
  // highest, first period with a true condition group wins). Each period
  // holds a list of condition groups, OR'd together; each group holds a
  // list of conditions, AND'd together - "OR of AND groups", mirrors
  // const.py's DEFAULT_PERIODS/infer_periods on the backend. Unlike custom
  // conditions above, groups/conditions don't need move-up/down: AND and
  // OR are both commutative, so only add/remove are needed.

  // Schedules: a named, independent periods list of its own (see
  // DEFAULT_SCHEDULE_ID docs) - like schedules themselves, no move-up/down
  // (order has no effect, only room.schedule_id picks which one applies).
  _addSchedule() {
    if (!this._config_data.schedules) this._config_data.schedules = [];
    this._config_data.schedules.push({ id: uid(), name: this._t("new_schedule_name"), periods: [] });
    this._scheduleSave();
    this._render();
  }

  // Refuses to remove the last remaining schedule (every room needs one to
  // fall back on) and reassigns any room pointed at the removed schedule
  // to the first remaining one, mirroring const.py's periods_for_schedule
  // fallback so nothing is left dangling.
  _removeSchedule(scheduleId) {
    const schedules = this._config_data.schedules || [];
    if (schedules.length <= 1) return;
    this._config_data.schedules = schedules.filter((s) => s.id !== scheduleId);
    const fallbackId = this._config_data.schedules[0].id;
    (this._config_data.rooms || []).forEach((room) => {
      if (room.schedule_id === scheduleId) room.schedule_id = fallbackId;
    });
    this._scheduleSave();
    this._render();
  }

  _updateScheduleName(scheduleId, name) {
    const schedule = (this._config_data.schedules || []).find((s) => s.id === scheduleId);
    if (!schedule) return;
    schedule.name = name;
    this._scheduleSave();
  }

  _addPeriod(scheduleId) {
    const schedule = this._schedule(scheduleId);
    if (!schedule) return;
    schedule.periods.push({ id: uid(), name: this._t("new_period_name"), condition_groups: [] });
    this._scheduleSave();
    this._render();
  }

  _removePeriod(scheduleId, periodId) {
    const schedule = this._schedule(scheduleId);
    if (!schedule) return;
    schedule.periods = schedule.periods.filter((p) => p.id !== periodId);
    this._scheduleSave();
    this._render();
  }

  _updatePeriod(scheduleId, periodId, field, value) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    if (!period) return;
    period[field] = value;
    this._scheduleSave();
  }

  // Adds a new OR'd group to the period, seeded with one default ("time")
  // condition - an empty group would never match anything (see
  // _period_condition_groups_match in __init__.py) so there's no point
  // showing one with nothing in it.
  _addConditionGroup(scheduleId, periodId) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    if (!period) return;
    period.condition_groups.push({ id: uid(), conditions: [normalizeCondition({ type: "time" })] });
    this._scheduleSave();
    this._render();
  }

  _removeConditionGroup(scheduleId, periodId, groupId) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    if (!period) return;
    period.condition_groups = period.condition_groups.filter((g) => g.id !== groupId);
    this._scheduleSave();
    this._render();
  }

  // Adds a new AND'd condition to an existing group.
  _addCondition(scheduleId, periodId, groupId, type) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    const group = period && period.condition_groups.find((g) => g.id === groupId);
    if (!group) return;
    group.conditions.push(normalizeCondition({ type }));
    this._scheduleSave();
    this._render();
  }

  // Removes one condition from a group; a group left with none is dropped
  // too rather than lingering as a dead, never-matching group in the UI.
  _removeCondition(scheduleId, periodId, groupId, conditionId) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    const group = period && period.condition_groups.find((g) => g.id === groupId);
    if (!group) return;
    group.conditions = group.conditions.filter((c) => c.id !== conditionId);
    if (group.conditions.length === 0) {
      period.condition_groups = period.condition_groups.filter((g) => g.id !== groupId);
    }
    this._scheduleSave();
    this._render();
  }

  // Switching a condition's type resets its fields to that type's
  // defaults (the old type's fields don't apply), keeping only its id.
  _updateConditionType(scheduleId, periodId, groupId, conditionId, newType) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    const group = period && period.condition_groups.find((g) => g.id === groupId);
    const index = group ? group.conditions.findIndex((c) => c.id === conditionId) : -1;
    if (index === -1) return;
    group.conditions[index] = normalizeCondition({ id: conditionId, type: newType });
    this._scheduleSave();
    this._render();
  }

  _updateCondition(scheduleId, periodId, groupId, conditionId, field, value) {
    const schedule = this._schedule(scheduleId);
    const period = schedule && schedule.periods.find((p) => p.id === periodId);
    const group = period && period.condition_groups.find((g) => g.id === groupId);
    const condition = group && group.conditions.find((c) => c.id === conditionId);
    if (!condition) return;
    condition[field] = value;
    if (condition.type === "time" && field === "operator") {
      // Show/hide the "between" end-time field.
      if (value === "between" && !condition.end) condition.end = "06:00:00";
      this._scheduleSave();
      this._render();
      return;
    }
    this._scheduleSave();
  }

  _movePeriod(scheduleId, periodId, direction) {
    const schedule = this._schedule(scheduleId);
    if (!schedule) return;
    const periods = schedule.periods;
    const index = periods.findIndex((p) => p.id === periodId);
    if (index === -1) return;
    const swapWith = direction === "up" ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= periods.length) return;
    [periods[index], periods[swapWith]] = [periods[swapWith], periods[index]];
    this._scheduleSave();
    this._render();
  }

  _flashFieldError(el) {
    if (!el) return;
    el.classList.add("rf-field-error");
    setTimeout(() => el.classList.remove("rf-field-error"), 1500);
  }

  _findDevice(roomId, entityId) {
    const room = this._config_data.rooms.find((r) => r.id === roomId);
    if (!room) return null;
    return room.devices.find((d) => d.entity_id === entityId) || null;
  }

  _availableEntities(room) {
    const used = new Set(room.devices.map((d) => d.entity_id));
    return this._entities.filter((e) => !used.has(e.entity_id));
  }

  _deviceHeaderIcon(device) {
    const st = this._hass && this._hass.states[device.entity_id];
    return (st && st.attributes && st.attributes.icon) || deviceIcon(device);
  }

  _liveStatusText(device) {
    const st = this._hass && this._hass.states[device.entity_id];
    if (!st) return "";
    let raw;
    if (st.state === "unavailable") {
      raw = this._t("status_unavailable");
    } else if (st.state === "on") {
      const b = st.attributes ? st.attributes.brightness : null;
      raw = b ? this._t("status_on_pct", { pct: Math.round((b / 255) * 100) }) : this._t("status_on");
    } else {
      raw = this._t("status_off");
    }
    return raw.replace(/^·\s*/, "");
  }

  _liveStatusClass(device) {
    const st = this._hass && this._hass.states[device.entity_id];
    if (!st || st.state === "unavailable") return "";
    return st.state === "on" ? "rf-on" : "rf-off";
  }

  // ---------- Overview tab ----------

  async _loadDashboard() {
    if (!this._hass) return;
    this._dashboard = await this._hass.callWS({ type: "roomflow/get_dashboard" });
    if (this._activeRoomId === "__overview__" || this._activeRoomId === "__buttons__") this._render();
    else this._patchConditionLive();
  }

  _logSourceLabel(source) {
    return this._t(`log_source_${source}`);
  }

  _logOutcomeLabel(outcome) {
    return this._t(`log_outcome_${outcome}`);
  }

  _formatLogTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  // Groups the device log by the floor its room's HA Area belongs to
  // (see _floorForRoom) - floors ordered by their own "level" (ground
  // floor first), rooms with no area/no floor assignment collected into
  // one final group instead of being dropped. Falls back to a single
  // flat, ungrouped list when no floors exist yet in this HA instance,
  // so a house that hasn't set floors up doesn't just show empty groups.
  _renderDeviceLogByFloor(entries) {
    if (!entries || !entries.length) {
      return `<div class="rf-help">${this._t("overview_log_empty")}</div>`;
    }
    if (!this._floors || !this._floors.length) {
      return this._renderDeviceLogEntries(entries);
    }

    const groups = new Map(); // floor_id|"__none__" -> entries[]
    entries.forEach((e) => {
      const floor = this._floorForRoom(e.room_id);
      const key = floor ? floor.floor_id : "__none__";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    });

    const orderedFloors = [...this._floors].sort((a, b) => {
      const av = a.level ?? Number.MAX_SAFE_INTEGER;
      const bv = b.level ?? Number.MAX_SAFE_INTEGER;
      return av - bv;
    });

    let html = "";
    orderedFloors.forEach((floor) => {
      const floorEntries = groups.get(floor.floor_id);
      if (!floorEntries || !floorEntries.length) return;
      html += `
        <div class="rf-log-floor-header">${icon(floor.icon || "mdi:floor-plan")}${floor.name}</div>
        ${this._renderDeviceLogEntries(floorEntries)}
      `;
    });
    const noFloorEntries = groups.get("__none__");
    if (noFloorEntries && noFloorEntries.length) {
      html += `
        <div class="rf-log-floor-header">${icon("mdi:help-circle-outline")}${this._t("no_floor_label")}</div>
        ${this._renderDeviceLogEntries(noFloorEntries)}
      `;
    }
    return html;
  }

  _renderDeviceLogEntries(entries) {
    return this._renderLogList(
      entries,
      (e) => `
        <b>${e.room_name}</b> · ${e.device_name} → ${e.state_label}
        <span class="rf-badge">${e.period_name}</span>
        <span class="rf-badge">${this._logSourceLabel(e.source)}</span>
      `
    );
  }

  _renderLogList(entries, describeFn) {
    if (!entries || !entries.length) {
      return `<div class="rf-help">${this._t("overview_log_empty")}</div>`;
    }
    return `
      <div class="rf-log-list">
        ${entries
          .map(
            (e) => `
              <div class="rf-log-row">
                <span class="rf-log-time">${this._formatLogTime(e.time)}</span>
                <span>${describeFn(e)}</span>
              </div>
            `
          )
          .join("")}
      </div>
    `;
  }

  // Motion/humidity indicators for the Overview status row - a room can
  // reference a shared motion_sensors definition from several devices
  // (across different periods, even), so this collects every distinct
  // definition actually in use rather than assuming one-per-room.
  _roomMotionIndicatorsHtml(room) {
    const defIds = new Set();
    (room.devices || []).forEach((d) => {
      Object.values(d.control || {}).forEach((c) => {
        if (c && c.mode === "motion" && c.motion_sensor_id) defIds.add(c.motion_sensor_id);
      });
    });
    if (!defIds.size) return "";
    return Array.from(defIds)
      .map((id) => this._findMotionSensor(id))
      .filter(Boolean)
      .map((def) => {
        const motionTrigger = (def.triggers || []).find((t) => (t.type || "motion") === "motion");
        const humidityTrigger = (def.triggers || []).find((t) => t.type === "threshold_above" || t.type === "threshold_rise");
        let html = "";
        if (motionTrigger && motionTrigger.entity_id) {
          const st = this._hass && this._hass.states[motionTrigger.entity_id];
          const active = !!st && st.state === "on";
          const label = st ? st.state : this._t("status_unavailable");
          html += `<span class="rf-status-icon ${active ? "rf-on" : "rf-off"}" data-live-motion="${motionTrigger.entity_id}" title="${def.name}: ${label}">${icon(active ? "mdi:motion-sensor" : "mdi:motion-sensor-off")}</span>`;
        }
        if (humidityTrigger && humidityTrigger.entity_id) {
          const st = this._hass && this._hass.states[humidityTrigger.entity_id];
          const raw = st ? parseFloat(st.state) : NaN;
          const label = Number.isFinite(raw) ? `${Math.round(raw)}%` : this._t("status_unavailable");
          const active = Number.isFinite(raw) && raw > (humidityTrigger.threshold ?? 100);
          html += `<span class="rf-status-chip ${active ? "rf-on" : ""}" data-live-humidity="${humidityTrigger.entity_id}|${humidityTrigger.threshold ?? 100}" title="${def.name}: ${label}">${icon("mdi:water-percent")}<span data-live-humidity-text>${label}</span></span>`;
        }
        return html;
      })
      .join("");
  }

  // Remaining time until an ISO timestamp, as "m:ss" (clamped at 0:00 -
  // never negative, in case a tick lands just after the actual server-
  // side fire time).
  _formatCountdown(iso) {
    const totalSeconds = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000));
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  // House/floor/room status text as sent by ws_get_dashboard: a real
  // condition or period name comes through as-is (already the text the
  // user configured/RoomFlow resolved), but away/weekend/no-name-active
  // comes through as one of __init__.py's STATUS_SENTINEL_* markers,
  // since the backend has no notion of the viewer's language - translate
  // those here the same way period/condition names are already
  // language-specific by the time they arrive.
  _displayStatusText(raw) {
    if (raw === "__status_active__") return this._t("status_active");
    if (raw === "__status_away__") return this._t("status_away");
    if (raw === "__status_weekend__") return this._t("status_weekend");
    return raw;
  }

  // A live countdown chip per device currently counting down to a
  // motion-triggered dim or off (see motion_timers in ws_get_dashboard/
  // _schedule_motion_off) - "Dims in 4:32" / "Turns off in 1:15". The
  // actual ticking is DOM-only (_tickMotionTimers), driven by the
  // interval started in connectedCallback - data-fires-at carries the
  // absolute target time so each tick is a fresh computation, not a
  // running subtraction that could drift.
  _motionTimersHtml(timers) {
    if (!timers || !timers.length) return "";
    return timers
      .map((timer) => {
        const labelKey = timer.next_action === "dim" ? "motion_timer_dim" : "motion_timer_off";
        const label = this._t(labelKey, { time: this._formatCountdown(timer.fires_at) });
        return `<span class="rf-status-chip rf-on" data-live-motion-timer data-fires-at="${timer.fires_at}" data-next-action="${timer.next_action}" title="${timer.name}">${icon(timer.next_action === "dim" ? "mdi:brightness-4" : "mdi:power")}<span data-live-motion-timer-text>${label}</span></span>`;
      })
      .join("");
  }

  // Refreshes every [data-live-motion-timer] chip's remaining time in
  // place, once a second (see connectedCallback) - cheap enough to run
  // unconditionally rather than only while the Overview tab is active.
  // Once one reaches 0:00, the room/device behind it is about to change
  // server-side (dim, or off) - reload the dashboard once to pick up
  // whatever comes next (another timer, or none) instead of guessing.
  //
  // That reload-on-expiry only ever catches a timer *this page already
  // knows about* running out - it does nothing for a motion event that
  // starts a brand new timer while the Overview tab just sits there
  // (get_dashboard is otherwise only fetched on tab-click or the manual
  // refresh button), so a countdown that starts after the tab was
  // already open would silently never appear. Poll every ~20s as well,
  // while Overview is actually the visible tab, to catch that case too.
  _tickMotionTimers() {
    let anyExpired = false;
    this.querySelectorAll("[data-live-motion-timer]").forEach((el) => {
      const firesAt = el.getAttribute("data-fires-at");
      const remaining = new Date(firesAt).getTime() - Date.now();
      if (remaining <= 0) anyExpired = true;
      const textEl = el.querySelector("[data-live-motion-timer-text]");
      if (!textEl) return;
      const nextAction = el.getAttribute("data-next-action");
      const labelKey = nextAction === "dim" ? "motion_timer_dim" : "motion_timer_off";
      textEl.textContent = this._t(labelKey, { time: this._formatCountdown(firesAt) });
    });
    this._motionTimerTicks = (this._motionTimerTicks || 0) + 1;
    const isOverview = this._activeRoomId === "__overview__";
    if (isOverview && (anyExpired || this._motionTimerTicks % 20 === 0)) this._loadDashboard();
    else if (!isOverview && this._motionTimerTicks % 20 === 0 && this.querySelector("[data-cond-live]")) this._loadDashboard();
  }

  // One room's status row (icon/name, resolved status text, live device/
  // motion icons) - shared by every grouping _renderOverviewTab's status
  // card uses (per floor, or the flat fallback with no floors set up).
  _renderRoomStatusRow(room, scheduleById, roomStatusById, roomMotionTimersById) {
    const schedule = scheduleById[room.schedule_id || DEFAULT_SCHEDULE_ID];
    const roomStatusText = this._displayStatusText(roomStatusById[room.id] ?? (schedule ? schedule.period_name : "-"));
    const iconsHtml = (room.devices || [])
      .map((d) => {
        const deviceKey = `${room.id}:${d.entity_id}`;
        const statusClass = this._liveStatusClass(d);
        const statusText = this._liveStatusText(d);
        return `<span class="rf-status-icon ${statusClass}" data-live-status-icon="${deviceKey}" title="${d.name}: ${statusText}">${icon(this._deviceHeaderIcon(d))}</span>`;
      })
      .join("");
    const motionIconsHtml = this._roomMotionIndicatorsHtml(room);
    const motionTimersHtml = this._motionTimersHtml(roomMotionTimersById[room.id]);
    return `
      <div class="rf-status-row">
        <div style="display:flex;align-items:center;gap:8px;font-weight:600">${icon(this._roomIcon(room))}${room.name}</div>
        <div style="opacity:0.8;font-size:0.9em">${roomStatusText}</div>
        <div class="rf-status-icon-row">${iconsHtml}${motionIconsHtml}${motionTimersHtml}${iconsHtml || motionIconsHtml || motionTimersHtml ? "" : "-"}</div>
      </div>
    `;
  }

  // One "Current status" card, merging the house/floor status with each
  // room's - a house row, then each floor's own status row immediately
  // followed by that floor's rooms (so it reads as one hierarchy: house
  // -> floor -> room), then any room with no floor assignment at the
  // end. Falls back to a flat room list (no house/floor rows at all) if
  // this HA instance has no floors configured yet.
  _renderCurrentStatusCard() {
    const rooms = this._config_data.rooms || [];
    const dash = this._dashboard || { schedules: [], floor_status: [], room_status: [] };
    const scheduleById = Object.fromEntries((dash.schedules || []).map((s) => [s.id, s]));
    const roomStatusById = Object.fromEntries((dash.room_status || []).map((r) => [r.room_id, r.status]));
    const roomMotionTimersById = Object.fromEntries(
      (dash.room_status || []).map((r) => [r.room_id, r.motion_timers || []])
    );

    if (!rooms.length) {
      return `<div class="rf-help">${this._t("overview_no_rooms")}</div>`;
    }

    if (!this._floors || !this._floors.length) {
      return rooms.map((room) => this._renderRoomStatusRow(room, scheduleById, roomStatusById, roomMotionTimersById)).join("");
    }

    const floorStatusById = Object.fromEntries((dash.floor_status || []).map((f) => [f.floor_id, f.status]));
    const roomsByFloor = new Map(); // floor_id|"__none__" -> rooms[]
    rooms.forEach((room) => {
      const floor = this._floorForRoom(room.id);
      const key = floor ? floor.floor_id : "__none__";
      if (!roomsByFloor.has(key)) roomsByFloor.set(key, []);
      roomsByFloor.get(key).push(room);
    });

    const orderedFloors = [...this._floors].sort((a, b) => {
      const av = a.level ?? Number.MAX_SAFE_INTEGER;
      const bv = b.level ?? Number.MAX_SAFE_INTEGER;
      return av - bv;
    });

    let html = `
      <div class="rf-status-row">
        <div style="display:flex;align-items:center;gap:8px;font-weight:600">${icon("mdi:home-city-outline")}${this._t("house_conditions_header")}</div>
        <div style="opacity:0.8;font-size:0.9em">${this._displayStatusText(dash.house_status ?? "-")}</div>
      </div>
    `;
    orderedFloors.forEach((floor) => {
      const floorRooms = roomsByFloor.get(floor.floor_id);
      html += `
        <div class="rf-status-row">
          <div style="display:flex;align-items:center;gap:8px;font-weight:600">${icon(floor.icon || "mdi:floor-plan")}${floor.name}</div>
          <div style="opacity:0.8;font-size:0.9em">${this._displayStatusText(floorStatusById[floor.floor_id] ?? "-")}</div>
        </div>
      `;
      if (floorRooms) {
        html += `<div class="rf-status-room-group">${floorRooms
          .map((room) => this._renderRoomStatusRow(room, scheduleById, roomStatusById, roomMotionTimersById))
          .join("")}</div>`;
      }
    });
    const noFloorRooms = roomsByFloor.get("__none__");
    if (noFloorRooms && noFloorRooms.length) {
      html += `
        <div class="rf-log-floor-header">${icon("mdi:help-circle-outline")}${this._t("no_floor_label")}</div>
        ${noFloorRooms.map((room) => this._renderRoomStatusRow(room, scheduleById, roomStatusById, roomMotionTimersById)).join("")}
      `;
    }
    return html;
  }

  _renderOverviewTab() {
    const dash = this._dashboard || { schedules: [], device_log: [], period_log: [] };

    const currentStatusHtml = this._renderCurrentStatusCard();
    const deviceLogHtml = this._renderDeviceLogByFloor(dash.device_log);

    const periodLogHtml = this._renderLogList(
      dash.period_log,
      (e) => `
        <b>${e.schedule_name}</b> → ${e.period_name}
        <span class="rf-badge">${this._logSourceLabel(e.source)}</span>
      `
    );

    return `
      ${this._pageHeader("mdi:view-dashboard-outline", this._t("tab_overview"), this._t("overview_sub"))}
      <div class="rf-card">
        <div class="rf-card-title">
          ${icon("mdi:list-status")}${this._t("overview_status_header")}
          <button class="rf-icon-btn" style="margin-left:auto" data-refresh-dashboard title="${this._t("overview_refresh")}">${icon("mdi:refresh")}</button>
        </div>
        ${currentStatusHtml}
      </div>
      ${this._renderForcePeriodCard(dash.schedules || [])}
      <div class="rf-card">
        <div class="rf-card-title">${icon("mdi:swap-horizontal")}${this._t("overview_device_log_header")}</div>
        ${deviceLogHtml}
      </div>
      <div class="rf-card">
        <div class="rf-card-title">${icon("mdi:clock-outline")}${this._t("overview_period_log_header")}</div>
        ${periodLogHtml}
      </div>
    `;
  }

  // "Force period": hold a schedule in a chosen period until its own
  // conditions move on (roomflow/force_period, see force_schedule_period
  // in __init__.py), or release an active hold.
  _renderForcePeriodCard(schedules) {
    if (!schedules.length) return "";
    const rows = schedules
      .map((s) => {
        const periods = s.periods || [];
        const selected = s.override_period_id || s.period_id;
        const options = periods
          .map((p) => `<option value="${escapeAttr(p.id)}" ${p.id === selected ? "selected" : ""}>${escapeHtml(p.name)}</option>`)
          .join("");
        const active = s.override_period_id
          ? `<span class="rf-badge">${icon("mdi:lock-clock")}${escapeHtml(this._t("force_period_active", { period: s.period_name || s.override_period_id }))}</span>
             <button class="rf-btn rf-btn-flat" data-clear-forced-period="${escapeAttr(s.id)}">${icon("mdi:lock-open-variant-outline")}${this._t("force_period_clear")}</button>`
          : "";
        return `
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px">
            ${schedules.length > 1 ? `<b>${escapeHtml(s.name)}</b>` : ""}
            <select data-force-period-select="${escapeAttr(s.id)}">${options}</select>
            <button class="rf-btn" data-force-period="${escapeAttr(s.id)}">${icon("mdi:clock-fast")}${this._t("force_period_button")}</button>
            ${active}
          </div>`;
      })
      .join("");
    return `
      <div class="rf-card">
        <div class="rf-card-title">${icon("mdi:clock-fast")}${this._t("force_period_header")}</div>
        <div class="rf-help" style="margin-top:0">${this._t("force_period_help")}</div>
        ${rows}
      </div>`;
  }

  _runBusyButton(btn, promise) {
    const original = btn.innerHTML;
    btn.textContent = this._t("applying");
    btn.disabled = true;
    return promise
      .then(() => {
        btn.textContent = this._t("done");
      })
      .catch((err) => {
        console.error("RoomFlow:", err);
        btn.textContent = (err && err.message) || "Error";
      })
      .finally(() => {
        setTimeout(() => {
          btn.innerHTML = original;
          btn.disabled = false;
          this._loadDashboard();
        }, 1200);
      });
  }

  // ---------- Backup (export / import) ----------

  _exportConfig() {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const blob = new Blob([JSON.stringify(this._config_data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `roomflow-config-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async _importConfigFile(file) {
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (err) {
      alert(this._t("backup_import_invalid"));
      return;
    }
    // Accept a raw export, or a roomflow/get_config websocket result
    // wrapped as {"result": {...}}.
    if (parsed && parsed.result && Array.isArray(parsed.result.rooms)) parsed = parsed.result;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.rooms)) {
      alert(this._t("backup_import_invalid"));
      return;
    }
    const msg = this._t("backup_import_confirm", { file: file.name, rooms: parsed.rooms.length });
    if (!confirm(msg)) return;
    // A pending debounced save of the old config must not land on top.
    if (this._saveTimeout) clearTimeout(this._saveTimeout);
    try {
      await this._hass.callWS({ type: "roomflow/save_config", config: parsed });
    } catch (err) {
      console.error("RoomFlow: import failed", err);
      alert(this._t("backup_import_failed", { error: (err && err.message) || err }));
      return;
    }
    await this._loadAll();
    alert(this._t("backup_import_done"));
  }

  _renderBackupSection() {
    return `
      <div style="margin-top:16px;border-top:1px solid var(--divider-color);padding-top:12px">
        <div class="rf-section-title">${icon("mdi:backup-restore")}${this._t("backup_header")}</div>
        <div class="rf-help">${this._t("backup_help")}</div>
        <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="rf-btn" id="export-config-btn">${icon("mdi:download")}${this._t("backup_export")}</button>
          <button class="rf-btn rf-btn-flat" id="import-config-btn">${icon("mdi:upload")}${this._t("backup_import")}</button>
          <input type="file" id="import-config-file" accept="application/json,.json" style="display:none" />
        </div>
      </div>`;
  }

  _updateLiveStatusTexts() {
    this.querySelectorAll("[data-season-toggle]").forEach((el) => {
      const season = (this._config_data.seasons || []).find((s) => s.id === el.getAttribute("data-season-toggle"));
      const st = season && this._hass && this._hass.states[season.entity_id];
      el.checked = !!st && st.state === "on";
    });
    this.querySelectorAll("[data-live-status]").forEach((el) => {
      const { roomId, entityId } = parseDeviceKey(el.getAttribute("data-live-status"));
      const device = this._findDevice(roomId, entityId);
      if (device) {
        el.textContent = this._liveStatusText(device);
        el.className = `rf-badge ${this._liveStatusClass(device)}`.trim();
      }
    });
    this.querySelectorAll("[data-live-avatar]").forEach((el) => {
      const { roomId, entityId } = parseDeviceKey(el.getAttribute("data-live-avatar"));
      const device = this._findDevice(roomId, entityId);
      if (device) el.className = `rf-device-avatar ${this._liveStatusClass(device)}`.trim();
    });
    this.querySelectorAll("[data-live-status-icon]").forEach((el) => {
      const { roomId, entityId } = parseDeviceKey(el.getAttribute("data-live-status-icon"));
      const device = this._findDevice(roomId, entityId);
      if (device) {
        el.className = `rf-status-icon ${this._liveStatusClass(device)}`.trim();
        el.title = `${device.name}: ${this._liveStatusText(device)}`;
      }
    });
    this.querySelectorAll("[data-live-motion]").forEach((el) => {
      const entityId = el.getAttribute("data-live-motion");
      const st = this._hass && this._hass.states[entityId];
      const active = !!st && st.state === "on";
      el.className = `rf-status-icon ${active ? "rf-on" : "rf-off"}`;
      const iconEl = el.querySelector("ha-icon");
      if (iconEl) iconEl.setAttribute("icon", active ? "mdi:motion-sensor" : "mdi:motion-sensor-off");
    });
    this.querySelectorAll("[data-live-humidity]").forEach((el) => {
      const [entityId, thresholdStr] = el.getAttribute("data-live-humidity").split("|");
      const st = this._hass && this._hass.states[entityId];
      const raw = st ? parseFloat(st.state) : NaN;
      const active = Number.isFinite(raw) && raw > parseFloat(thresholdStr);
      const label = Number.isFinite(raw) ? `${Math.round(raw)}%` : this._t("status_unavailable");
      el.className = `rf-status-chip ${active ? "rf-on" : ""}`.trim();
      const textEl = el.querySelector("[data-live-humidity-text]");
      if (textEl) textEl.textContent = label;
    });
  }

  // ---------- Event delegation ----------

  _onClick(e) {
    const roomTab = e.target.closest("[data-room-tab]");
    if (roomTab) {
      this._activeRoomId = roomTab.getAttribute("data-room-tab");
      this._render();
      if (this._activeRoomId === "__overview__" || this._activeRoomId === "__buttons__" || this.querySelector("[data-cond-live]")) {
        this._loadDashboard();
      }
      return;
    }

    const forcePeriodBtn = e.target.closest("[data-force-period]");
    if (forcePeriodBtn) {
      const scheduleId = forcePeriodBtn.getAttribute("data-force-period");
      const select = [...this.querySelectorAll("[data-force-period-select]")].find(
        (el) => el.getAttribute("data-force-period-select") === scheduleId
      );
      if (!select) return;
      this._runBusyButton(
        forcePeriodBtn,
        this._hass.callWS({ type: "roomflow/force_period", schedule_id: scheduleId, period_id: select.value })
      );
      return;
    }

    const clearForcedBtn = e.target.closest("[data-clear-forced-period]");
    if (clearForcedBtn) {
      this._runBusyButton(
        clearForcedBtn,
        this._hass.callWS({
          type: "roomflow/clear_forced_period",
          schedule_id: clearForcedBtn.getAttribute("data-clear-forced-period"),
        })
      );
      return;
    }

    if (e.target.closest("#export-config-btn")) {
      this._exportConfig();
      return;
    }

    if (e.target.closest("#import-config-btn")) {
      const input = this.querySelector("#import-config-file");
      if (input) {
        input.value = "";
        input.onchange = () => {
          if (input.files && input.files[0]) this._importConfigFile(input.files[0]);
        };
        input.click();
      }
      return;
    }

    const refreshDashboardBtn = e.target.closest("[data-refresh-dashboard]");
    if (refreshDashboardBtn) {
      this._loadDashboard();
      return;
    }

    const duplicateRoomBtn = e.target.closest("[data-duplicate-room]");
    if (duplicateRoomBtn) {
      this._duplicateRoom(duplicateRoomBtn.getAttribute("data-duplicate-room"));
      return;
    }

    const removeRoomBtn = e.target.closest("[data-remove-room]");
    if (removeRoomBtn) {
      this._removeRoom(removeRoomBtn.getAttribute("data-remove-room"));
      return;
    }

    const removeDeviceBtn = e.target.closest("[data-remove-device]");
    if (removeDeviceBtn) {
      const [roomId, entityId] = removeDeviceBtn.getAttribute("data-remove-device").split("|");
      this._removeDevice(roomId, entityId);
      return;
    }

    const setDeviceEntityBtn = e.target.closest("[data-set-device-entity]");
    if (setDeviceEntityBtn) {
      const [roomId, placeholderEntityId] = setDeviceEntityBtn.getAttribute("data-set-device-entity").split("|");
      const select = setDeviceEntityBtn.closest(".rf-device-assign").querySelector("[data-assign-entity-select]");
      if (!select.value) {
        this._flashFieldError(select);
        return;
      }
      this._setDeviceEntity(roomId, placeholderEntityId, select.value);
      return;
    }

    // Collapse/expand a device card - checked after data-remove-device
    // above so clicking the remove button (which lives inside this same
    // header) removes the device instead of also toggling the card.
    const variantEnable = e.target.closest("[data-variant-enable], [data-variant-disable]");
    if (variantEnable) {
      const enable = variantEnable.hasAttribute("data-variant-enable");
      const [deviceKey, period, variant] = variantEnable
        .getAttribute(enable ? "data-variant-enable" : "data-variant-disable")
        .split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device && device.behaviors[period]) {
        if (!device.behaviors[period][variant]) {
          device.behaviors[period][variant] = emptyVariant(device.behaviors[period].default, true);
        }
        device.behaviors[period][variant].enabled = enable;
        this._scheduleSave();
        this._render();
      }
      return;
    }

    const deviceMore = e.target.closest("[data-device-more]");
    if (deviceMore) {
      if (!this._openDeviceMore) this._openDeviceMore = {};
      const key = deviceMore.getAttribute("data-device-more");
      this._openDeviceMore[key] = !this._openDeviceMore[key];
      this._render();
      return;
    }

    const blockToggle = e.target.closest("[data-block-toggle]");
    if (blockToggle) {
      const key = blockToggle.getAttribute("data-block-toggle");
      if (!this._openBlocks) this._openBlocks = {};
      const current = this._openBlocks[key] ?? blockToggle.getAttribute("data-block-default") === "1";
      this._openBlocks[key] = !current;
      this._render();
      return;
    }

    const deviceToggle = e.target.closest("[data-device-toggle]");
    if (deviceToggle) {
      const deviceKey = deviceToggle.getAttribute("data-device-toggle");
      this._openDevices[deviceKey] = !this._openDevices[deviceKey];
      this._render();
      return;
    }

    const periodTab = e.target.closest("[data-tab]");
    if (periodTab) {
      const [deviceKey, period] = periodTab.getAttribute("data-tab").split("|");
      this._activeTab[deviceKey] = period;
      this._render();
      return;
    }

    // Room-level period tab: switches every device in the room to the same
    // period at once, so their Default/Weekend/Away/etc. boxes are all
    // visible side by side for that one period without opening each device
    // individually.
    const roomPeriodTab = e.target.closest("[data-room-period-tab]");
    if (roomPeriodTab) {
      const [roomId, period] = roomPeriodTab.getAttribute("data-room-period-tab").split("|");
      this._activeRoomPeriod[roomId] = period;
      const room = (this._config_data.rooms || []).find((r) => r.id === roomId);
      (room?.devices || []).forEach((d) => {
        this._activeTab[`${roomId}:${d.entity_id}`] = period;
      });
      this._render();
      return;
    }

    const removeTriggerBtn = e.target.closest("[data-remove-motion-trigger]");
    if (removeTriggerBtn) {
      const [definitionId, triggerId] = removeTriggerBtn.getAttribute("data-remove-motion-trigger").split("|");
      this._removeMotionTrigger(definitionId, triggerId);
      return;
    }

    const addMotionBtn = e.target.closest("[data-add-motion-trigger]");
    if (addMotionBtn) {
      const [definitionId, type] = addMotionBtn.getAttribute("data-add-motion-trigger").split("|");
      this._addMotionTrigger(definitionId, type);
      return;
    }

    const removeMotionSensorBtn = e.target.closest("[data-remove-motion-sensor]");
    if (removeMotionSensorBtn) {
      this._removeMotionSensorDefinition(removeMotionSensorBtn.getAttribute("data-remove-motion-sensor"));
      return;
    }

    if (e.target.closest("#add-motion-sensor-btn")) {
      const nameInput = this.querySelector("#new-motion-sensor-name");
      const name = nameInput ? nameInput.value.trim() : "";
      this._addMotionSensorDefinition(name);
      return;
    }

    const addConditionBtn = e.target.closest("[data-add-custom-condition]");
    if (addConditionBtn) {
      this._addCustomCondition(addConditionBtn.getAttribute("data-add-custom-condition"));
      return;
    }

    const removeConditionBtn = e.target.closest("[data-remove-custom-condition]");
    if (removeConditionBtn) {
      const [roomId, conditionId] = removeConditionBtn.getAttribute("data-remove-custom-condition").split("|");
      this._removeCustomCondition(roomId, conditionId);
      return;
    }

    const createConditionInputBtn = e.target.closest("[data-create-condition-input]");
    if (createConditionInputBtn) {
      const [roomId, conditionId] = createConditionInputBtn.getAttribute("data-create-condition-input").split("|");
      this._createConditionInputBoolean("room", roomId, conditionId);
      return;
    }

    const moveConditionUpBtn = e.target.closest("[data-move-custom-condition-up]");
    if (moveConditionUpBtn) {
      const [roomId, conditionId] = moveConditionUpBtn.getAttribute("data-move-custom-condition-up").split("|");
      this._moveCustomCondition(roomId, conditionId, "up");
      return;
    }

    const moveConditionDownBtn = e.target.closest("[data-move-custom-condition-down]");
    if (moveConditionDownBtn) {
      const [roomId, conditionId] = moveConditionDownBtn.getAttribute("data-move-custom-condition-down").split("|");
      this._moveCustomCondition(roomId, conditionId, "down");
      return;
    }

    const seasonLabelToggle = e.target.closest("[data-season-label-toggle]");
    if (seasonLabelToggle) {
      const key = seasonLabelToggle.getAttribute("data-season-label-toggle");
      this._openSeasonLabels[key] = !this._openSeasonLabels[key];
      this._render();
      return;
    }

    if (e.target.closest("#add-season-btn")) {
      const nameInput = this.querySelector("#new-season-name");
      this._addSeason(nameInput ? nameInput.value.trim() : "");
      return;
    }

    const removeSeasonBtn = e.target.closest("[data-remove-season]");
    if (removeSeasonBtn) {
      this._removeSeason(removeSeasonBtn.getAttribute("data-remove-season"));
      return;
    }

    const moveSeasonUpBtn = e.target.closest("[data-move-season-up]");
    if (moveSeasonUpBtn) {
      this._moveSeason(moveSeasonUpBtn.getAttribute("data-move-season-up"), "up");
      return;
    }

    const moveSeasonDownBtn = e.target.closest("[data-move-season-down]");
    if (moveSeasonDownBtn) {
      this._moveSeason(moveSeasonDownBtn.getAttribute("data-move-season-down"), "down");
      return;
    }

    if (e.target.closest("[data-add-house-condition]")) {
      this._addHouseCondition();
      return;
    }

    const removeHouseConditionBtn = e.target.closest("[data-remove-house-condition]");
    if (removeHouseConditionBtn) {
      this._removeHouseCondition(removeHouseConditionBtn.getAttribute("data-remove-house-condition"));
      return;
    }

    const createHouseConditionInputBtn = e.target.closest("[data-create-house-condition-input]");
    if (createHouseConditionInputBtn) {
      this._createConditionInputBoolean(
        "house",
        null,
        createHouseConditionInputBtn.getAttribute("data-create-house-condition-input")
      );
      return;
    }

    const moveHouseConditionUpBtn = e.target.closest("[data-move-house-condition-up]");
    if (moveHouseConditionUpBtn) {
      this._moveHouseCondition(moveHouseConditionUpBtn.getAttribute("data-move-house-condition-up"), "up");
      return;
    }

    const moveHouseConditionDownBtn = e.target.closest("[data-move-house-condition-down]");
    if (moveHouseConditionDownBtn) {
      this._moveHouseCondition(moveHouseConditionDownBtn.getAttribute("data-move-house-condition-down"), "down");
      return;
    }

    const addFloorConditionBtn = e.target.closest("[data-add-floor-condition]");
    if (addFloorConditionBtn) {
      this._addFloorCondition(addFloorConditionBtn.getAttribute("data-add-floor-condition"));
      return;
    }

    const removeFloorConditionBtn = e.target.closest("[data-remove-floor-condition]");
    if (removeFloorConditionBtn) {
      this._removeFloorCondition(removeFloorConditionBtn.getAttribute("data-remove-floor-condition"));
      return;
    }

    const createFloorConditionInputBtn = e.target.closest("[data-create-floor-condition-input]");
    if (createFloorConditionInputBtn) {
      this._createConditionInputBoolean(
        "floor",
        null,
        createFloorConditionInputBtn.getAttribute("data-create-floor-condition-input")
      );
      return;
    }

    const moveFloorConditionUpBtn = e.target.closest("[data-move-floor-condition-up]");
    if (moveFloorConditionUpBtn) {
      this._moveFloorCondition(moveFloorConditionUpBtn.getAttribute("data-move-floor-condition-up"), "up");
      return;
    }

    const moveFloorConditionDownBtn = e.target.closest("[data-move-floor-condition-down]");
    if (moveFloorConditionDownBtn) {
      this._moveFloorCondition(moveFloorConditionDownBtn.getAttribute("data-move-floor-condition-down"), "down");
      return;
    }

    if (e.target.closest("[data-add-schedule]")) {
      this._addSchedule();
      return;
    }

    const removeScheduleBtn = e.target.closest("[data-remove-schedule]");
    if (removeScheduleBtn) {
      this._removeSchedule(removeScheduleBtn.getAttribute("data-remove-schedule"));
      return;
    }

    const addPeriodBtn = e.target.closest("[data-add-period]");
    if (addPeriodBtn) {
      this._addPeriod(addPeriodBtn.getAttribute("data-add-period"));
      return;
    }

    const removePeriodBtn = e.target.closest("[data-remove-period]");
    if (removePeriodBtn) {
      const [scheduleId, periodId] = removePeriodBtn.getAttribute("data-remove-period").split("|");
      this._removePeriod(scheduleId, periodId);
      return;
    }

    const movePeriodUpBtn = e.target.closest("[data-move-period-up]");
    if (movePeriodUpBtn) {
      const [scheduleId, periodId] = movePeriodUpBtn.getAttribute("data-move-period-up").split("|");
      this._movePeriod(scheduleId, periodId, "up");
      return;
    }

    const movePeriodDownBtn = e.target.closest("[data-move-period-down]");
    if (movePeriodDownBtn) {
      const [scheduleId, periodId] = movePeriodDownBtn.getAttribute("data-move-period-down").split("|");
      this._movePeriod(scheduleId, periodId, "down");
      return;
    }

    const addConditionGroupBtn = e.target.closest("[data-add-condition-group]");
    if (addConditionGroupBtn) {
      const [scheduleId, periodId] = addConditionGroupBtn.getAttribute("data-add-condition-group").split("|");
      this._addConditionGroup(scheduleId, periodId);
      return;
    }

    const removeConditionGroupBtn = e.target.closest("[data-remove-condition-group]");
    if (removeConditionGroupBtn) {
      const [scheduleId, periodId, groupId] = removeConditionGroupBtn.getAttribute("data-remove-condition-group").split("|");
      this._removeConditionGroup(scheduleId, periodId, groupId);
      return;
    }

    const removePeriodConditionBtn = e.target.closest("[data-remove-condition]");
    if (removePeriodConditionBtn) {
      const [scheduleId, periodId, groupId, conditionId] = removePeriodConditionBtn.getAttribute("data-remove-condition").split("|");
      this._removeCondition(scheduleId, periodId, groupId, conditionId);
      return;
    }

    const removeButtonTriggerBtn = e.target.closest("[data-remove-button-trigger]");
    if (removeButtonTriggerBtn) {
      this._removeButtonTrigger(removeButtonTriggerBtn.getAttribute("data-remove-button-trigger"));
      return;
    }

    const copyButtonTriggerBtn = e.target.closest("[data-copy-button-trigger]");
    if (copyButtonTriggerBtn) {
      this._copyButtonTrigger(copyButtonTriggerBtn.getAttribute("data-copy-button-trigger"));
      return;
    }

    const setTriggerSourceBtn = e.target.closest("[data-set-trigger-source]");
    if (setTriggerSourceBtn) {
      this._newTriggerSource = setTriggerSourceBtn.getAttribute("data-set-trigger-source");
      this._render();
      return;
    }

    if (e.target.closest("#toggle-import-trigger-btn")) {
      this._importTriggerOpen = !this._importTriggerOpen;
      this._render();
      return;
    }

    if (e.target.closest("#confirm-import-trigger-btn")) {
      const textarea = this.querySelector("#import-trigger-text");
      if (!this._importButtonTrigger(textarea.value.trim())) {
        this._flashFieldError(textarea);
      }
      return;
    }

    if (e.target.closest("#add-button-trigger-btn")) {
      const nameInput = this.querySelector("#new-trigger-name");
      const clickTypeSelect = this.querySelector("#new-trigger-click-type");
      const name = nameInput.value.trim();

      if (this._newTriggerSource === "event") {
        const profileSelect = this.querySelector("#new-trigger-profile");
        const profileId = profileSelect.value;
        const profile = EVENT_DEVICE_PROFILES[profileId];
        const eventMatch = {};
        let missingInput = null;
        profile.match_fields.forEach((field) => {
          const input = this.querySelector(`[data-new-trigger-match="${field}"]`);
          const value = input.value.trim();
          if (!value) missingInput = input;
          eventMatch[field] = field === "channel" ? parseInt(value, 10) : value;
        });
        if (missingInput) {
          this._flashFieldError(missingInput);
          return;
        }
        this._addEventButtonTrigger(name, profileId, eventMatch, clickTypeSelect.value);
        nameInput.value = "";
        profile.match_fields.forEach((field) => {
          this.querySelector(`[data-new-trigger-match="${field}"]`).value = "";
        });
        return;
      }

      const entityInput = this.querySelector("#new-trigger-entity");
      const entityId = entityInput.value.trim();
      if (!entityId) {
        this._flashFieldError(entityInput);
        return;
      }
      const thresholdCheckbox = this.querySelector("#new-trigger-custom-threshold");
      const thresholdInput = this.querySelector("#new-trigger-threshold-ms");
      const longPressMs =
        thresholdCheckbox && thresholdCheckbox.checked && thresholdInput
          ? parseInt(thresholdInput.value, 10) || null
          : null;
      this._addButtonTrigger(name, entityId, clickTypeSelect.value, longPressMs);
      nameInput.value = "";
      entityInput.value = "";
      return;
    }

    const removeRoomButtonBtn = e.target.closest("[data-remove-room-button]");
    if (removeRoomButtonBtn) {
      const [roomId, buttonId] = removeRoomButtonBtn.getAttribute("data-remove-room-button").split("|");
      this._removeRoomButton(roomId, buttonId);
      return;
    }

    const addRoomButtonBtn = e.target.closest("[data-add-room-button]");
    if (addRoomButtonBtn) {
      const roomId = addRoomButtonBtn.getAttribute("data-add-room-button");
      const wrap = addRoomButtonBtn.closest(".rf-room-button-add");
      const triggerSelect = wrap.querySelector('[data-field="trigger"]');
      const actionSelect = wrap.querySelector('[data-field="action"]');
      const periodSelect = wrap.querySelector('[data-field="period"]');
      const conditionSelect = wrap.querySelector('[data-field="condition"]');
      if (!triggerSelect.value) {
        this._flashFieldError(triggerSelect);
        return;
      }
      if (actionSelect.value === "toggle_condition" && conditionSelect && !conditionSelect.value) {
        this._flashFieldError(conditionSelect);
        return;
      }
      this._addRoomButton(
        roomId,
        triggerSelect.value,
        actionSelect.value,
        periodSelect ? periodSelect.value : null,
        conditionSelect ? conditionSelect.value : null
      );
      return;
    }

    const removeDeviceButtonBtn = e.target.closest("[data-remove-device-button]");
    if (removeDeviceButtonBtn) {
      const [deviceKey, buttonId] = removeDeviceButtonBtn.getAttribute("data-remove-device-button").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      this._removeDeviceButton(roomId, entityId, buttonId);
      return;
    }

    const addDeviceButtonBtn = e.target.closest("[data-add-device-button]");
    if (addDeviceButtonBtn) {
      const deviceKey = addDeviceButtonBtn.getAttribute("data-add-device-button");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const wrap = addDeviceButtonBtn.closest(".rf-device-button-add");
      const triggerSelect = wrap.querySelector('[data-field="trigger"]');
      const actionSelect = wrap.querySelector('[data-field="action"]');
      if (!triggerSelect.value) {
        this._flashFieldError(triggerSelect);
        return;
      }
      this._addDeviceButton(roomId, entityId, triggerSelect.value, actionSelect.value);
      return;
    }

    if (e.target.closest("#add-room-btn")) {
      const areaSelect = this.querySelector("#new-room-area");
      const nameInput = this.querySelector("#new-room-name");
      const scheduleSelect = this.querySelector("#new-room-schedule");
      const areaId = areaSelect.value;
      let name = nameInput.value.trim();
      if (areaId) {
        const area = this._areas.find((a) => a.area_id === areaId);
        name = name || (area ? area.name : "");
      }
      if (!name) return;
      this._addRoom(name, areaId || null, scheduleSelect ? scheduleSelect.value : undefined);
      return;
    }

    if (e.target.closest("#apply-all-btn")) {
      const btn = e.target.closest("#apply-all-btn");
      // Save/restore innerHTML (not textContent) so the button's icon
      // isn't permanently wiped out by the transient text-only feedback.
      const original = btn.innerHTML;
      btn.textContent = this._t("applying");
      btn.disabled = true;
      this._hass.callWS({ type: "roomflow/apply_now" }).finally(() => {
        btn.textContent = this._t("done");
        setTimeout(() => {
          btn.innerHTML = original;
          btn.disabled = false;
        }, 1200);
      });
      return;
    }

    const applyRoomBtn = e.target.closest("[data-apply-room]");
    if (applyRoomBtn) {
      const roomId = applyRoomBtn.getAttribute("data-apply-room");
      const original = applyRoomBtn.innerHTML;
      applyRoomBtn.textContent = this._t("applying");
      applyRoomBtn.disabled = true;
      this._hass
        .callWS({ type: "roomflow/apply_room", room_id: roomId })
        .finally(() => {
          applyRoomBtn.textContent = this._t("done");
          setTimeout(() => {
            applyRoomBtn.innerHTML = original;
            applyRoomBtn.disabled = false;
          }, 1200);
        });
      return;
    }

    const removePersonBtn = e.target.closest("[data-remove-person]");
    if (removePersonBtn) {
      const entityId = removePersonBtn.getAttribute("data-remove-person");
      this._config_data.person_entities = (this._config_data.person_entities || []).filter(
        (p) => p !== entityId
      );
      this._scheduleSave();
      this._render();
      return;
    }

    if (e.target.closest("#add-person-btn")) {
      const input = this.querySelector("#new-person-entity");
      const entityId = input.value.trim();
      if (!entityId) return;
      if (!this._config_data.person_entities) this._config_data.person_entities = [];
      if (!this._config_data.person_entities.includes(entityId)) {
        this._config_data.person_entities.push(entityId);
      }
      this._scheduleSave();
      this._render();
      return;
    }
  }

  _onChange(e) {
    const condNum = e.target.closest("[data-cond-num]");
    if (condNum) {
      const attr = condNum.getAttribute("data-cond-num");
      const field = attr.slice(attr.lastIndexOf("|") + 1);
      const condition = this._conditionByPath(attr.slice(0, attr.lastIndexOf("|")));
      if (!condition) return;
      if (field === "operator") {
        if (condNum.value === "equals") delete condition.operator;
        else condition.operator = condNum.value;
        if (condition.operator) {
          // A sensor comparison has no switch of its own to manage.
          if (condition.managed) condition.entity_id = "";
          condition.managed = false;
          condition.off_when_away = false;
        }
        this._scheduleSave();
        this._render();
        return;
      }
      const val = parseFloat(condNum.value);
      if (Number.isNaN(val)) delete condition[field];
      else condition[field] = val;
      this._scheduleSave();
      return;
    }

    const newDeviceSelect = e.target.closest("[data-new-device]");
    if (newDeviceSelect) {
      const roomId = newDeviceSelect.getAttribute("data-new-device");
      const entityId = newDeviceSelect.value;
      if (entityId) this._addDevice(roomId, entityId);
      return;
    }

    const roomButtonAction = e.target.closest(".rf-room-button-add [data-field=\"action\"]");
    if (roomButtonAction) {
      // Show/hide the period picker depending on the chosen action;
      // nothing is saved here, this only affects the add-form UI. Scoped
      // to this specific room's add-form (not a page-global id) since
      // every room renders its own copy.
      const wrap = roomButtonAction.closest(".rf-room-button-add");
      const periodWrap = wrap.querySelector('[data-field="period-wrap"]');
      if (periodWrap) {
        periodWrap.style.display = roomButtonAction.value === "force_period" ? "inline-block" : "none";
      }
      const conditionWrap = wrap.querySelector('[data-field="condition-wrap"]');
      if (conditionWrap) {
        conditionWrap.style.display = roomButtonAction.value === "toggle_condition" ? "inline-block" : "none";
      }
      return;
    }

    if (e.target.closest("#new-trigger-click-type")) {
      // Show/hide the long-press-threshold row depending on the chosen
      // click type; nothing is saved here, this only affects the add-form
      // UI (a full _render() would wipe whatever else is typed in the
      // form, same reasoning as the roomButtonAction case above).
      const select = this.querySelector("#new-trigger-click-type");
      const row = this.querySelector("#new-trigger-threshold-row");
      if (row) {
        row.style.display = select.value === "short_press_timed" || select.value === "long_press_timed" ? "flex" : "none";
      }
      return;
    }

    if (e.target.closest("#new-trigger-custom-threshold")) {
      const checkbox = this.querySelector("#new-trigger-custom-threshold");
      const msInput = this.querySelector("#new-trigger-threshold-ms");
      if (msInput) {
        msInput.style.display = checkbox.checked ? "" : "none";
      }
      return;
    }

    const motionSensorName = e.target.closest("[data-motion-sensor-name]");
    if (motionSensorName) {
      this._updateMotion(
        motionSensorName.getAttribute("data-motion-sensor-name"),
        "name",
        motionSensorName.value.trim() || this._t("motion_sensor_name_placeholder")
      );
      return;
    }

    const motionEntity = e.target.closest("[data-motion-trigger-entity]");
    if (motionEntity) {
      const [definitionId, triggerId] = motionEntity.getAttribute("data-motion-trigger-entity").split("|");
      this._updateMotionTrigger(definitionId, triggerId, "entity_id", motionEntity.value.trim());
      return;
    }

    const motionNum = e.target.closest("[data-motion-trigger-num]");
    if (motionNum) {
      const [definitionId, triggerId, field] = motionNum.getAttribute("data-motion-trigger-num").split("|");
      const val = parseFloat(motionNum.value);
      this._updateMotionTrigger(definitionId, triggerId, field, Number.isNaN(val) ? null : val);
      return;
    }

    const motionThreshold = e.target.closest("[data-motion-trigger-threshold]");
    if (motionThreshold) {
      const [definitionId, triggerId] = motionThreshold.getAttribute("data-motion-trigger-threshold").split("|");
      const val = parseFloat(motionThreshold.value);
      this._updateMotionTrigger(definitionId, triggerId, "threshold", isNaN(val) ? 0 : val);
      return;
    }

    const motionHold = e.target.closest("[data-motion-trigger-hold]");
    if (motionHold) {
      const [definitionId, triggerId] = motionHold.getAttribute("data-motion-trigger-hold").split("|");
      const val = parseFloat(motionHold.value);
      this._updateMotionTrigger(definitionId, triggerId, "hold_seconds", isNaN(val) || val < 0 ? 0 : val);
      return;
    }

    const conditionName = e.target.closest("[data-condition-name]");
    if (conditionName) {
      const [roomId, conditionId] = conditionName.getAttribute("data-condition-name").split("|");
      this._updateCustomCondition(roomId, conditionId, "name", conditionName.value.trim() || this._t("condition_fallback_name"));
      return;
    }

    const conditionEntity = e.target.closest("[data-condition-entity]");
    if (conditionEntity) {
      const [roomId, conditionId] = conditionEntity.getAttribute("data-condition-entity").split("|");
      this._updateCustomCondition(roomId, conditionId, "entity_id", conditionEntity.value.trim());
      return;
    }

    const conditionState = e.target.closest("[data-condition-state]");
    if (conditionState) {
      const [roomId, conditionId] = conditionState.getAttribute("data-condition-state").split("|");
      this._updateCustomCondition(roomId, conditionId, "state", conditionState.value.trim());
      return;
    }

    const conditionAutoOff = e.target.closest("[data-condition-autooff]");
    if (conditionAutoOff) {
      const [roomId, conditionId] = conditionAutoOff.getAttribute("data-condition-autooff").split("|");
      this._updateCustomCondition(roomId, conditionId, "auto_off_time", conditionAutoOff.value || null);
      return;
    }

    const conditionAutoOffWeekend = e.target.closest("[data-condition-autooff-weekend]");
    if (conditionAutoOffWeekend) {
      const [roomId, conditionId] = conditionAutoOffWeekend.getAttribute("data-condition-autooff-weekend").split("|");
      this._updateCustomCondition(roomId, conditionId, "auto_off_time_weekend", conditionAutoOffWeekend.value || null);
      return;
    }

    const conditionOffAway = e.target.closest("[data-condition-offaway]");
    if (conditionOffAway) {
      const [roomId, conditionId] = conditionOffAway.getAttribute("data-condition-offaway").split("|");
      this._updateCustomCondition(roomId, conditionId, "off_when_away", conditionOffAway.checked);
      return;
    }

    const conditionRestore = e.target.closest("[data-condition-restore]");
    if (conditionRestore) {
      const [roomId, conditionId] = conditionRestore.getAttribute("data-condition-restore").split("|");
      this._updateCustomCondition(roomId, conditionId, "restore_button_devices", conditionRestore.checked);
      return;
    }

    const houseConditionRestore = e.target.closest("[data-house-condition-restore]");
    if (houseConditionRestore) {
      this._updateHouseCondition(
        houseConditionRestore.getAttribute("data-house-condition-restore"),
        "restore_button_devices",
        houseConditionRestore.checked
      );
      return;
    }

    const floorConditionRestore = e.target.closest("[data-floor-condition-restore]");
    if (floorConditionRestore) {
      this._updateFloorCondition(
        floorConditionRestore.getAttribute("data-floor-condition-restore"),
        "restore_button_devices",
        floorConditionRestore.checked
      );
      return;
    }

    const houseConditionOffAway = e.target.closest("[data-house-condition-offaway]");
    if (houseConditionOffAway) {
      this._updateHouseCondition(
        houseConditionOffAway.getAttribute("data-house-condition-offaway"),
        "off_when_away",
        houseConditionOffAway.checked
      );
      return;
    }

    const floorConditionOffAway = e.target.closest("[data-floor-condition-offaway]");
    if (floorConditionOffAway) {
      this._updateFloorCondition(
        floorConditionOffAway.getAttribute("data-floor-condition-offaway"),
        "off_when_away",
        floorConditionOffAway.checked
      );
      return;
    }

    const seasonName = e.target.closest("[data-season-name]");
    if (seasonName) {
      this._updateSeason(
        seasonName.getAttribute("data-season-name"),
        "name",
        seasonName.value.trim() || this._t("new_season_name")
      );
      return;
    }

    const seasonToggle = e.target.closest("[data-season-toggle]");
    if (seasonToggle) {
      const season = (this._config_data.seasons || []).find(
        (s) => s.id === seasonToggle.getAttribute("data-season-toggle")
      );
      if (season && this._hass) {
        this._hass.callService("switch", seasonToggle.checked ? "turn_on" : "turn_off", { entity_id: season.entity_id });
      }
      return;
    }

    const seasonAuto = e.target.closest("[data-season-auto]");
    if (seasonAuto) {
      const [seasonId, field, part] = seasonAuto.getAttribute("data-season-auto").split("|");
      const season = (this._config_data.seasons || []).find((x) => x.id === seasonId);
      if (!season) return;
      const [mm, dd] = (season[field] || "").split("-");
      let month = mm ? parseInt(mm, 10) : null;
      let day = dd ? parseInt(dd, 10) : null;
      const v = parseInt(seasonAuto.value, 10);
      if (part === "month") month = Number.isNaN(v) ? null : v;
      else day = Number.isNaN(v) ? null : Math.min(Math.max(v, 1), 31);
      // Stored only once both halves are set; a half-filled date is kept
      // as just the part given so the other select can complete it.
      const pad = (n) => String(n).padStart(2, "0");
      const value = month || day ? `${month ? pad(month) : ""}-${day ? pad(day) : ""}` : null;
      this._updateSeason(seasonId, field, value);
      return;
    }

    const seasonCalendar = e.target.closest("[data-season-calendar]");
    if (seasonCalendar) {
      this._updateSeason(seasonCalendar.getAttribute("data-season-calendar"), "calendar_entity", seasonCalendar.value.trim() || null);
      this._render();
      return;
    }

    const seasonCalendarMatch = e.target.closest("[data-season-calendar-match]");
    if (seasonCalendarMatch) {
      this._updateSeason(seasonCalendarMatch.getAttribute("data-season-calendar-match"), "calendar_match", seasonCalendarMatch.value.trim() || null);
      return;
    }

    const seasonLabel = e.target.closest("[data-season-label]");
    if (seasonLabel) {
      this._updateSeason(seasonLabel.getAttribute("data-season-label"), "label_id", seasonLabel.value || null);
      this._render();
      return;
    }

    const seasonHideLabel = e.target.closest("[data-season-hide-label]");
    if (seasonHideLabel) {
      this._updateSeason(seasonHideLabel.getAttribute("data-season-hide-label"), "hide_label_id", seasonHideLabel.value || null);
      this._render();
      return;
    }

    const deviceSeason = e.target.closest("[data-device-season]");
    if (deviceSeason) {
      const value = deviceSeason.getAttribute("data-device-season");
      const sep = value.lastIndexOf("|");
      this._setDeviceSeason(value.slice(0, sep), value.slice(sep + 1), deviceSeason.value);
      return;
    }

    const houseConditionName = e.target.closest("[data-house-condition-name]");
    if (houseConditionName) {
      this._updateHouseCondition(
        houseConditionName.getAttribute("data-house-condition-name"),
        "name",
        houseConditionName.value.trim() || this._t("condition_fallback_name")
      );
      return;
    }

    const houseConditionEntity = e.target.closest("[data-house-condition-entity]");
    if (houseConditionEntity) {
      this._updateHouseCondition(
        houseConditionEntity.getAttribute("data-house-condition-entity"),
        "entity_id",
        houseConditionEntity.value.trim()
      );
      return;
    }

    const houseConditionState = e.target.closest("[data-house-condition-state]");
    if (houseConditionState) {
      this._updateHouseCondition(
        houseConditionState.getAttribute("data-house-condition-state"),
        "state",
        houseConditionState.value.trim()
      );
      return;
    }

    const houseConditionAutoOff = e.target.closest("[data-house-condition-autooff]");
    if (houseConditionAutoOff) {
      this._updateHouseCondition(
        houseConditionAutoOff.getAttribute("data-house-condition-autooff"),
        "auto_off_time",
        houseConditionAutoOff.value || null
      );
      return;
    }

    const houseConditionAutoOffWeekend = e.target.closest("[data-house-condition-autooff-weekend]");
    if (houseConditionAutoOffWeekend) {
      this._updateHouseCondition(
        houseConditionAutoOffWeekend.getAttribute("data-house-condition-autooff-weekend"),
        "auto_off_time_weekend",
        houseConditionAutoOffWeekend.value || null
      );
      return;
    }

    const floorConditionName = e.target.closest("[data-floor-condition-name]");
    if (floorConditionName) {
      this._updateFloorCondition(
        floorConditionName.getAttribute("data-floor-condition-name"),
        "name",
        floorConditionName.value.trim() || this._t("condition_fallback_name")
      );
      return;
    }

    const floorConditionEntity = e.target.closest("[data-floor-condition-entity]");
    if (floorConditionEntity) {
      this._updateFloorCondition(
        floorConditionEntity.getAttribute("data-floor-condition-entity"),
        "entity_id",
        floorConditionEntity.value.trim()
      );
      return;
    }

    const floorConditionState = e.target.closest("[data-floor-condition-state]");
    if (floorConditionState) {
      this._updateFloorCondition(
        floorConditionState.getAttribute("data-floor-condition-state"),
        "state",
        floorConditionState.value.trim()
      );
      return;
    }

    const floorConditionAutoOff = e.target.closest("[data-floor-condition-autooff]");
    if (floorConditionAutoOff) {
      this._updateFloorCondition(
        floorConditionAutoOff.getAttribute("data-floor-condition-autooff"),
        "auto_off_time",
        floorConditionAutoOff.value || null
      );
      return;
    }

    const floorConditionAutoOffWeekend = e.target.closest("[data-floor-condition-autooff-weekend]");
    if (floorConditionAutoOffWeekend) {
      this._updateFloorCondition(
        floorConditionAutoOffWeekend.getAttribute("data-floor-condition-autooff-weekend"),
        "auto_off_time_weekend",
        floorConditionAutoOffWeekend.value || null
      );
      return;
    }

    const motionTimeout = e.target.closest("[data-motion-timeout]");
    if (motionTimeout) {
      const val = parseInt(motionTimeout.value, 10);
      this._updateMotion(
        motionTimeout.getAttribute("data-motion-timeout"),
        "timeout_minutes",
        isNaN(val) ? 10 : val
      );
      return;
    }

    const motionWarnEnabled = e.target.closest("[data-motion-warn-enabled]");
    if (motionWarnEnabled) {
      this._updateMotion(
        motionWarnEnabled.getAttribute("data-motion-warn-enabled"),
        "warn_enabled",
        motionWarnEnabled.checked
      );
      this._render();
      return;
    }

    const motionWarnMinutes = e.target.closest("[data-motion-warn-minutes]");
    if (motionWarnMinutes) {
      const val = parseInt(motionWarnMinutes.value, 10);
      this._updateMotion(
        motionWarnMinutes.getAttribute("data-motion-warn-minutes"),
        "warn_minutes",
        isNaN(val) ? 3 : val
      );
      return;
    }

    const motionWarnBrightness = e.target.closest("[data-motion-warn-brightness]");
    if (motionWarnBrightness) {
      const val = parseInt(motionWarnBrightness.value, 10);
      this._updateMotion(
        motionWarnBrightness.getAttribute("data-motion-warn-brightness"),
        "warn_brightness",
        isNaN(val) ? 25 : val
      );
      return;
    }

    const controlMode = e.target.closest("[data-control-mode]");
    if (controlMode) {
      const [deviceKey, period] = controlMode.getAttribute("data-control-mode").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device) {
        if (!device.control) device.control = {};
        if (!device.control[period]) {
          device.control[period] = { mode: "schedule", motion_sensor_id: null, motion_on: true, motion_off: true };
        }
        device.control[period].mode = controlMode.value;
        this._scheduleSave();
        this._render();
      }
      return;
    }

    const controlMotionSensor = e.target.closest("[data-control-motion-sensor]");
    if (controlMotionSensor) {
      const [deviceKey, period] = controlMotionSensor.getAttribute("data-control-motion-sensor").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device && device.control && device.control[period]) {
        device.control[period].motion_sensor_id = controlMotionSensor.value || null;
        this._scheduleSave();
      }
      return;
    }

    const controlMotionOn = e.target.closest("[data-control-motion-on]");
    if (controlMotionOn) {
      const [deviceKey, period] = controlMotionOn.getAttribute("data-control-motion-on").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device && device.control && device.control[period]) {
        device.control[period].motion_on = controlMotionOn.checked;
        this._scheduleSave();
      }
      return;
    }

    const controlMotionOff = e.target.closest("[data-control-motion-off]");
    if (controlMotionOff) {
      const [deviceKey, period] = controlMotionOff.getAttribute("data-control-motion-off").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device && device.control && device.control[period]) {
        device.control[period].motion_off = controlMotionOff.checked;
        this._scheduleSave();
      }
      return;
    }

    const awayDefaultEnabled = e.target.closest("[data-away-default-enabled]");
    if (awayDefaultEnabled) {
      const { roomId, entityId } = parseDeviceKey(awayDefaultEnabled.getAttribute("data-away-default-enabled"));
      const device = this._findDevice(roomId, entityId);
      if (device) {
        if (!device.away_default) device.away_default = { enabled: false, state: "off" };
        device.away_default.enabled = awayDefaultEnabled.checked;
        this._scheduleSave();
        this._render();
      }
      return;
    }

    const awayDefaultField = e.target.closest("[data-away-default-field]");
    if (awayDefaultField) {
      const [deviceKey, key] = awayDefaultField.getAttribute("data-away-default-field").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device) {
        if (!device.away_default) device.away_default = { enabled: false, state: "off" };
        const target = device.away_default;
        if (key === "state") {
          target.state = awayDefaultField.checked ? "on" : "off";
        } else if (key === "brightness" || key === "color_temp_kelvin") {
          target[key] = parseInt(awayDefaultField.value, 10);
        }
        this._scheduleSave();
        if (key === "state") this._render();
      }
      return;
    }

    const deviceMotionDelay = e.target.closest("[data-device-motion-delay]");
    if (deviceMotionDelay) {
      const { roomId, entityId } = parseDeviceKey(deviceMotionDelay.getAttribute("data-device-motion-delay"));
      const device = this._findDevice(roomId, entityId);
      if (device) {
        if (!device.motion) device.motion = { enabled: false, off_delay_minutes: null };
        const raw = deviceMotionDelay.value.trim();
        const val = parseInt(raw, 10);
        device.motion.off_delay_minutes = raw === "" || isNaN(val) ? null : val;
        this._scheduleSave();
      }
      return;
    }

    const variantToggle = e.target.closest("[data-variant-toggle]");
    if (variantToggle) {
      const [deviceKey, period, variant] = variantToggle.getAttribute("data-variant-toggle").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device) {
        device.behaviors[period][variant].enabled = variantToggle.checked;
        this._scheduleSave();
        this._render();
      }
      return;
    }

    const transitionInput = e.target.closest("[data-transition]");
    if (transitionInput) {
      const [deviceKey, period] = transitionInput.getAttribute("data-transition").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (device) {
        const val = transitionInput.value.trim();
        device.transitions[period] = val === "" ? null : parseFloat(val);
        this._scheduleSave();
      }
      return;
    }

    const defaultTransitionInput = e.target.closest("[data-default-transition]");
    if (defaultTransitionInput) {
      const [scheduleId, periodId] = defaultTransitionInput.getAttribute("data-default-transition").split("|");
      const val = parseFloat(defaultTransitionInput.value);
      if (!this._config_data.default_transitions[scheduleId]) this._config_data.default_transitions[scheduleId] = {};
      this._config_data.default_transitions[scheduleId][periodId] = isNaN(val) ? 0 : val;
      this._scheduleSave();
      return;
    }

    // ---------- Settings tab: schedules/periods / day-type / home-away / device ----------

    const scheduleNameInput = e.target.closest("[data-schedule-name]");
    if (scheduleNameInput) {
      this._updateScheduleName(
        scheduleNameInput.getAttribute("data-schedule-name"),
        scheduleNameInput.value.trim() || this._t("schedule_fallback_name")
      );
      return;
    }

    const periodNameInput = e.target.closest("[data-period-name]");
    if (periodNameInput) {
      const [scheduleId, periodId] = periodNameInput.getAttribute("data-period-name").split("|");
      this._updatePeriod(scheduleId, periodId, "name", periodNameInput.value.trim() || this._t("period_fallback_name"));
      return;
    }

    const conditionTypeSelect = e.target.closest("[data-condition-type]");
    if (conditionTypeSelect) {
      const [scheduleId, periodId, groupId, conditionId] = conditionTypeSelect.getAttribute("data-condition-type").split("|");
      this._updateConditionType(scheduleId, periodId, groupId, conditionId, conditionTypeSelect.value);
      return;
    }

    const addConditionSelect = e.target.closest("[data-add-condition]");
    if (addConditionSelect) {
      const [scheduleId, periodId, groupId] = addConditionSelect.getAttribute("data-add-condition").split("|");
      if (addConditionSelect.value) this._addCondition(scheduleId, periodId, groupId, addConditionSelect.value);
      return;
    }

    const conditionField = e.target.closest("[data-condition]");
    if (conditionField) {
      const [scheduleId, periodId, groupId, conditionId, field] = conditionField.getAttribute("data-condition").split("|");
      let value;
      if (field === "offset_minutes") {
        const val = parseFloat(conditionField.value);
        value = isNaN(val) ? 0 : val;
      } else if (conditionField.type === "time") {
        const raw = conditionField.value; // "HH:MM" or "HH:MM:SS" depending on browser
        const normalized = raw ? (raw.length === 5 ? `${raw}:00` : raw) : "";
        value = normalized || (field === "earliest" || field === "latest" ? "" : "00:00:00");
      } else {
        value = conditionField.value.trim();
      }
      this._updateCondition(scheduleId, periodId, groupId, conditionId, field, value);
      return;
    }

    const dayTypeModeSelect = e.target.closest("[data-day-type-mode]");
    if (dayTypeModeSelect) {
      this._config_data.day_type_mode = dayTypeModeSelect.value;
      this._scheduleSave();
      this._render();
      return;
    }

    const dayTypeSensorInput = e.target.closest("[data-day-type-sensor]");
    if (dayTypeSensorInput) {
      this._config_data.day_type_sensor = dayTypeSensorInput.value.trim();
      this._scheduleSave();
      return;
    }

    const dayTypeSensorInverted = e.target.closest("[data-day-type-sensor-inverted]");
    if (dayTypeSensorInverted) {
      this._config_data.day_type_sensor_inverted = dayTypeSensorInverted.checked;
      this._scheduleSave();
      return;
    }

    const weekendDayCheckbox = e.target.closest("[data-weekend-day]");
    if (weekendDayCheckbox) {
      const key = weekendDayCheckbox.getAttribute("data-weekend-day");
      const days = new Set(this._config_data.weekend_days || []);
      if (weekendDayCheckbox.checked) days.add(key);
      else days.delete(key);
      this._config_data.weekend_days = Array.from(days);
      this._scheduleSave();
      return;
    }

    const homeModeSelect = e.target.closest("[data-home-mode]");
    if (homeModeSelect) {
      this._config_data.home_mode = homeModeSelect.value;
      this._scheduleSave();
      this._render();
      return;
    }

    const homeSensorInput = e.target.closest("[data-home-sensor]");
    if (homeSensorInput) {
      this._config_data.home_sensor = homeSensorInput.value.trim();
      this._scheduleSave();
      return;
    }

    const deviceNameInput = e.target.closest("[data-device-name]");
    if (deviceNameInput) {
      this._config_data.device_name = deviceNameInput.value.trim() || "RoomFlow";
      this._scheduleSave();
      return;
    }

    const areaIdSelect = e.target.closest("[data-area-id]");
    if (areaIdSelect) {
      this._config_data.area_id = areaIdSelect.value || null;
      this._scheduleSave();
      return;
    }

    const field = e.target.closest("[data-field]");
    if (field) {
      const [deviceKey, period, variant, key] = field.getAttribute("data-field").split("|");
      const { roomId, entityId } = parseDeviceKey(deviceKey);
      const device = this._findDevice(roomId, entityId);
      if (!device) return;
      const target = device.behaviors[period][variant];
      if (key === "state") {
        target.state = field.checked ? "on" : "off";
      } else if (key === "brightness" || key === "color_temp_kelvin") {
        target[key] = parseInt(field.value, 10);
      }
      this._scheduleSave();
      this._render(); // the header summary shows these values too
    }
  }

  _onInput(e) {
    // Live-update the number next to the slider without saving/re-rendering
    const field = e.target.closest('[data-field][type="range"]');
    if (field) {
      const parts = field.getAttribute("data-field").split("|");
      const key = parts[3];
      const variantPrefix = parts.slice(0, 3).join("|");
      if (key === "brightness") {
        const span = this.querySelector(`[data-brightness-val="${variantPrefix}"]`);
        if (span) span.textContent = `${pct(Number(field.value))} %`;
      } else if (key === "color_temp_kelvin") {
        const span = this.querySelector(`[data-kelvin-val="${variantPrefix}"]`);
        if (span) span.textContent = `${field.value} K`;
      }
      return;
    }

    const awayField = e.target.closest('[data-away-default-field][type="range"]');
    if (awayField) {
      const [deviceKey, key] = awayField.getAttribute("data-away-default-field").split("|");
      const awayPrefix = `${deviceKey}|__away_default`;
      if (key === "brightness") {
        const span = this.querySelector(`[data-brightness-val="${awayPrefix}"]`);
        if (span) span.textContent = `${pct(Number(awayField.value))} %`;
      } else if (key === "color_temp_kelvin") {
        const span = this.querySelector(`[data-kelvin-val="${awayPrefix}"]`);
        if (span) span.textContent = `${awayField.value} K`;
      }
    }
  }

  // ---------- Rendering ----------

  _render() {
    if (!this._config_data) return;
    const rooms = this._config_data.rooms;

    if (
      this._activeRoomId !== "__add__" &&
      this._activeRoomId !== "__settings__" &&
      this._activeRoomId !== "__buttons__" &&
      this._activeRoomId !== "__motion__" &&
      this._activeRoomId !== "__house__" &&
      this._activeRoomId !== "__overview__" &&
      !rooms.some((r) => r.id === this._activeRoomId)
    ) {
      this._activeRoomId = rooms.length ? rooms[0].id : "__add__";
    }

    // Navigation: rooms on their own, house-wide setup in its own group,
    // so a room tab is never squeezed in among settings tabs.
    const navItem = (id, label, iconName, extraClass = "") => `
      <button data-room-tab="${id}" class="rf-nav-item${id === this._activeRoomId ? " active" : ""}${extraClass}" title="${label}">
        ${iconName ? icon(iconName) : ""}<span>${label}</span>
      </button>`;
    const navHtml = `
      ${navItem("__overview__", this._t("tab_overview"), "mdi:view-dashboard-outline")}
      <div class="rf-nav-heading">${this._t("nav_rooms")}</div>
      ${rooms.map((r) => navItem(r.id, r.name, this._roomIcon(r))).join("")}
      ${navItem("__add__", this._t("nav_add_room"), "mdi:plus", " rf-nav-add")}
      <div class="rf-nav-heading">${this._t("nav_house")}</div>
      ${navItem("__house__", this._t("nav_house_conditions"), "mdi:home-city-outline")}
      ${navItem("__buttons__", this._t("tab_buttons"), "mdi:gesture-tap-button")}
      ${navItem("__motion__", this._t("tab_motion_sensors"), "mdi:motion-sensor")}
      ${navItem("__settings__", this._t("tab_settings"), "mdi:cog-outline")}`;

    const activeRoom = rooms.find((r) => r.id === this._activeRoomId);

    let contentHtml;
    if (this._activeRoomId === "__overview__") {
      contentHtml = this._renderOverviewTab();
    } else if (this._activeRoomId === "__add__") {
      contentHtml = this._renderAddRoomForm();
    } else if (this._activeRoomId === "__settings__") {
      contentHtml = this._renderSettingsForm();
    } else if (this._activeRoomId === "__buttons__") {
      contentHtml = this._renderButtonsTab();
    } else if (this._activeRoomId === "__motion__") {
      contentHtml = this._renderMotionSensorsTab();
    } else if (this._activeRoomId === "__house__") {
      contentHtml = this._renderHouseConditionsTab();
    } else if (activeRoom) {
      contentHtml = this._renderRoom(activeRoom);
    } else {
      contentHtml = this._renderAddRoomForm();
    }

    const allEntityIds = this._hass ? Object.keys(this._hass.states).sort() : [];
    const datalistHtml = `
      <datalist id="all-entities-list">
        ${allEntityIds.map((id) => `<option value="${id}"></option>`).join("")}
      </datalist>
    `;

    // As a sidebar panel (no setConfig) RoomFlow is a full page and draws
    // HA's own app toolbar, menu button included - without it there's no
    // way to open HA's sidebar on a phone or with the sidebar hidden.
    const inPanel = !this._config;
    const scrollY = this._scrollContainerTop();
    const oldNav = this.querySelector(".rf-nav");
    const navScroll = oldNav ? { left: oldNav.scrollLeft, top: oldNav.scrollTop } : null;
    this.innerHTML = `
      ${RF_STYLES}
      <div class="rf-root rf-app${inPanel ? "" : " rf-in-card"}">
        <header class="rf-toolbar">
          ${inPanel ? "<ha-menu-button></ha-menu-button>" : ""}
          <div class="rf-toolbar-title">RoomFlow</div>
          <button id="apply-all-btn" class="rf-btn" title="${this._t("test_all_title")}">${icon("mdi:play-outline")}${this._t("test_all")}</button>
        </header>
        <div class="rf-layout">
          <nav class="rf-nav">${navHtml}</nav>
          <main class="rf-main"><div class="rf-main-inner">${contentHtml}</div></main>
        </div>
        ${datalistHtml}
      </div>
    `;
    this._wireMenuButton();
    this._restoreScroll(scrollY);
    this._restoreNavScroll(navScroll);
  }

  // The re-render also rebuilds the menu; keep its own scroll (a row of
  // chips on a phone) and make sure the selected item is visible.
  _restoreNavScroll(navScroll) {
    const nav = this.querySelector(".rf-nav");
    if (!nav) return;
    if (navScroll) {
      nav.scrollLeft = navScroll.left;
      nav.scrollTop = navScroll.top;
    }
    const active = nav.querySelector(".rf-nav-item.active");
    if (!active) return;
    const horizontal = nav.scrollWidth > nav.clientWidth + 1;
    if (horizontal) {
      const left = active.offsetLeft - nav.offsetLeft;
      if (left < nav.scrollLeft || left + active.offsetWidth > nav.scrollLeft + nav.clientWidth) {
        nav.scrollLeft = Math.max(0, left - 16);
      }
    } else if (nav.scrollHeight > nav.clientHeight + 1) {
      const top = active.offsetTop - nav.offsetTop;
      if (top < nav.scrollTop || top + active.offsetHeight > nav.scrollTop + nav.clientHeight) {
        nav.scrollTop = Math.max(0, top - 16);
      }
    }
  }

  // ha-menu-button needs hass/narrow as properties, not attributes.
  _wireMenuButton() {
    const menu = this.querySelector("ha-menu-button");
    if (!menu) return;
    menu.hass = this._hass;
    menu.narrow = !!this._narrow;
  }

  set narrow(value) {
    this._narrow = value;
    this._wireMenuButton();
  }

  get narrow() {
    return this._narrow;
  }

  set panel(value) {
    this._panel = value;
  }

  // A full re-render replaces the whole page; keep the scroll position so
  // toggling a switch halfway down doesn't jump back to the top.
  _scrollContainerTop() {
    return window.scrollY || document.documentElement.scrollTop || 0;
  }

  _restoreScroll(y) {
    if (y) window.scrollTo(0, y);
  }

  _renderAddRoomForm() {
    const areaOptions = this._areas
      .map((a) => `<option value="${a.area_id}">${a.name}</option>`)
      .join("");
    const schedules = this._config_data.schedules || [];
    const scheduleOptions = schedules.map((s) => `<option value="${s.id}">${s.name}</option>`).join("");
    return `
      <div class="rf-card">
        <div class="rf-card-title">${icon("mdi:plus-circle-outline")}${this._t("add_room_header")}</div>
        <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <select id="new-room-area">
            <option value="">${this._t("custom_name_option")}</option>
            ${areaOptions}
          </select>
          ${textField(`id="new-room-name" placeholder="${this._t("room_name_placeholder")}"`)}
          ${
            schedules.length > 1
              ? `<select id="new-room-schedule" title="${this._t("room_schedule_label")}">${scheduleOptions}</select>`
              : ""
          }
          <button id="add-room-btn" class="rf-btn">${icon("mdi:plus")}${this._t("add")}</button>
        </div>
        <div class="rf-help">
          ${this._t("add_room_help")}
        </div>
      </div>
    `;
  }

  _renderSettingsForm() {
    const hasDayType = this._hasDayType();
    const hasHome = this._hasHome();
    const capsInfo = `
      <div style="font-size:0.9em;opacity:0.8;display:flex;flex-direction:column;gap:4px">
        <span>${icon(hasDayType ? "mdi:check-circle-outline" : "mdi:circle-outline")}${this._t("day_type_condition_label")} ${hasDayType ? this._t("status_enabled") : this._t("status_not_configured")}</span>
        <span>${icon(hasHome ? "mdi:check-circle-outline" : "mdi:circle-outline")}${this._t("home_away_condition_label")} ${hasHome ? this._t("status_enabled") : this._t("status_not_configured")}</span>
        ${!hasDayType || !hasHome ? this._t("enable_more_conditions_help") : ""}
      </div>
    `;

    return `
      <div>
        ${this._pageHeader("mdi:cog-outline", this._t("tab_settings"), this._t("settings_sub"))}
        <div class="rf-card">${capsInfo}</div>
        <div>
          ${this._renderSchedulesSection()}
          ${this._renderDayTypeSection()}
          ${this._renderHomeSection()}
          ${this._renderDeviceSection()}
          ${this._renderBackupSection()}
        </div>
      </div>
    `;
  }

  // One condition's type-specific operator + value field(s). Every
  // condition type gets its own <select data-condition-type> so switching
  // it (see _updateConditionType) resets the row to that type's defaults.
  _renderConditionFields(scheduleId, p, groupId, c) {
    const path = `${scheduleId}|${p.id}|${groupId}|${c.id}`;

    if (c.type === "time") {
      const operatorOptions = ["after", "before", "between"]
        .map((op) => `<option value="${op}" ${op === c.operator ? "selected" : ""}>${this._t(`operator_${op}`)}</option>`)
        .join("");
      // "between" takes a second clock value; a start later than the end
      // wraps past midnight (22:00-06:00), see _time_between_ok.
      const endField =
        c.operator === "between"
          ? `<span>${this._t("between_and")}</span>
        <input type="time" step="1" data-condition="${path}|end" value="${c.end || "06:00:00"}" style="width:110px" />`
          : "";
      return `
        <select data-condition="${path}|operator">${operatorOptions}</select>
        <input type="time" step="1" data-condition="${path}|value" value="${c.value || "00:00:00"}" style="width:110px" />
        ${endField}`;
    }

    if (c.type === "sun") {
      const operatorOptions = ["after", "before"]
        .map((op) => `<option value="${op}" ${op === c.operator ? "selected" : ""}>${this._t(`operator_${op}`)}</option>`)
        .join("");
      const sunEventOptions = SUN_EVENTS.map(
        (s) => `<option value="${s.key}" ${s.key === c.event ? "selected" : ""}>${this._t(s.labelKey)}</option>`
      ).join("");
      return `
        <select data-condition="${path}|operator">${operatorOptions}</select>
        <select data-condition="${path}|event">${sunEventOptions}</select>
        ${textField(`type="number" step="1" data-condition="${path}|offset_minutes" value="${c.offset_minutes ?? 0}" style="width:70px"`)} ${this._t("min_offset")}
        <span style="opacity:0.7;font-size:0.85em">${this._t("earliest_label")}</span>
        <input type="time" step="1" data-condition="${path}|earliest" value="${c.earliest || ""}" style="width:110px" />
        <span style="opacity:0.7;font-size:0.85em">${this._t("latest_label")}</span>
        <input type="time" step="1" data-condition="${path}|latest" value="${c.latest || ""}" style="width:110px" />`;
    }

    if (c.type === "numeric") {
      const operatorOptions = ["above", "below", "equals"]
        .map((op) => `<option value="${op}" ${op === c.operator ? "selected" : ""}>${this._t(`operator_${op}`)}</option>`)
        .join("");
      return `
        <input list="all-entities-list" data-condition="${path}|entity_id" value="${c.entity_id || ""}"
          placeholder="sensor...." style="width:190px" />
        <select data-condition="${path}|operator">${operatorOptions}</select>
        ${textField(`data-condition="${path}|value" value="${c.value || ""}" placeholder="${this._t("value_placeholder")}" style="width:90px"`)}`;
    }

    if (c.type === "state") {
      const operatorOptions = ["is", "is_not"]
        .map((op) => `<option value="${op}" ${op === c.operator ? "selected" : ""}>${this._t(`operator_${op}`)}</option>`)
        .join("");
      return `
        <input list="all-entities-list" data-condition="${path}|entity_id" value="${c.entity_id || ""}"
          placeholder="binary_sensor...." style="width:190px" />
        <select data-condition="${path}|operator">${operatorOptions}</select>
        ${textField(`data-condition="${path}|value" value="${c.value || ""}" placeholder="on" style="width:90px"`)}`;
    }

    if (c.type === "day_type") {
      const valueOptions = ["weekday", "weekend"]
        .map((v) => `<option value="${v}" ${v === c.value ? "selected" : ""}>${this._t(`condition_value_${v}`)}</option>`)
        .join("");
      return `<select data-condition="${path}|value">${valueOptions}</select>`;
    }

    // c.type === "home"
    const valueOptions = ["home", "away"]
      .map((v) => `<option value="${v}" ${v === c.value ? "selected" : ""}>${this._t(`condition_value_${v}`)}</option>`)
      .join("");
    return `<select data-condition="${path}|value">${valueOptions}</select>`;
  }

  _renderConditionRow(scheduleId, p, groupId, c) {
    const typeOptions = CONDITION_TYPES.map(
      (t) => `<option value="${t.key}" ${t.key === c.type ? "selected" : ""}>${this._t(t.labelKey)}</option>`
    ).join("");
    return `
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px">
        ${icon(CONDITION_TYPE_ICONS[c.type])}
        <select data-condition-type="${scheduleId}|${p.id}|${groupId}|${c.id}">${typeOptions}</select>
        ${this._renderConditionFields(scheduleId, p, groupId, c)}
        <button class="rf-icon-btn rf-danger" data-remove-condition="${scheduleId}|${p.id}|${groupId}|${c.id}">${icon("mdi:close")}</button>
      </div>`;
  }

  // One OR'd group: its conditions are AND'd together (see const.py's
  // period docs). No move-up/down needed here (or between groups) - AND/OR
  // are both commutative, so only add/remove matter.
  _renderConditionGroup(scheduleId, p, group) {
    const rows = group.conditions.map((c) => this._renderConditionRow(scheduleId, p, group.id, c)).join("");
    const addOptions = CONDITION_TYPES.map((t) => `<option value="${t.key}">${this._t(t.labelKey)}</option>`).join("");
    return `
      <div class="rf-condition-group">
        <div style="display:flex;align-items:center;gap:6px">
          <span style="font-size:0.85em;opacity:0.7;flex:1">${this._t("and_within_group_help")}</span>
          <button class="rf-icon-btn rf-danger" data-remove-condition-group="${scheduleId}|${p.id}|${group.id}">${icon("mdi:close")}</button>
        </div>
        ${rows}
        <div style="margin-top:6px">
          <select data-add-condition="${scheduleId}|${p.id}|${group.id}">
            <option value="" selected disabled>${this._t("add_condition_placeholder")}</option>
            ${addOptions}
          </select>
        </div>
      </div>`;
  }

  // One period within one schedule - its own name/transition/priority
  // controls plus its condition groups.
  _renderPeriod(scheduleId, p, i, periodCount, defaultTransitions) {
    const groupsHtml = p.condition_groups
      .map((g, gi) => `${gi > 0 ? `<div class="rf-or-divider">${this._t("or_between_groups_label")}</div>` : ""}${this._renderConditionGroup(scheduleId, p, g)}`)
      .join("");
    return `
      <div class="rf-card" style="margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          ${icon(periodIcon(p.id), "", "rf-device-icon")}
          ${textField(`data-period-name="${scheduleId}|${p.id}" value="${p.name || ""}" placeholder="${this._t("name_placeholder")}" style="width:110px"`)}
          ${textField(`type="number" min="0" step="0.5" value="${defaultTransitions[p.id] ?? 0}" data-default-transition="${scheduleId}|${p.id}" style="width:70px" title="${this._t("default_transition_header")}"`)} ${this._t("seconds")}
          <button class="rf-icon-btn" data-move-period-up="${scheduleId}|${p.id}" ${i === 0 ? "disabled" : ""}>${icon("mdi:arrow-up")}</button>
          <button class="rf-icon-btn" data-move-period-down="${scheduleId}|${p.id}" ${i === periodCount - 1 ? "disabled" : ""}>${icon("mdi:arrow-down")}</button>
          <button class="rf-icon-btn rf-danger" data-remove-period="${scheduleId}|${p.id}">${icon("mdi:close")}</button>
        </div>
        <div style="margin-top:6px">${groupsHtml}</div>
        <div style="margin-top:6px">
          <button class="rf-btn rf-btn-flat" data-add-condition-group="${scheduleId}|${p.id}">${icon("mdi:plus")}${this._t("add_condition_group")}</button>
        </div>
      </div>`;
  }

  // One schedule: a named, independent periods list of its own (see
  // DEFAULT_SCHEDULE_ID docs) - a room follows one via room.schedule_id,
  // so e.g. outdoor lighting can have its own simple dusk-to-dawn window
  // instead of the shared indoor morning/day/afternoon/evening/night one.
  _renderSchedule(schedule, scheduleCount) {
    const defaultTransitions = (this._config_data.default_transitions || {})[schedule.id] || {};
    const periods = schedule.periods;
    const periodsHtml = periods
      .map((p, i) => this._renderPeriod(schedule.id, p, i, periods.length, defaultTransitions))
      .join("");

    return `
      <div class="rf-card" style="margin-bottom:12px">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          ${icon("mdi:calendar-clock-outline", "", "rf-device-icon")}
          ${textField(`data-schedule-name="${schedule.id}" value="${schedule.name || ""}" placeholder="${this._t("schedule_name_placeholder")}" style="width:140px"`)}
          ${
            scheduleCount > 1
              ? `<button class="rf-icon-btn rf-danger" data-remove-schedule="${schedule.id}">${icon("mdi:close")}</button>`
              : ""
          }
        </div>
        <div style="margin-top:8px">${periodsHtml}</div>
        <div>
          <button class="rf-btn rf-btn-flat" data-add-period="${schedule.id}">${icon("mdi:plus")}${this._t("add_period")}</button>
        </div>
      </div>`;
  }

  _renderSchedulesSection() {
    const schedules = this._config_data.schedules || [];
    const schedulesHtml = schedules.map((s) => this._renderSchedule(s, schedules.length)).join("");

    return `
      <div class="rf-section">
        <div class="rf-section-title">${icon("mdi:clock-time-eight-outline")}${this._t("schedules_header")}</div>
        <div class="rf-help">
          ${this._t("schedules_help")}
        </div>
        <div style="margin-top:10px">${schedulesHtml}</div>
        <div>
          <button class="rf-btn rf-btn-flat" data-add-schedule>${icon("mdi:plus")}${this._t("add_schedule")}</button>
        </div>
      </div>
    `;
  }

  _renderDayTypeSection() {
    const cd = this._config_data;
    const mode = cd.day_type_mode || "none";

    let detailsHtml = "";
    if (mode === "sensor") {
      detailsHtml = `
        <div style="margin-top:8px">
          <input list="all-entities-list" data-day-type-sensor value="${cd.day_type_sensor || ""}"
            placeholder="sensor.day_type / binary_sensor.jobbdag" style="width:260px" />
        </div>
        <div style="margin-top:6px;font-size:0.85em;opacity:0.85">
          ${this._t("day_type_sensor_help")}
        </div>
        <label style="display:inline-flex;align-items:center;gap:4px;margin-top:4px">
          ${switchEl(`data-day-type-sensor-inverted ${cd.day_type_sensor_inverted ? "checked" : ""}`)}
          ${this._t("day_type_sensor_inverted_label")}
        </label>`;
    } else if (mode === "weekday_selection") {
      const weekendDays = cd.weekend_days || [];
      const checkboxes = WEEKDAYS.map(
        (w) => `
        <label style="display:inline-flex;align-items:center;gap:4px;margin-right:12px;margin-top:6px">
          ${switchEl(`data-weekend-day="${w.key}" ${weekendDays.includes(w.key) ? "checked" : ""}`)}
          ${this._t(w.labelKey)}
        </label>`
      ).join("");
      detailsHtml = `
        <div style="margin-top:8px">
          <div style="opacity:0.7;font-size:0.85em">${this._t("weekend_days_help")}</div>
          ${checkboxes}
        </div>`;
    }

    return `
      <div class="rf-section">
        <div class="rf-section-title">${icon("mdi:calendar-weekend-outline")}${this._t("weekday_weekend_header")}</div>
        <div style="margin-top:6px">
          <select data-day-type-mode>
            <option value="none" ${mode === "none" ? "selected" : ""}>${this._t("option_not_used")}</option>
            <option value="sensor" ${mode === "sensor" ? "selected" : ""}>${this._t("option_existing_sensor")}</option>
            <option value="weekday_selection" ${mode === "weekday_selection" ? "selected" : ""}>${this._t("option_weekday_selection")}</option>
          </select>
        </div>
        ${detailsHtml}
      </div>
    `;
  }

  _renderHomeSection() {
    const cd = this._config_data;
    const mode = cd.home_mode || "none";

    let detailsHtml = "";
    if (mode === "sensor") {
      detailsHtml = `
        <div style="margin-top:8px">
          <input list="all-entities-list" data-home-sensor value="${cd.home_sensor || ""}"
            placeholder="device_tracker.phone / input_boolean.home" style="width:240px" />
        </div>`;
    } else if (mode === "persons") {
      const persons = cd.person_entities || [];
      const rows = persons
        .map(
          (p) => `
        <div style="display:flex;align-items:center;gap:6px;margin-top:6px">
          ${icon("mdi:account-outline")}<span>${p}</span>
          <button class="rf-icon-btn rf-danger" data-remove-person="${p}">${icon("mdi:close")}</button>
        </div>`
        )
        .join("");
      detailsHtml = `
        <div style="margin-top:8px">
          ${rows}
          <div style="margin-top:6px">
            <input list="all-entities-list" id="new-person-entity" placeholder="person.alice" style="width:180px" />
            <button id="add-person-btn" class="rf-btn rf-btn-flat">${icon("mdi:plus")}${this._t("add_person")}</button>
          </div>
        </div>`;
    }

    return `
      <div class="rf-section">
        <div class="rf-section-title">${icon("mdi:home-export-outline")}${this._t("home_away_header")}</div>
        <div style="margin-top:6px">
          <select data-home-mode>
            <option value="none" ${mode === "none" ? "selected" : ""}>${this._t("option_not_used")}</option>
            <option value="sensor" ${mode === "sensor" ? "selected" : ""}>${this._t("option_existing_sensor")}</option>
            <option value="persons" ${mode === "persons" ? "selected" : ""}>${this._t("option_person_entities")}</option>
          </select>
        </div>
        ${detailsHtml}
      </div>
    `;
  }

  _renderDeviceSection() {
    const cd = this._config_data;
    const areaOptions = this._areas
      .map((a) => `<option value="${a.area_id}" ${a.area_id === cd.area_id ? "selected" : ""}>${a.name}</option>`)
      .join("");

    return `
      <div class="rf-section">
        <div class="rf-section-title">${icon("mdi:tune")}${this._t("device_header")}</div>
        <div class="rf-help">
          ${this._t("device_help")}
        </div>
        <div style="margin-top:6px;display:flex;align-items:center;gap:8px">
          ${textField(`data-device-name value="${cd.device_name || "RoomFlow"}" style="width:200px"`)}
          <select data-area-id>
            <option value="">${this._t("no_area_option")}</option>
            ${areaOptions}
          </select>
        </div>
      </div>
    `;
  }

  _renderButtonsTab() {
    const triggers = this._config_data.button_triggers || [];
    const clickTypeLabels = {
      any: this._t("click_type_any"),
      single: this._t("click_type_single"),
      double: this._t("click_type_double"),
      long: this._t("click_type_long"),
      press: this._t("click_type_press"),
      release: this._t("click_type_release"),
      short_press_timed: this._t("click_type_short_press_timed"),
      long_press_timed: this._t("click_type_long_press_timed"),
      double_press_timed: this._t("click_type_double_press_timed"),
      hold: this._t("click_type_hold"),
    };

    const triggersHtml = triggers
      .map((t) => {
        const summary =
          t.source === "event"
            ? `<small>(${this._t(`event_profile_${t.profile}`)} · ${Object.entries(t.event_match || {})
                .map(([k, v]) => `${k}=${v}`)
                .join(", ")})</small>`
            : `<small>(${t.entity_id})</small>`;
        const thresholdSuffix = t.long_press_ms ? ` · ${t.long_press_ms}ms` : "";
        return `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:var(--card-background-color);border:1px solid var(--divider-color);border-radius:10px;margin-bottom:8px">
          <span style="display:flex;align-items:center;gap:8px">${icon("mdi:gesture-tap-button")}<b>${t.name}</b> ${summary} · ${clickTypeLabels[t.click_type] || clickTypeLabels.any}${thresholdSuffix}</span>
          <span style="display:flex;gap:4px">
            <button class="rf-icon-btn" data-copy-button-trigger="${t.id}" title="${this._t("copy_trigger_button")}">${icon("mdi:content-copy")}</button>
            <button class="rf-icon-btn rf-danger" data-remove-button-trigger="${t.id}">${icon("mdi:close")}</button>
          </span>
        </div>`;
      })
      .join("");

    const source = this._newTriggerSource === "event" ? "event" : "entity";
    const profileId = EVENT_DEVICE_PROFILES[this._newTriggerProfile] ? this._newTriggerProfile : Object.keys(EVENT_DEVICE_PROFILES)[0];
    const profile = EVENT_DEVICE_PROFILES[profileId];
    const profileOptions = Object.keys(EVENT_DEVICE_PROFILES)
      .map((id) => `<option value="${id}" ${id === profileId ? "selected" : ""}>${this._t(`event_profile_${id}`)}</option>`)
      .join("");
    const matchFieldsHtml = profile.match_fields
      .map(
        (field) => `
          ${textField(`data-new-trigger-match="${field}" placeholder="${this._t(`event_match_${field}_label`)}" ${field === "channel" ? 'type="number" step="1"' : ""} style="width:140px"`)}
        `
      )
      .join("");

    const sourceFieldsHtml =
      source === "event"
        ? `
          <select id="new-trigger-profile">${profileOptions}</select>
          ${matchFieldsHtml}
        `
        : `
          <input id="new-trigger-entity" list="all-entities-list" placeholder="${this._t("new_button_entity_placeholder")}"
            style="width:220px" />
        `;

    return `
      <div>
        ${this._pageHeader("mdi:gesture-tap-button", this._t("buttons_header"), this._t("buttons_help"))}
        <div style="margin-top:12px">${triggersHtml}</div>
        <div class="rf-card" style="margin-top:16px">
          <div class="rf-card-title">${icon("mdi:plus-circle-outline")}${this._t("add_button_trigger_header")}</div>
          <div class="rf-chip-row">
            <button class="rf-chip${source === "entity" ? " active" : ""}" data-set-trigger-source="entity">${this._t("trigger_source_entity")}</button>
            <button class="rf-chip${source === "event" ? " active" : ""}" data-set-trigger-source="event">${this._t("trigger_source_event")}</button>
          </div>
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <input id="new-trigger-name" placeholder="${this._t("button_trigger_name_placeholder")}" style="width:180px" />
            ${sourceFieldsHtml}
            <select id="new-trigger-click-type">
              <option value="any">${clickTypeLabels.any}</option>
              <option value="single">${clickTypeLabels.single}</option>
              <option value="double">${clickTypeLabels.double}</option>
              <option value="long">${clickTypeLabels.long}</option>
              <option value="press">${clickTypeLabels.press}</option>
              <option value="release">${clickTypeLabels.release}</option>
              ${
                source === "entity"
                  ? `
              <option value="short_press_timed">${clickTypeLabels.short_press_timed}</option>
              <option value="long_press_timed">${clickTypeLabels.long_press_timed}</option>
              <option value="double_press_timed">${clickTypeLabels.double_press_timed}</option>
              <option value="hold">${clickTypeLabels.hold}</option>`
                  : ""
              }
            </select>
            <button id="add-button-trigger-btn" class="rf-btn">${icon("mdi:plus")}${this._t("add")}</button>
          </div>
          ${
            source === "entity"
              ? `
          <div id="new-trigger-threshold-row" style="margin-top:8px;display:none;align-items:center;gap:8px;flex-wrap:wrap">
            <label style="cursor:pointer;display:flex;align-items:center;gap:6px">
              ${switchEl(`id="new-trigger-custom-threshold"`)}
              ${this._t("custom_long_press_threshold_label")}
            </label>
            ${textField(`id="new-trigger-threshold-ms" type="number" min="1" value="500" style="width:70px;display:none"`)}
          </div>`
              : ""
          }
          ${source === "event" ? `<div class="rf-help" style="margin-top:8px">${this._t("event_match_help", { event_type: profile.event_type })}</div>` : ""}
          <div style="margin-top:12px">
            <button class="rf-btn rf-btn-flat" id="toggle-import-trigger-btn">${icon("mdi:content-paste")}${this._t("import_trigger_button")}</button>
            ${
              this._importTriggerOpen
                ? `
              <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
                <textarea id="import-trigger-text" rows="6" style="width:100%;font-family:monospace;font-size:0.85em"></textarea>
                <button class="rf-btn" id="confirm-import-trigger-btn" style="align-self:flex-start">${icon("mdi:check")}${this._t("add")}</button>
              </div>`
                : ""
            }
          </div>
        </div>
        <div class="rf-card" style="margin-top:16px">
          <div class="rf-card-title">
            ${icon("mdi:history")}${this._t("button_log_header")}
            <button class="rf-icon-btn" style="margin-left:auto" data-refresh-dashboard title="${this._t("overview_refresh")}">${icon("mdi:refresh")}</button>
          </div>
          <div class="rf-help" style="margin-top:0">${this._t("button_log_help")}</div>
          ${this._renderLogList(
            (this._dashboard || {}).button_log,
            (e) => `
              <b>${e.trigger_name}</b> <small>(${e.entity_id || "?"})</small> → ${e.state_label}
              <span class="rf-badge">${this._logOutcomeLabel(e.outcome)}${e.detail ? `: ${e.detail}` : ""}</span>
            `
          )}
        </div>
      </div>
    `;
  }

  _renderMotionSensorDefinition(definition) {
    const triggers = definition.triggers || [];

    const triggerRows = triggers
      .map((t) => {
        if (t.type === "threshold_rise") {
          // Rise over the sensor's own recent average (backend thresholds.py)
          // - for humidity, whose normal level differs summer vs winter.
          const unit = (this._hass?.states[t.entity_id]?.attributes || {}).unit_of_measurement || "";
          const num = (field, placeholder, title, width = 60) =>
            `<input type="number" step="any" data-motion-trigger-num="${definition.id}|${t.id}|${field}" value="${t[field] ?? ""}"
              placeholder="${placeholder}" ${title ? `title="${title}"` : ""} style="width:${width}px" />`;
          const st = this._hass && t.entity_id ? this._hass.states[t.entity_id] : null;
          return `
          <div class="rf-cond">
            <div class="rf-cond-line">
              ${icon("mdi:chart-line-variant")}
              <span class="rf-cond-label">${this._t("motion_rise_label")}</span>
              <input class="rf-cond-entity" list="all-entities-list" data-motion-trigger-entity="${definition.id}|${t.id}"
                value="${t.entity_id || ""}" placeholder="sensor.…_humidity" />
              ${st ? `<span class="rf-cond-label">${this._t("cond_live_now", { value: `${st.state} ${unit}`.trim() })}</span>` : ""}
              <div class="rf-cond-actions">
                <button class="rf-icon-btn rf-danger" data-remove-motion-trigger="${definition.id}|${t.id}">${icon("mdi:close")}</button>
              </div>
            </div>
            <div class="rf-cond-line">
              <span class="rf-cond-label">${this._t("cond_op_rise")}</span>
              ${num("rise", "10", "", 64)}<span class="rf-cond-label">${unit} ${this._t("cond_baseline_label")}</span>
              ${num("baseline_minutes", "30", this._t("cond_baseline_minutes_title"), 56)}<span class="rf-cond-label">${this._t("cond_minutes")}</span>
              <span class="rf-cond-label">${this._t("cond_hysteresis_label")}</span>${num("hysteresis", this._t("cond_hysteresis_auto"), this._t("cond_hysteresis_title"), 64)}
              <span class="rf-cond-label">${this._t("cond_max_label")}</span>${num("max_minutes", "120", this._t("cond_max_minutes_title"), 60)}<span class="rf-cond-label">${this._t("cond_minutes")}</span>
            </div>
          </div>`;
        }
        if (t.type === "threshold_above") {
          return `
          <div style="display:flex;align-items:center;gap:6px;margin-top:6px">
            ${icon("mdi:gauge")}
            <span style="opacity:0.7;font-size:0.9em;width:120px">${this._t("motion_sensor_value_above")}</span>
            <input list="all-entities-list" data-motion-trigger-entity="${definition.id}|${t.id}"
              value="${t.entity_id || ""}" placeholder="sensor.humidity_..." style="width:180px" />
            ${textField(`type="number" step="1" data-motion-trigger-threshold="${definition.id}|${t.id}" value="${t.threshold ?? 60}" style="width:55px"`)}
            <button class="rf-icon-btn rf-danger" data-remove-motion-trigger="${definition.id}|${t.id}">${icon("mdi:close")}</button>
          </div>`;
        }
        return `
        <div style="display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap">
          ${icon("mdi:motion-sensor")}
          <span style="opacity:0.7;font-size:0.9em;width:120px">${this._t("motion_label")}</span>
          <input list="all-entities-list" data-motion-trigger-entity="${definition.id}|${t.id}"
            value="${t.entity_id || ""}" placeholder="binary_sensor.motion_..." style="width:220px" />
          <button class="rf-icon-btn rf-danger" data-remove-motion-trigger="${definition.id}|${t.id}">${icon("mdi:close")}</button>
          <div style="width:100%;display:flex;align-items:center;gap:6px;font-size:0.85em;opacity:0.85;padding-left:26px">
            ${icon("mdi:timer-sand")}
            <span>${this._t("motion_sensor_hold_label")}</span>
            ${textField(`type="number" min="0" step="1" data-motion-trigger-hold="${definition.id}|${t.id}" value="${t.hold_seconds ?? 0}" style="width:55px"`)}
            <span>${this._t("motion_sensor_hold_suffix")}</span>
          </div>
        </div>`;
      })
      .join("");

    return `
      <div class="rf-card" style="margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          ${textField(`data-motion-sensor-name="${definition.id}" value="${definition.name || ""}" placeholder="${this._t("motion_sensor_name_placeholder")}" style="font-weight:600;flex:1"`)}
          <button class="rf-icon-btn rf-danger" data-remove-motion-sensor="${definition.id}">${icon("mdi:delete-outline")}</button>
        </div>
        <div style="margin-top:8px">
          <div class="rf-help" style="margin-top:0">
            ${this._t("motion_or_logic_help")}
          </div>
          ${triggerRows}
          <div style="margin-top:8px">
            <button class="rf-btn rf-btn-flat" data-add-motion-trigger="${definition.id}|motion">${icon("mdi:motion-sensor")}${this._t("add_motion_sensor")}</button>
            <button class="rf-btn rf-btn-flat" data-add-motion-trigger="${definition.id}|threshold_rise">${icon("mdi:chart-line-variant")}${this._t("add_threshold_rise")}</button>
            <button class="rf-btn rf-btn-flat" data-add-motion-trigger="${definition.id}|threshold_above">${icon("mdi:gauge")}${this._t("add_threshold")}</button>
          </div>
          <div style="margin-top:10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            ${icon("mdi:timer-off-outline")}
            ${this._t("turn_off_after")}
            ${textField(`type="number" min="1" data-motion-timeout="${definition.id}" value="${definition.timeout_minutes || 10}" style="width:55px"`)}
            ${this._t("turn_off_after_suffix")}
          </div>
          <div style="margin-top:10px">
            <label style="cursor:pointer;display:flex;align-items:center;gap:6px">
              ${switchEl(`data-motion-warn-enabled="${definition.id}" ${definition.warn_enabled ? "checked" : ""}`)}
              ${icon("mdi:brightness-4")} ${this._t("dim_warning_label")}
            </label>
            <div style="margin-top:4px${definition.warn_enabled ? "" : ";opacity:0.5;pointer-events:none"}">
              ${this._t("dim_to")} ${textField(`type="number" min="1" max="255" data-motion-warn-brightness="${definition.id}" value="${definition.warn_brightness ?? 25}" style="width:55px"`)} ${this._t("brightness_for")}
              ${textField(`type="number" min="1" data-motion-warn-minutes="${definition.id}" value="${definition.warn_minutes ?? 3}" style="width:55px"`)} ${this._t("minutes_before_off")}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  _renderMotionSensorsTab() {
    const definitions = this._config_data.motion_sensors || [];
    const definitionsHtml = definitions.map((d) => this._renderMotionSensorDefinition(d)).join("");

    return `
      <div>
        ${this._pageHeader("mdi:motion-sensor", this._t("tab_motion_sensors"), this._t("motion_sensors_help"))}
        <div style="margin-top:12px">${definitionsHtml}</div>
        <div class="rf-card">
          <div class="rf-card-title">${icon("mdi:plus-circle-outline")}${this._t("add_motion_sensor_header")}</div>
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <input id="new-motion-sensor-name" placeholder="${this._t("motion_sensor_name_placeholder")}" style="width:220px" />
            <button id="add-motion-sensor-btn" class="rf-btn">${icon("mdi:plus")}${this._t("add")}</button>
          </div>
        </div>
      </div>
    `;
  }

  _renderHouseConditionsTab() {
    const floors = this._floors || [];
    const floorBoxesHtml = floors.map((floor) => this._renderFloorConditionsBox(floor)).join("");

    return `
      <div>
        ${this._pageHeader("mdi:home-city-outline", this._t("nav_house_conditions"), this._t("house_conditions_help"))}
        ${this._renderSeasonsBox()}
        ${this._renderHouseConditionsBox()}
        ${floorBoxesHtml}
      </div>
    `;
  }

  // Shared row markup for a house/floor/room condition - only the fields
  // that vary (data-attribute key, list, move handlers) differ between
  // the three scopes, so this one renderer backs all of them.
  _renderConditionRows(conditions, { scope, scopeKey, nameAttr, entityAttr, createAttr, stateAttr, autoOffAttr, autoOffWeekendAttr, offAwayAttr, restoreAttr, moveUpAttr, moveDownAttr, removeAttr }) {
    if (!conditions.length) return `<div class="rf-empty">${this._t("conditions_empty")}</div>`;
    return conditions
      .map((c, i) => {
        const numeric = ["above", "below", "rise"].includes(c.operator);
        const path = `${scope}|${scopeKey(c)}|${c.id}`;
        // Line 1: what it's called and what it watches. Line 2: when it's
        // active. Line 3: what else it does - small, out of the way.
        return `
      <div class="rf-cond">
        <div class="rf-cond-line">
          <input class="rf-cond-name" ${nameAttr(c)} value="${c.name || ""}" placeholder="${this._t("name_placeholder")}" />
          <input class="rf-cond-entity" list="all-entities-list" ${entityAttr(c)}
            value="${c.entity_id || ""}" placeholder="${numeric ? "sensor.…" : "input_boolean.… / switch.…"}" />
          ${numeric ? "" : `<button class="rf-icon-btn" ${createAttr(c)} title="${this._t("create_helper_title")}">${icon("mdi:plus-circle-outline")}</button>`}
          <div class="rf-cond-actions">
            <button class="rf-icon-btn" ${moveUpAttr(c)} ${i === 0 ? "disabled" : ""} title="${this._t("move_up_title")}">${icon("mdi:arrow-up")}</button>
            <button class="rf-icon-btn" ${moveDownAttr(c)} ${i === conditions.length - 1 ? "disabled" : ""} title="${this._t("move_down_title")}">${icon("mdi:arrow-down")}</button>
            <button class="rf-icon-btn rf-danger" ${removeAttr(c)} title="${this._t("remove_condition_title")}">${icon("mdi:delete-outline")}</button>
          </div>
        </div>
        <div class="rf-cond-line">
          <span class="rf-cond-label">${this._t("cond_active_when")}</span>
          ${this._renderConditionOperatorFields(c, path, stateAttr)}
        </div>
        <div class="rf-cond-line rf-cond-options">
          ${numeric ? "" : `<label title="${this._t("off_when_away_title")}">
            ${switchEl(`${offAwayAttr(c)} ${c.off_when_away ? "checked" : ""}`)}${this._t("off_when_away_label")}
          </label>`}
          <label title="${this._t("restore_buttons_title")}">
            ${switchEl(`${restoreAttr(c)} ${c.restore_button_devices ? "checked" : ""}`)}${this._t("restore_buttons_label")}
          </label>
          ${c.managed && !numeric
            ? `<label title="${this._t("auto_off_time_title")}">${icon("mdi:timer-off-outline")}${this._t("auto_off_label")}
                 <input type="time" ${autoOffAttr(c)} value="${(c.auto_off_time || "").slice(0, 5)}" style="width:104px" /></label>
               <label title="${this._t("auto_off_time_weekend_title")}">${this._t("auto_off_weekend_label")}
                 <input type="time" ${autoOffWeekendAttr(c)} value="${(c.auto_off_time_weekend || "").slice(0, 5)}" style="width:104px" /></label>`
            : ""}
        </div>
      </div>`;
      })
      .join("");
  }

  // "is <state>" for a plain condition, or a sensor comparison: above/
  // below a fixed level, or a rise over the sensor's own rolling average
  // (thresholds.py). Every numeric field goes through data-cond-num,
  // whose path "<scope>|<scope key>|<condition id>" finds the condition
  // in any of the three lists (_conditionByPath).
  _renderConditionOperatorFields(c, path, stateAttr) {
    const op = ["above", "below", "rise"].includes(c.operator) ? c.operator : "equals";
    const select = `<select data-cond-num="${path}|operator" title="${this._t("cond_op_title")}">
        ${["equals", "above", "below", "rise"]
          .map((o) => `<option value="${o}" ${o === op ? "selected" : ""}>${this._t(`cond_op_${o}`)}</option>`)
          .join("")}
      </select>`;
    if (op === "equals") {
      return `${select}${textField(`${stateAttr(c)} value="${c.state || ""}" placeholder="on" style="width:70px"`)}`;
    }
    const num = (field, placeholder, title, width = 70) =>
      `<input type="number" step="any" data-cond-num="${path}|${field}" value="${c[field] ?? ""}"
        placeholder="${placeholder}" ${title ? `title="${title}"` : ""} style="width:${width}px" />`;
    const unit = (this._hass?.states[c.entity_id]?.attributes || {}).unit_of_measurement || "";
    let html = select;
    if (op === "rise") {
      html += `${num("value", this._t("cond_rise_placeholder"))}<span style="opacity:0.7;font-size:0.85em">${unit} ${this._t("cond_baseline_label")}</span>
        ${num("baseline_minutes", "30", this._t("cond_baseline_minutes_title"), 56)}<span style="opacity:0.7;font-size:0.85em">${this._t("cond_minutes")}</span>`;
    } else {
      html += `${num("value", this._t("cond_value_placeholder"))}<span style="opacity:0.7;font-size:0.85em">${unit}</span>`;
    }
    const small = (text) => `<span class="rf-cond-label">${text}</span>`;
    html += small(this._t("cond_hysteresis_label")) + num("hysteresis", this._t("cond_hysteresis_auto"), this._t("cond_hysteresis_title"), 70);
    if (op === "rise") html += small(this._t("cond_max_label")) + num("max_minutes", "120", this._t("cond_max_minutes_title"), 64) + small(this._t("cond_minutes"));
    return html + this._renderConditionLive(c, path, op, unit);
  }

  // Live numbers for a numeric condition: the sensor's value straight from
  // hass, plus the average / on and off levels the backend reported in its
  // last get_dashboard (numeric_conditions, keyed by the same path).
  _renderConditionLive(c, path, op, unit) {
    const st = this._hass && c.entity_id ? this._hass.states[c.entity_id] : null;
    const info = ((this._dashboard || {}).numeric_conditions || {})[path];
    const parts = [];
    if (st && !Number.isNaN(parseFloat(st.state))) parts.push(this._t("cond_live_now", { value: `${st.state} ${unit}`.trim() }));
    if (info) {
      if (op === "rise" && info.baseline != null) parts.push(this._t("cond_live_avg", { value: info.baseline }));
      if (info.active && info.off_level != null) {
        parts.push(this._t(op === "below" ? "cond_live_off_above" : "cond_live_off_below", { value: info.off_level }));
      } else if (info.on_level != null) {
        parts.push(this._t("cond_live_on_at", { value: info.on_level }));
      }
    }
    const dot = info && info.active ? "🟢" : "⚪";
    return `<span data-cond-live="${path}" style="opacity:0.75;font-size:0.8em;white-space:nowrap">${parts.length ? `${dot} ${parts.join(" · ")}` : ""}</span>`;
  }

  // Refreshes just the live numbers next to each numeric condition, so a
  // periodic refresh doesn't re-render (and steal focus from) a field
  // being edited.
  _patchConditionLive() {
    this.querySelectorAll("[data-cond-live]").forEach((el) => {
      const path = el.getAttribute("data-cond-live");
      const c = this._conditionByPath(path);
      if (!c) return;
      const unit = (this._hass?.states[c.entity_id]?.attributes || {}).unit_of_measurement || "";
      const tmp = document.createElement("div");
      tmp.innerHTML = this._renderConditionLive(c, path, c.operator, unit);
      el.innerHTML = tmp.firstElementChild ? tmp.firstElementChild.innerHTML : "";
    });
  }

  _conditionByPath(path) {
    const [scope, scopeKey, conditionId] = path.split("|");
    let pool = [];
    if (scope === "room") {
      const room = (this._config_data.rooms || []).find((r) => r.id === scopeKey);
      pool = (room && room.custom_conditions) || [];
    } else if (scope === "house") {
      pool = this._config_data.house_conditions || [];
    } else if (scope === "floor") {
      pool = (this._config_data.floor_conditions || []).filter((c) => c.floor_id === scopeKey);
    }
    return pool.find((c) => c.id === conditionId) || null;
  }

  // Entity + device label ids for one entity, as reported by list_entities.
  _entityLabels(entityId) {
    const entity = (this._entities || []).find((e) => e.entity_id === entityId);
    return (entity && entity.labels) || [];
  }

  // What a season's labels pick up: lamps already in a RoomFlow room
  // (controlled automatically) vs. labelled lamps not added to any room
  // yet (RoomFlow can't control those until they are).
  // One collapsible line per linked label ("Jul" / "Ej Jul"): label name,
  // how many lamps carry it and how many of those are in a room, with an
  // arrow that expands the full list (open state in _openSeasonLabels,
  // keyed "<seasonId>|only" / "<seasonId>|hide", collapsed by default).
  _renderSeasonLabelInfo(season) {
    const roomByEntity = {};
    this._config_data.rooms.forEach((r) => (r.devices || []).forEach((d) => (roomByEntity[d.entity_id] = r.name)));
    const line = (labelId, kind, iconName) => {
      if (!labelId) return "";
      const label = (this._labels || []).find((l) => l.label_id === labelId);
      const labelled = (this._entities || [])
        .filter((e) => (e.labels || []).includes(labelId))
        .sort((a, b) => a.name.localeCompare(b.name));
      const inRooms = labelled.filter((e) => roomByEntity[e.entity_id]).length;
      const key = `${season.id}|${kind}`;
      const isOpen = !!this._openSeasonLabels[key];
      const listHtml = isOpen
        ? `<div style="margin:2px 0 4px 28px">
            ${labelled.length
              ? labelled
                  .map(
                    (e) => `<div>${e.name} <small style="opacity:0.7">(${
                      roomByEntity[e.entity_id] || `<span style="color:var(--warning-color)">${this._t("season_label_not_in_room")}</span>`
                    })</small></div>`
                  )
                  .join("")
              : `<div>${this._t("season_label_empty")}</div>`}
          </div>`
        : "";
      return `
        <div class="rf-season-label-toggle" data-season-label-toggle="${key}" style="display:flex;align-items:center;gap:6px;cursor:pointer;margin-top:2px">
          ${icon(isOpen ? "mdi:chevron-down" : "mdi:chevron-right")}
          ${icon(iconName)}
          <span>${label ? label.name : labelId}: ${this._t("season_label_count", { n: labelled.length, r: inRooms })}</span>
        </div>
        ${listHtml}`;
    };
    const html =
      line(season.label_id, "only", "mdi:label-outline") + line(season.hide_label_id, "hide", "mdi:label-off-outline");
    return html ? `<div class="rf-help" style="margin:2px 0 0 0">${html}</div>` : "";
  }

  _renderSeasonsBox() {
    const seasons = this._config_data.seasons || [];
    const labels = this._labels || [];
    const rows = seasons
      .map((s, i) => {
        const st = this._hass && this._hass.states[s.entity_id];
        const labelSelect = (attr, selectedId, titleKey) => `
          <select ${attr}="${s.id}" title="${this._t(titleKey)}">
            <option value="">${this._t("season_label_none")}</option>
            ${labels
              .map((l) => `<option value="${l.label_id}" ${l.label_id === selectedId ? "selected" : ""}>${l.name}</option>`)
              .join("")}
          </select>`;
        return `
      <div class="rf-cond">
        <div class="rf-cond-line">
          ${switchEl(`data-season-toggle="${s.id}" ${st && st.state === "on" ? "checked" : ""} title="${this._t("season_toggle_title")}"`)}
          ${textField(`data-season-name="${s.id}" value="${s.name || ""}" placeholder="${this._t("name_placeholder")}" style="width:140px"`)}
          <small style="opacity:0.7">${s.entity_id}</small>
          <span title="${this._t("season_label_title")}" style="opacity:0.7;font-size:0.85em">${icon("mdi:label-outline")}</span>
          ${labelSelect("data-season-label", s.label_id, "season_label_title")}
          <span title="${this._t("season_hide_label_title")}" style="opacity:0.7;font-size:0.85em">${icon("mdi:label-off-outline")}</span>
          ${labelSelect("data-season-hide-label", s.hide_label_id, "season_hide_label_title")}
          <button class="rf-icon-btn" data-move-season-up="${s.id}" ${i === 0 ? "disabled" : ""}>${icon("mdi:arrow-up")}</button>
          <button class="rf-icon-btn" data-move-season-down="${s.id}" ${i === seasons.length - 1 ? "disabled" : ""}>${icon("mdi:arrow-down")}</button>
          <button class="rf-icon-btn rf-danger" data-remove-season="${s.id}">${icon("mdi:close")}</button>
        </div>
        ${this._renderSeasonAuto(s)}
        ${this._renderSeasonLabelInfo(s)}
      </div>`;
      })
      .join("");

    return this._block("seasons", "mdi:calendar-star", this._t("seasons_header"), seasons.length, `
        <div class="rf-help">${this._t("seasons_help")}</div>
        ${rows}
        <div style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <input id="new-season-name" placeholder="${this._t("season_name_placeholder")}" style="width:180px" />
          <button id="add-season-btn" class="rf-btn rf-btn-flat">${icon("mdi:plus")}${this._t("add")}</button>
        </div>`, true);
  }

  // When a season switches itself: a yearly date range ("MM-DD" auto_start
  // / auto_end, inclusive, may wrap the new year) and/or a calendar entity
  // (optionally only events whose title contains calendar_match). See
  // switch.py's _season_auto_active.
  _renderSeasonAuto(s) {
    const locale = this._lang || undefined;
    const monthName = (m) => new Date(2024, m - 1, 1).toLocaleString(locale, { month: "short" });
    const datePicker = (field, value) => {
      const [mm, dd] = (value || "").split("-");
      return `
        <input type="number" min="1" max="31" data-season-auto="${s.id}|${field}|day" value="${dd ? parseInt(dd, 10) : ""}" placeholder="-" style="width:52px" />
        <select data-season-auto="${s.id}|${field}|month">
          <option value="">-</option>
          ${Array.from({ length: 12 }, (_, i) => i + 1)
            .map((m) => `<option value="${m}" ${mm && parseInt(mm, 10) === m ? "selected" : ""}>${monthName(m)}</option>`)
            .join("")}
        </select>`;
    };
    return `
      <div class="rf-cond-line" style="font-size:0.9em" title="${this._t("season_auto_title")}">
        ${icon("mdi:calendar-sync-outline")}
        <span style="opacity:0.8">${this._t("season_auto_label")} ${this._t("season_auto_from")}</span>
        ${datePicker("auto_start", s.auto_start)}
        <span style="opacity:0.8">${this._t("season_auto_to")}</span>
        ${datePicker("auto_end", s.auto_end)}
        <input list="all-entities-list" data-season-calendar="${s.id}" value="${s.calendar_entity || ""}"
          placeholder="${this._t("season_calendar_placeholder")}" title="${this._t("season_calendar_title")}" style="width:170px" />
        ${s.calendar_entity
          ? `<input data-season-calendar-match="${s.id}" value="${s.calendar_match || ""}"
              placeholder="${this._t("season_calendar_match_placeholder")}" title="${this._t("season_calendar_match_title")}" style="width:150px" />`
          : ""}
      </div>`;
  }

  // Per-device season rules - only rendered once at least one season exists.
  _renderDeviceSeasons(deviceKey, device) {
    const seasons = this._config_data.seasons || [];
    if (!seasons.length) return "";
    const rules = device.seasons || {};
    const entityLabels = this._entityLabels(device.entity_id);
    const rows = seasons
      .map((s) => {
        const mode = rules[s.id] || "";
        // Same precedence as _device_season_rules: hide label beats only label.
        const hideLabelled = !!s.hide_label_id && entityLabels.includes(s.hide_label_id);
        const onlyLabelled = !!s.label_id && entityLabels.includes(s.label_id);
        const labelled = hideLabelled || onlyLabelled;
        const option = (value, label) => `<option value="${value}" ${mode === value ? "selected" : ""}>${label}</option>`;
        // "" = no explicit choice: follows the season's labels if this
        // lamp has one, else unaffected.
        const autoText = hideLabelled
          ? this._t("season_mode_auto_hide_label")
          : onlyLabelled
            ? this._t("season_mode_auto_label")
            : this._t("season_mode_none");
        return `
        <div style="display:flex;align-items:center;gap:8px;margin-top:6px">
          <span style="min-width:90px">${s.name}</span>
          <select data-device-season="${deviceKey}|${s.id}">
            ${option("", autoText)}
            ${labelled ? option("none", this._t("season_mode_none")) : ""}
            ${option("only", this._t("season_mode_only"))}
            ${option("hide", this._t("season_mode_hide"))}
          </select>
        </div>`;
      })
      .join("");
    return `
      <div class="rf-card" style="margin-top:8px">
        <div class="rf-card-title" style="font-size:0.95em">${icon("mdi:calendar-star")}${this._t("device_seasons_header")}</div>
        <div class="rf-help" style="margin-top:0">${this._t("device_seasons_help")}</div>
        ${rows}
      </div>
    `;
  }

  _renderHouseConditionsBox() {
    const conditions = this._config_data.house_conditions || [];
    const rows = this._renderConditionRows(conditions, {
      scope: "house",
      scopeKey: () => "",
      nameAttr: (c) => `data-house-condition-name="${c.id}"`,
      entityAttr: (c) => `data-house-condition-entity="${c.id}"`,
      createAttr: (c) => `data-create-house-condition-input="${c.id}"`,
      stateAttr: (c) => `data-house-condition-state="${c.id}"`,
      autoOffAttr: (c) => `data-house-condition-autooff="${c.id}"`,
      autoOffWeekendAttr: (c) => `data-house-condition-autooff-weekend="${c.id}"`,
      offAwayAttr: (c) => `data-house-condition-offaway="${c.id}"`,
      restoreAttr: (c) => `data-house-condition-restore="${c.id}"`,
      moveUpAttr: (c) => `data-move-house-condition-up="${c.id}"`,
      moveDownAttr: (c) => `data-move-house-condition-down="${c.id}"`,
      removeAttr: (c) => `data-remove-house-condition="${c.id}"`,
    });

    return this._block("house", "mdi:home-outline", this._t("house_conditions_header"), conditions.length, `
        <div class="rf-help">${this._t("house_conditions_box_help")}</div>
        ${rows}
        <div style="margin-top:10px">
          <button class="rf-btn rf-btn-flat" data-add-house-condition>${icon("mdi:plus")}${this._t("add_condition").replace(/^\+\s*/, "")}</button>
        </div>`, true);
  }

  _renderFloorConditionsBox(floor) {
    const conditions = (this._config_data.floor_conditions || []).filter((c) => c.floor_id === floor.floor_id);
    const rows = this._renderConditionRows(conditions, {
      scope: "floor",
      scopeKey: (c) => c.floor_id,
      nameAttr: (c) => `data-floor-condition-name="${c.id}"`,
      entityAttr: (c) => `data-floor-condition-entity="${c.id}"`,
      createAttr: (c) => `data-create-floor-condition-input="${c.id}"`,
      stateAttr: (c) => `data-floor-condition-state="${c.id}"`,
      autoOffAttr: (c) => `data-floor-condition-autooff="${c.id}"`,
      autoOffWeekendAttr: (c) => `data-floor-condition-autooff-weekend="${c.id}"`,
      offAwayAttr: (c) => `data-floor-condition-offaway="${c.id}"`,
      restoreAttr: (c) => `data-floor-condition-restore="${c.id}"`,
      moveUpAttr: (c) => `data-move-floor-condition-up="${c.id}"`,
      moveDownAttr: (c) => `data-move-floor-condition-down="${c.id}"`,
      removeAttr: (c) => `data-remove-floor-condition="${c.id}"`,
    });

    return this._block(`floor|${floor.floor_id}`, floor.icon || "mdi:floor-plan", floor.name, conditions.length, `
        <div class="rf-help">${this._t("floor_conditions_box_help")}</div>
        ${rows}
        <div style="margin-top:10px">
          <button class="rf-btn rf-btn-flat" data-add-floor-condition="${floor.floor_id}">${icon("mdi:plus")}${this._t("add_condition").replace(/^\+\s*/, "")}</button>
        </div>`, conditions.length > 0);
  }

  _renderRoomButtons(room) {
    const triggers = this._config_data.button_triggers || [];
    const actionLabels = {
      toggle: this._t("action_toggle"),
      off: this._t("action_off"),
      apply_now: this._t("action_apply_now"),
      force_period: this._t("action_force_period"),
      toggle_condition: this._t("action_toggle_condition"),
    };
    const roomPeriods = this._roomPeriods(room);
    const roomConditions = room.custom_conditions || [];

    const rows = (room.buttons || [])
      .map((b) => {
        const trigger = triggers.find((t) => t.id === b.trigger_id);
        const actionText =
          actionLabels[b.action] +
          (b.action === "force_period" && b.force_period
            ? ` (${roomPeriods.find((p) => p.id === b.force_period)?.name || b.force_period})`
            : "") +
          (b.action === "toggle_condition" && b.condition_id
            ? ` (${roomConditions.find((c) => c.id === b.condition_id)?.name || b.condition_id})`
            : "");
        return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px">
          <span style="display:flex;align-items:center;gap:6px;font-size:0.9em">${icon("mdi:gesture-tap-button")}${trigger ? trigger.name : this._t("button_trigger_missing")} → ${actionText}</span>
          <button class="rf-icon-btn rf-danger" data-remove-room-button="${room.id}|${b.id}">${icon("mdi:close")}</button>
        </div>`;
      })
      .join("");

    const triggerOptions = triggers.map((t) => `<option value="${t.id}">${t.name}</option>`).join("");
    const periodOptions = roomPeriods.map((p) => `<option value="${p.id}">${p.name}</option>`).join("");
    const conditionOptions = roomConditions.map((c) => `<option value="${c.id}">${c.name}</option>`).join("");

    return this._block(`room-buttons|${room.id}`, "mdi:gesture-tap-button", this._t("room_buttons_header"), (room.buttons || []).length, `
        <div class="rf-help">${this._t(triggers.length ? "room_buttons_help" : "no_button_triggers_hint")}</div>
        ${rows}
        <div class="rf-room-button-add" style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <select data-field="trigger">
            <option value="">${this._t("choose_button_trigger_option")}</option>
            ${triggerOptions}
          </select>
          <select data-field="action">
            <option value="toggle">${actionLabels.toggle}</option>
            <option value="off">${actionLabels.off}</option>
            <option value="apply_now">${actionLabels.apply_now}</option>
            <option value="force_period">${actionLabels.force_period}</option>
            <option value="toggle_condition">${actionLabels.toggle_condition}</option>
          </select>
          <span data-field="period-wrap" style="display:none">
            <select data-field="period">${periodOptions}</select>
          </span>
          <span data-field="condition-wrap" style="display:none">
            ${roomConditions.length
              ? `<select data-field="condition"><option value="">${this._t("choose_condition_option")}</option>${conditionOptions}</select>`
              : `<span class="rf-help" style="margin:0">${this._t("no_conditions_for_toggle_hint")}</span>`}
          </span>
          <button data-add-room-button="${room.id}" class="rf-btn rf-btn-flat">${icon("mdi:plus")}${this._t("add")}</button>
        </div>`);
  }

  // Page heading shared by every view: icon tile, title, one-line intro.
  _pageHeader(iconName, title, sub = "", actionsHtml = "") {
    return `
      <div class="rf-page-header">
        <div class="rf-page-title">
          <div class="rf-page-icon">${icon(iconName)}</div>
          <div>
            <h2>${title}</h2>
            ${sub ? `<div class="rf-page-sub">${sub}</div>` : ""}
          </div>
        </div>
        ${actionsHtml ? `<div class="rf-page-actions">${actionsHtml}</div>` : ""}
      </div>`;
  }

  // A collapsible section on a page: header with icon, title and an item
  // count, body only rendered while open. Open state per key lives in
  // _openBlocks; `defaultOpen` applies until the user toggles it.
  _block(key, iconName, title, count, bodyHtml, defaultOpen = false) {
    if (!this._openBlocks) this._openBlocks = {};
    const open = this._openBlocks[key] ?? defaultOpen;
    return `
      <section class="rf-block">
        <div class="rf-block-head" data-block-toggle="${key}" data-block-default="${defaultOpen ? 1 : 0}">
          ${icon(iconName)}
          <span class="rf-block-title">${title}</span>
          ${count ? `<span class="rf-count">${count}</span>` : ""}
          ${icon(open ? "mdi:chevron-up" : "mdi:chevron-down", "", "rf-caret")}
        </div>
        ${open ? `<div class="rf-block-body">${bodyHtml}</div>` : ""}
      </section>`;
  }

  _renderCustomConditionsBox(room) {
    const conditions = room.custom_conditions || [];
    const key = (c) => `${room.id}|${c.id}`;
    const rows = this._renderConditionRows(conditions, {
      scope: "room",
      scopeKey: () => room.id,
      nameAttr: (c) => `data-condition-name="${key(c)}"`,
      entityAttr: (c) => `data-condition-entity="${key(c)}"`,
      createAttr: (c) => `data-create-condition-input="${key(c)}"`,
      stateAttr: (c) => `data-condition-state="${key(c)}"`,
      autoOffAttr: (c) => `data-condition-autooff="${key(c)}"`,
      autoOffWeekendAttr: (c) => `data-condition-autooff-weekend="${key(c)}"`,
      offAwayAttr: (c) => `data-condition-offaway="${key(c)}"`,
      restoreAttr: (c) => `data-condition-restore="${key(c)}"`,
      moveUpAttr: (c) => `data-move-custom-condition-up="${key(c)}"`,
      moveDownAttr: (c) => `data-move-custom-condition-down="${key(c)}"`,
      removeAttr: (c) => `data-remove-custom-condition="${key(c)}"`,
    });

    return this._block(`room-conditions|${room.id}`, "mdi:tune-variant", this._t("custom_conditions_header"), conditions.length, `
        <div class="rf-help">${this._t("custom_conditions_help")}</div>
        ${rows}
        <div style="margin-top:10px">
          <button class="rf-btn rf-btn-flat" data-add-custom-condition="${room.id}">${icon("mdi:plus")}${this._t("add_condition").replace(/^\+\s*/, "")}</button>
        </div>`);
  }

  // One row of period tabs for the whole room: clicking a period here
  // switches every device below to that same period at once (see the
  // data-room-period-tab handler in _onClick), so you can compare what all
  // of the room's devices are set to do for one period side by side,
  // instead of opening each device and clicking through its own tabs
  // individually. Devices can still be flipped to a different period on
  // their own below afterward for a closer look at just that one.
  _renderRoomPeriodTabs(room) {
    const periods = this._roomPeriods(room);
    if (!periods.length) return "";
    const activePeriod = this._activeRoomPeriod[room.id] || periods[0].id;
    const tabsHtml = periods
      .map(
        (p) => `
      <button data-room-period-tab="${room.id}|${p.id}" class="${p.id === activePeriod ? "active" : ""}">
        ${icon(periodIcon(p.id))}${p.name}
      </button>`
      )
      .join("");
    return `
      <div class="rf-period-bar">
        <span class="rf-period-bar-label">${this._t("period_picker_label")}</span>
        <div class="rf-segment">${tabsHtml}</div>
      </div>`;
  }

  _renderRoom(room) {
    const devicesHtml = room.devices.map((d) => this._renderDevice(room, d)).join("");
    const availEntities = this._availableEntities(room);
    const entityOptions = availEntities
      .map((e) => `<option value="${e.entity_id}">${e.name} (${e.entity_id})</option>`)
      .join("");
    const floor = this._floorForRoom(room.id);
    const area = room.area_id ? (this._areas || []).find((a) => a.area_id === room.area_id) : null;
    const subtitle = [area && area.name !== room.name ? area.name : null, floor ? floor.name : null]
      .filter(Boolean)
      .join(" · ");
    const deviceCount = this._t(room.devices.length === 1 ? "device_count_one" : "device_count", { n: room.devices.length });

    return `
      <div class="rf-page-header">
        <div class="rf-page-title">
          <div class="rf-page-icon">${icon(this._roomIcon(room))}</div>
          <div>
            <h2>${room.name}</h2>
            <div class="rf-page-sub">${[deviceCount, subtitle].filter(Boolean).join(" · ")}</div>
          </div>
        </div>
        <div class="rf-page-actions">
          <button class="rf-btn" data-apply-room="${room.id}" title="${this._t("test_now_title")}">${icon("mdi:play-outline")}${this._t("test_now")}</button>
          <button class="rf-icon-btn" data-duplicate-room="${room.id}" title="${this._t("duplicate_room")}">${icon("mdi:content-copy")}</button>
          <button class="rf-icon-btn rf-danger" data-remove-room="${room.id}" title="${this._t("remove_room")}">${icon("mdi:delete-outline")}</button>
        </div>
      </div>
      ${this._renderRoomPeriodTabs(room)}
      <div>${devicesHtml || `<div class="rf-empty">${this._t("room_no_devices")}</div>`}</div>
      <div style="margin:4px 0 22px;display:flex;align-items:center;gap:8px">
        <select data-new-device="${room.id}" style="flex:1;max-width:420px">
          <option value="">${this._t("add_device_option")}</option>
          ${entityOptions}
        </select>
      </div>
      ${this._renderCustomConditionsBox(room)}
      ${this._renderRoomButtons(room)}
    `;
  }

  // One behavior variant (Default, Weekend, Away, a condition or a
  // season) for one device/period: on/off plus brightness and colour
  // temperature where the device supports them, laid out on one row.
  // `removable` adds a header with the variant's name and a remove
  // button (turns it back off - see data-variant-disable).
  _renderVariantControls(deviceKey, device, period, variantKey, label, removable) {
    const variant = device.behaviors[period][variantKey];
    const supportsBrightness = !!device.supports_brightness;
    const supportsColorTemp = !!device.supports_color_temp;
    const fieldPrefix = `${deviceKey}|${period}|${variantKey}`;
    const variantClass = this._variantClass(variantKey);
    const isOn = variant.state === "on";
    const brightness = variant.brightness ?? 255;

    const headHtml = removable
      ? `<div class="rf-variant-head">
          <div class="rf-variant-title">${icon(VARIANT_ICONS[variantClass])}${label}</div>
          <button class="rf-icon-btn rf-danger" data-variant-disable="${fieldPrefix}" title="${this._t("exception_remove_title")}">${icon("mdi:close")}</button>
        </div>`
      : "";

    return `
      <div class="rf-variant rf-variant-${variantClass}">
        ${headHtml}
        <div class="rf-variant-controls">
          <label style="cursor:pointer;display:flex;align-items:center;gap:8px">
            ${switchEl(`data-field="${fieldPrefix}|state" ${isOn ? "checked" : ""}`)}
            ${isOn ? this._t("summary_on") : this._t("summary_off")}
          </label>
          ${
            supportsBrightness
              ? `<div class="rf-slider-row" style="${isOn ? "" : "opacity:0.4"}" title="${this._t("brightness_label")}">
                  ${icon("mdi:brightness-6")}
                  <input type="range" min="1" max="255" value="${brightness}" data-field="${fieldPrefix}|brightness" />
                  <span class="rf-slider-val" data-brightness-val="${fieldPrefix}">${pct(brightness)} %</span>
                </div>`
              : "<span></span>"
          }
          ${
            supportsColorTemp
              ? `<div class="rf-slider-row" style="${isOn ? "" : "opacity:0.4"}" title="${this._t("color_temp_label")}">
                  ${icon("mdi:thermometer")}
                  <input type="range" min="2000" max="6500" step="100" value="${variant.color_temp_kelvin ?? 3000}" data-field="${fieldPrefix}|color_temp_kelvin" />
                  <span class="rf-slider-val" data-kelvin-val="${fieldPrefix}">${variant.color_temp_kelvin ?? 3000} K</span>
                </div>`
              : "<span></span>"
          }
        </div>
      </div>
    `;
  }

  _variantClass(variantKey) {
    if (["default", "weekend", "away"].includes(variantKey)) return variantKey;
    return variantKey.startsWith("season:") ? "season" : "condition";
  }

  // Short text for what a variant does: "Off", "On · 60 % · 2700 K".
  _variantText(device, variant) {
    if (!variant) return "";
    if (variant.state !== "on") return this._t("summary_off");
    const parts = [this._t("summary_on")];
    if (device.supports_brightness) parts.push(`${pct(variant.brightness ?? 255)} %`);
    if (device.supports_color_temp && variant.color_temp_kelvin) parts.push(`${variant.color_temp_kelvin} K`);
    return parts.join(" · ");
  }

  // Every exception a device can have this period, in priority-display
  // order: weekend, away, the room's conditions, then seasons.
  _deviceExceptionKeys(room, device) {
    const keys = [];
    if (this._hasDayType()) keys.push({ key: "weekend", label: this._t("variant_weekend") });
    if (this._hasHome()) keys.push({ key: "away", label: this._t("variant_away") });
    this._conditionsForRoom(room).forEach((c) =>
      keys.push({ key: c.id, label: c.name || this._t("condition_fallback_name") })
    );
    (this._config_data.seasons || []).forEach((season) => {
      if ((device.seasons || {})[season.id] === "hide") return;
      keys.push({ key: `season:${season.id}`, label: season.name || season.id });
    });
    return keys;
  }

  // One line under the device name: how it's controlled this period and
  // what it does, plus a tag per exception that's set up.
  _deviceSummaryHtml(room, device, period) {
    const control = (device.control && device.control[period]) || { mode: "schedule" };
    const behaviors = (device.behaviors && device.behaviors[period]) || {};
    const modeIcons = { schedule: "mdi:calendar-clock-outline", motion: "mdi:motion-sensor", button: "mdi:gesture-tap-button" };
    let main;
    if (control.mode === "button") main = this._t("summary_manual");
    else if (control.mode === "motion") main = `${this._t("summary_motion")} · ${this._variantText(device, behaviors.default)}`;
    else main = this._variantText(device, behaviors.default);
    const tags = this._deviceExceptionKeys(room, device)
      .filter(({ key }) => behaviors[key] && behaviors[key].enabled)
      .map(({ key, label }) => {
        const cls = this._variantClass(key);
        return `<span class="rf-tag rf-tag-${cls}" title="${label}: ${this._variantText(device, behaviors[key])}">${icon(VARIANT_ICONS[cls])}${label}</span>`;
      });
    Object.entries(device.seasons || {}).forEach(([seasonId, mode]) => {
      const season = (this._config_data.seasons || []).find((x) => x.id === seasonId);
      if (!season || !["only", "hide"].includes(mode)) return;
      tags.push(`<span class="rf-tag rf-tag-season">${icon("mdi:calendar-star")}${this._t(mode === "only" ? "summary_only_season" : "summary_off_season", { name: season.name })}</span>`);
    });
    return `${icon(modeIcons[control.mode] || modeIcons.schedule)}<span>${main || "-"}</span>${tags.join("")}`;
  }

  _renderControlMode(deviceKey, device, period) {
    const control = (device.control && device.control[period]) || {
      mode: "schedule",
      motion_sensor_id: null,
      motion_on: true,
      motion_off: true,
    };
    const motionSensors = this._config_data.motion_sensors || [];
    const motionAvailable = motionSensors.length > 0;
    const fieldPrefix = `${deviceKey}|${period}`;
    const groupName = `rf-control-mode|${fieldPrefix}`;

    const modeOption = (value, iconName, label) => `
      <label class="${control.mode === value ? "active" : ""}">
        <input type="radio" name="${groupName}" value="${value}" data-control-mode="${fieldPrefix}" ${
          control.mode === value ? "checked" : ""
        } />
        ${icon(iconName)} ${label}
      </label>
    `;

    let motionSubHtml = "";
    if (control.mode === "motion") {
      const deviceMotion = device.motion || { enabled: false, off_delay_minutes: null };
      const selectedDefinition = motionSensors.find((m) => m.id === control.motion_sensor_id);
      const definitionOptions = motionSensors
        .map((m) => `<option value="${m.id}" ${m.id === control.motion_sensor_id ? "selected" : ""}>${m.name}</option>`)
        .join("");
      motionSubHtml = `
        <div style="margin-top:6px;margin-left:24px;font-size:0.9em">
          <div>
            <span style="opacity:0.7">${this._t("motion_sensor_which_label")}</span>
            <select data-control-motion-sensor="${fieldPrefix}">
              <option value="">${this._t("choose_motion_sensor_option")}</option>
              ${definitionOptions}
            </select>
          </div>
          <label style="cursor:pointer;display:flex;align-items:center;gap:6px;margin-top:6px">
            ${switchEl(`data-control-motion-on="${fieldPrefix}" ${control.motion_on !== false ? "checked" : ""}`)}
            ${this._t("motion_turns_on")}
          </label>
          <label style="cursor:pointer;display:flex;align-items:center;gap:6px">
            ${switchEl(`data-control-motion-off="${fieldPrefix}" ${control.motion_off !== false ? "checked" : ""}`)}
            ${this._t("motion_turns_off")}
          </label>
          <div style="margin-top:4px">
            ${this._t("device_off_after")}
            ${textField(`type="number" min="1" placeholder="${(selectedDefinition && selectedDefinition.timeout_minutes) || 10}" value="${
                deviceMotion.off_delay_minutes !== null && deviceMotion.off_delay_minutes !== undefined
                  ? deviceMotion.off_delay_minutes
                  : ""
              }" data-device-motion-delay="${deviceKey}" style="width:55px"`)}
            ${this._t("device_off_after_suffix")}
          </div>
        </div>
      `;
    }

    const modeHelp = { schedule: "control_mode_schedule_help", motion: "control_mode_motion_help", button: "control_mode_button_help" };
    return `
      <div>
        <div class="rf-sub-title">${this._t("control_mode_label")}</div>
        <div class="rf-segment">
          ${modeOption("schedule", "mdi:calendar-clock-outline", this._t("control_mode_schedule"))}
          ${motionAvailable ? modeOption("motion", "mdi:motion-sensor", this._t("control_mode_motion")) : ""}
          ${modeOption("button", "mdi:gesture-tap-button", this._t("control_mode_button"))}
        </div>
        <div class="rf-help">${this._t(modeHelp[control.mode] || modeHelp.schedule)}${
          !motionAvailable ? ` ${this._t("no_motion_sensors_hint")}` : ""
        }</div>
        ${motionSubHtml}
      </div>
    `;
  }

  _renderDeviceButtons(deviceKey, device) {
    const triggers = this._config_data.button_triggers || [];
    const actionLabels = {
      toggle: this._t("device_action_toggle"),
      off: this._t("device_action_off"),
      dim_up: this._t("device_action_dim_up"),
      dim_down: this._t("device_action_dim_down"),
      hold_dim: this._t("device_action_hold_dim"),
    };
    const isLight = device.type === "light";

    const rows = (device.buttons || [])
      .map((b) => {
        const trigger = triggers.find((t) => t.id === b.trigger_id);
        return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px">
          <span style="display:flex;align-items:center;gap:6px;font-size:0.9em">${icon("mdi:gesture-tap-button")}${trigger ? trigger.name : this._t("button_trigger_missing")} → ${actionLabels[b.action] || b.action}</span>
          <button class="rf-icon-btn rf-danger" data-remove-device-button="${deviceKey}|${b.id}">${icon("mdi:close")}</button>
        </div>`;
      })
      .join("");

    const triggerOptions = triggers.map((t) => `<option value="${t.id}">${t.name}</option>`).join("");
    // Dimming only makes sense for lights - an outlet/switch has no
    // brightness to step.
    const dimOptionsHtml = isLight
      ? `
          <option value="dim_up">${actionLabels.dim_up}</option>
          <option value="dim_down">${actionLabels.dim_down}</option>
          <option value="hold_dim">${actionLabels.hold_dim}</option>`
      : "";

    return `
      <div class="rf-card" style="margin-top:8px">
        <div class="rf-card-title" style="font-size:0.95em">${icon("mdi:gesture-tap-button")}${this._t("device_buttons_header")}</div>
        ${triggers.length ? "" : `<div class="rf-help" style="margin-top:0">${this._t("no_button_triggers_hint")}</div>`}
        ${rows}
        <div class="rf-device-button-add" style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <select data-field="trigger">
            <option value="">${this._t("choose_button_trigger_option")}</option>
            ${triggerOptions}
          </select>
          <select data-field="action">
            <option value="toggle">${actionLabels.toggle}</option>
            <option value="off">${actionLabels.off}</option>
            ${dimOptionsHtml}
          </select>
          <button data-add-device-button="${deviceKey}" class="rf-btn rf-btn-flat">${icon("mdi:plus")}${this._t("add")}</button>
        </div>
      </div>
    `;
  }

  // Device-wide away setting (every period at once) - same compact row
  // as a variant, with its own enable switch in the header.
  _renderAwayDefault(deviceKey, device) {
    const away = device.away_default || { enabled: false, state: "off" };
    const awayPrefix = `${deviceKey}|__away_default`;
    const isOn = away.state === "on";
    const brightness = away.brightness ?? 255;
    const controls = away.enabled
      ? `<div class="rf-variant-controls">
          <label style="cursor:pointer;display:flex;align-items:center;gap:8px">
            ${switchEl(`data-away-default-field="${deviceKey}|state" ${isOn ? "checked" : ""}`)}
            ${isOn ? this._t("summary_on") : this._t("summary_off")}
          </label>
          ${device.supports_brightness
            ? `<div class="rf-slider-row" style="${isOn ? "" : "opacity:0.4"}">
                ${icon("mdi:brightness-6")}
                <input type="range" min="1" max="255" value="${brightness}" data-away-default-field="${deviceKey}|brightness" />
                <span class="rf-slider-val" data-brightness-val="${awayPrefix}">${pct(brightness)} %</span>
              </div>`
            : "<span></span>"}
          ${device.supports_color_temp
            ? `<div class="rf-slider-row" style="${isOn ? "" : "opacity:0.4"}">
                ${icon("mdi:thermometer")}
                <input type="range" min="2000" max="6500" step="100" value="${away.color_temp_kelvin ?? 3000}" data-away-default-field="${deviceKey}|color_temp_kelvin" />
                <span class="rf-slider-val" data-kelvin-val="${awayPrefix}">${away.color_temp_kelvin ?? 3000} K</span>
              </div>`
            : "<span></span>"}
        </div>`
      : "";
    return `
      <div class="rf-variant rf-variant-away">
        <label class="rf-variant-title" style="cursor:pointer;gap:8px">
          ${switchEl(`data-away-default-enabled="${deviceKey}" ${away.enabled ? "checked" : ""}`)}
          ${icon(VARIANT_ICONS.away)}${this._t("away_default_label")}
        </label>
        <div class="rf-help">${this._t("away_default_help")}</div>
        ${controls}
      </div>
    `;
  }

  _renderDevice(room, device) {
    const deviceKey = `${room.id}:${device.entity_id}`;
    const isUnassigned = device.entity_id.startsWith("unassigned.");
    // Collapsed by default: the header's summary line says what the device
    // does this period, so a room reads at a glance. Open to edit.
    const isOpen = this._openDevices[deviceKey] === true;
    const periods = this._roomPeriods(room);
    const activePeriod =
      this._activeRoomPeriod[room.id] || this._activeTab[deviceKey] || (periods[0] && periods[0].id);

    let bodyHtml = "";
    if (isOpen && activePeriod && device.behaviors && device.behaviors[activePeriod]) {
      const behaviors = device.behaviors[activePeriod];
      const periodName = (periods.find((p) => p.id === activePeriod) || {}).name || activePeriod;
      const control = (device.control && device.control[activePeriod]) || { mode: "schedule" };

      // Every possible exception gets a (disabled) variant up front, so
      // the "+" chips below always have something to switch on.
      const exceptions = this._deviceExceptionKeys(room, device);
      exceptions.forEach(({ key }) => {
        if (!behaviors[key]) behaviors[key] = emptyVariant(behaviors.default, true);
      });
      const enabled = exceptions.filter(({ key }) => behaviors[key].enabled);
      const available = exceptions.filter(({ key }) => !behaviors[key].enabled);

      const normalHtml =
        control.mode === "button"
          ? `<div class="rf-help" style="margin-top:0">${this._t("normal_manual_help")}</div>`
          : this._renderVariantControls(deviceKey, device, activePeriod, "default", this._t("variant_default"), false);

      const exceptionsHtml = `
        ${enabled
          .map(({ key, label }) =>
            this._renderVariantControls(deviceKey, device, activePeriod, key, label, true)
          )
          .join("")}
        ${available.length
          ? `<div class="rf-add-chips" style="${enabled.length ? "margin-top:10px" : ""}">
              ${enabled.length ? "" : `<span class="rf-help" style="margin:0 4px 0 0">${this._t("exceptions_none")}</span>`}
              ${available
                .map(
                  ({ key, label }) => `<button class="rf-add-chip" data-variant-enable="${deviceKey}|${activePeriod}|${key}">
                    ${icon("mdi:plus")}${label}</button>`
                )
                .join("")}
            </div>`
          : enabled.length ? "" : `<div class="rf-help" style="margin-top:0">${this._t("exceptions_unavailable")}</div>`}`;

      let transitionHtml = "";
      if (device.type === "light") {
        const deviceTransition = device.transitions ? device.transitions[activePeriod] : null;
        const globalDefault = this._config_data.default_transitions
          ? this._config_data.default_transitions[activePeriod] ?? 0
          : 0;
        transitionHtml = `
          <div style="font-size:0.9em;display:flex;align-items:center;gap:8px">
            ${icon("mdi:transition")}
            ${this._t("transition_time_label", { s: globalDefault })}
            <input type="number" min="0" step="0.5" placeholder="${globalDefault}" value="${deviceTransition !== null && deviceTransition !== undefined ? deviceTransition : ""}" data-transition="${deviceKey}|${activePeriod}" style="width:80px" />
          </div>`;
      }

      const moreOpen = !!(this._openDeviceMore || {})[deviceKey];
      const moreHtml = moreOpen
        ? `<div style="display:flex;flex-direction:column;gap:10px">
            ${transitionHtml}
            ${this._hasHome() ? this._renderAwayDefault(deviceKey, device) : ""}
            ${this._renderDeviceSeasons(deviceKey, device)}
            ${this._renderDeviceButtons(deviceKey, device)}
          </div>`
        : "";

      bodyHtml = `
        <div class="rf-device-body">
          ${this._renderControlMode(deviceKey, device, activePeriod)}
          <div>
            <div class="rf-sub-title">${this._t("normal_label", { period: periodName })}</div>
            ${normalHtml}
          </div>
          <div>
            <div class="rf-sub-title">${this._t("exceptions_label")}</div>
            <div class="rf-help" style="margin:-2px 0 8px">${this._t("exceptions_help")}</div>
            ${exceptionsHtml}
          </div>
          <div class="rf-more">
            <button class="rf-btn rf-btn-flat" style="padding-left:0" data-device-more="${deviceKey}">
              ${icon(moreOpen ? "mdi:chevron-up" : "mdi:chevron-down")}${this._t("device_more")}
            </button>
            ${moreHtml}
          </div>
        </div>
      `;
    }

    const assignBarHtml = isUnassigned
      ? `
        <div class="rf-device-assign" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;background:var(--warning-color,#f0ad4e22)">
          ${icon("mdi:alert-circle-outline")}
          <span>${this._t("assign_entity_hint")}</span>
          <select data-assign-entity-select>
            <option value="">${this._t("assign_entity_placeholder")}</option>
            ${this._availableEntities(room)
              .map((e) => `<option value="${e.entity_id}">${e.name} (${e.entity_id})</option>`)
              .join("")}
          </select>
          <button class="rf-btn rf-btn-flat" data-set-device-entity="${room.id}|${device.entity_id}">${this._t("assign_entity_button")}</button>
        </div>`
      : "";

    return `
      <div class="rf-device${isOpen ? " rf-open" : ""}">
        <div class="rf-device-header" data-device-toggle="${deviceKey}">
          <div class="rf-device-main">
            <div class="rf-device-avatar ${this._liveStatusClass(device)}" data-live-avatar="${deviceKey}">${icon(this._deviceHeaderIcon(device))}</div>
            <div class="rf-device-titles">
              <span class="rf-device-text" title="${device.entity_id}">${device.name}</span>
              <div class="rf-device-summary">
                ${isUnassigned ? this._t("assign_entity_unassigned_label") : activePeriod ? this._deviceSummaryHtml(room, device, activePeriod) : ""}
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:2px;flex:none">
            <span class="rf-badge ${this._liveStatusClass(device)}" data-live-status="${deviceKey}">${this._liveStatusText(device)}</span>
            <button class="rf-icon-btn rf-danger" data-remove-device="${room.id}|${device.entity_id}" title="${this._t("remove_device_title")}">${icon("mdi:delete-outline")}</button>
            ${icon(isOpen ? "mdi:chevron-up" : "mdi:chevron-down", "", "rf-caret")}
          </div>
        </div>
        ${assignBarHtml}
        ${bodyHtml}
      </div>
    `;
  }

  getCardSize() {
    return 6;
  }
}

customElements.define("roomflow-card", RoomFlowCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "roomflow-card",
  name: "RoomFlow",
  description: "Control lights and outlets per room based on time of day",
});
