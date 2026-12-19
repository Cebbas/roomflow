"""RoomFlow: control lights/outlets per room based on time of day, day type,
presence, physical buttons and motion/threshold triggers."""
from __future__ import annotations

import asyncio
import logging
import voluptuous as vol
from datetime import time as dt_time, timedelta
from pathlib import Path

from homeassistant.components import panel_custom
from homeassistant.components.frontend import async_remove_panel
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, Event, ServiceCall
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.service import async_register_admin_service
from homeassistant.helpers import area_registry as ar, device_registry as dr, entity_registry as er
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import (
    async_track_state_change_event,
    async_track_time_change,
    async_track_time_interval,
    async_call_later,
)
from homeassistant.helpers.storage import Store
from homeassistant.helpers.sun import get_astral_event_date
from homeassistant.util import dt as dt_util

from .const import (
    ATTR_PERIOD_ID,
    ATTR_SCHEDULE_ID,
    SERVICE_CLEAR_FORCED_PERIOD,
    SERVICE_FORCE_PERIOD,
    DOMAIN,
    VERSION,
    STORAGE_KEY,
    STORAGE_VERSION,
    CONF_TIME_SENSOR,
    CONF_DAY_TYPE_SENSOR,
    CONF_DAY_TYPE_SENSOR_INVERTED,
    CONF_HOME_SENSOR,
    CONF_PERIOD_MAP,
    CONF_TIME_MODE,
    CONF_DAY_TYPE_MODE,
    CONF_HOME_MODE,
    CONF_SCHEDULE,
    CONF_WEEKEND_DAYS,
    CONF_PERSON_ENTITIES,
    CONF_TIME_SOURCES,
    CONF_SUN_EVENTS,
    CONF_ILLUMINANCE_SENSOR,
    CONF_ILLUMINANCE_THRESHOLDS,
    CONF_PERIOD_BOOLEANS,
    CONF_DEVICE_NAME,
    CONF_AREA_ID,
    CONDITION_TYPE_TIME,
    CONDITION_TYPE_SUN,
    CONDITION_TYPE_NUMERIC,
    CONDITION_TYPE_STATE,
    CONDITION_TYPE_DAY_TYPE,
    CONDITION_TYPE_HOME,
    DAY_TYPE_MODE_SENSOR,
    DAY_TYPE_MODE_WEEKDAY_SELECTION,
    HOME_MODE_SENSOR,
    HOME_MODE_PERSONS,
    WEEKDAY_KEYS,
    DEFAULT_WEEKEND_DAYS,
    DEFAULT_DEVICE_NAME,
    LEGACY_PERIOD_KEY_MAP,
    DEVICE_TYPE_LIGHT,
    DEVICE_TYPE_OUTLET,
    EVENT_DEVICE_PROFILES,
    TIMED_CLICK_TYPES,
    SEASON_MODE_ONLY,
    SEASON_MODE_HIDE,
    CLICK_TYPE_SHORT_TIMED,
    CLICK_TYPE_LONG_TIMED,
    DEFAULT_LONG_PRESS_MS,
    CLICK_TYPE_DOUBLE_TIMED,
    DEFAULT_DOUBLE_PRESS_MS,
    SINGLE_TAP_CLICK_TYPES,
    CLICK_TYPE_HOLD,
    HOLD_DIM_STEP,
    HOLD_DIM_INTERVAL_SECONDS,
    HOLD_DIM_MAX_SECONDS,
    STALE_EVENT_MAX_AGE_SECONDS,
    WEEKEND_STATES,
    HOME_STATES,
    DEFAULT_TRANSITIONS,
    DEFAULT_SCHEDULE_ID,
    SIGNAL_RECOMPUTE,
    infer_schedules,
    periods_for_schedule,
    transitions_for_schedule,
    infer_day_type_mode,
    infer_home_mode,
)
from .devices import async_get_roomflow_device
from .ghost_on import async_setup_ghost_on_detector
from .logs import async_load_logs, log_button_press, log_device_change, log_period_change
from .thresholds import NumericConditionTracker, OPERATOR_RISE, async_seed_from_recorder, is_numeric_condition
# websocket_api is imported lazily inside async_setup_entry (below), not
# here at module level - it now imports condition-cascade helpers back
# from this module (_active_room_conditions and friends), which aren't
# defined yet this early in the file; importing it only once this module
# has finished executing avoids a circular-import error at startup.

_LOGGER = logging.getLogger(__name__)

# How long after (re)start a period waits for its sensors - see _natural_period.
STARTUP_GRACE = timedelta(minutes=3)

# _resolve_status_text's three fixed (non-user-named) outcomes, as
# sentinels rather than literal English words - it has no access to the
# viewer's language, unlike the frontend (see detectLang/STRINGS in
# roomflow-card.js). Two different audiences read its return value:
# sensor.py resolves these back to the stable English words below for the
# actual House/Floor/Room status sensors' native_value (state text should
# stay a stable, machine-parseable value - not vary with a browser's
# language, and not something an automation matching on it would need to
# track); the Overview tab (ws_get_dashboard) instead sends the sentinel
# straight through, and the card translates it itself (see
# _displayStatusText) the same way it already does for period/condition
# names.
STATUS_SENTINEL_ACTIVE = "__status_active__"
STATUS_SENTINEL_AWAY = "__status_away__"
STATUS_SENTINEL_WEEKEND = "__status_weekend__"
STATUS_SENTINEL_TEXT = {
    STATUS_SENTINEL_ACTIVE: "Active",
    STATUS_SENTINEL_AWAY: "Away",
    STATUS_SENTINEL_WEEKEND: "Weekend",
}

PLATFORMS: list[str] = ["sensor", "binary_sensor", "switch"]

# The card lives inside this component (custom_components/roomflow/www/) so
# copying just this one folder is enough - no separate copy into config/www
# and no manual Lovelace resource registration.
_CARD_URL_PATH = "/roomflow_static"
# ?v=<version> busts the browser's own cache of the module on every release -
# StaticPathConfig's cache_headers=False below only controls what the HA
# server sends, it doesn't stop a browser (or its ES-module cache) from
# reusing a previously-fetched copy of this exact URL for the rest of the
# tab's session, which otherwise silently runs stale card JS against a
# newer backend until the user manually hard-refreshes.
_CARD_JS_URL = f"{_CARD_URL_PATH}/roomflow-card.js?v={VERSION}"


def _pick_manual_on_behavior(
    behaviors: dict,
    active_condition_ids: list[str],
    day_type: str,
    home_state: str,
    away_default: dict | None = None,
    active_season_ids: list[str] | None = None,
) -> dict | None:
    """Same tier order `_pick_behavior` uses (condition > away > season > weekend >
    default) for a manual "turn on" button press specifically - except an
    off-resolving tier never gets to veto it. A condition/away override
    that's only there to force things off automatically (e.g. a "Natt"
    condition bound to a global night switch) shouldn't also block a
    deliberate manual on for as long as that condition happens to stay
    active - only a tier that itself wants "on" can supply the press's
    target; anything that resolves "off" (or isn't enabled/active for
    this period) is skipped in favour of the next tier. Falls through to
    the period's own default as the final answer either way, even if
    that's "off" too - a device with no configured "on" value anywhere
    for this period genuinely has none to give."""
    for condition_id in active_condition_ids:
        condition_cfg = behaviors.get(condition_id)
        if condition_cfg and condition_cfg.get("enabled") and condition_cfg.get("state") == "on":
            return condition_cfg
    away_cfg = behaviors.get("away")
    if away_cfg and away_cfg.get("enabled") and home_state == "away" and away_cfg.get("state") == "on":
        return away_cfg
    if away_default and away_default.get("enabled") and home_state == "away" and away_default.get("state") == "on":
        return away_default
    for season_id in active_season_ids or []:
        season_cfg = behaviors.get(season_id)
        if season_cfg and season_cfg.get("enabled") and season_cfg.get("state") == "on":
            return season_cfg
    weekend_cfg = behaviors.get("weekend")
    if weekend_cfg and weekend_cfg.get("enabled") and day_type == "weekend" and weekend_cfg.get("state") == "on":
        return weekend_cfg
    return behaviors.get("default")


def _pick_behavior(
    behaviors: dict,
    active_condition_ids: list[str],
    day_type: str,
    home_state: str,
    default_enabled: bool = True,
    away_default: dict | None = None,
    active_season_ids: list[str] | None = None,
) -> dict | None:
    """Pick the right variant for a device/period: room conditions (in
    priority order) > this period's own away override > the device-wide
    away default (used only when the period has no away override of its
    own) > an active season's own variant (e.g. the kitchen lamp warmer
    during Jul) > weekend > default. A season variant stands in for the
    period's normal target, so like the default it's skipped while the
    period's control mode isn't "schedule". Returns None if nothing applies - including
    when the period's control mode isn't "schedule" (`default_enabled`
    False), meaning "leave this device alone" here, while away/weekend/
    condition overrides still act if enabled."""
    for condition_id in active_condition_ids:
        condition_cfg = behaviors.get(condition_id)
        if condition_cfg and condition_cfg.get("enabled"):
            return condition_cfg
    away_cfg = behaviors.get("away")
    if away_cfg and away_cfg.get("enabled") and home_state == "away":
        return away_cfg
    if away_default and away_default.get("enabled") and home_state == "away":
        return away_default
    if default_enabled:
        for season_id in active_season_ids or []:
            season_cfg = behaviors.get(season_id)
            if season_cfg and season_cfg.get("enabled"):
                return season_cfg
    weekend_cfg = behaviors.get("weekend")
    if weekend_cfg and weekend_cfg.get("enabled") and day_type == "weekend":
        return weekend_cfg
    default_cfg = behaviors.get("default")
    if default_cfg and default_enabled:
        return default_cfg
    return None


def _control_mode(device: dict, period: str) -> dict:
    """Per-period control mode for a device: which mechanism is allowed to
    act on it this period - "schedule" (ambient time/day-type/home-state
    ticks), "motion" (only the motion-sensor definition referenced by
    motion_sensor_id, optionally split into separate on/off reactions via
    motion_on/motion_off), or "button" (left alone by both; only touched
    by an explicit bound button/Test-now/force_period call). Falls back to
    inferring from the pre-control-mode fields (device-wide motion.enabled,
    per-period behaviors.default.enabled) for configs the card hasn't
    resaved with an explicit "control" block yet - such configs have no
    definition to reference, so motion_sensor_id is None until the device
    is re-pointed at one in the card."""
    control = (device.get("control") or {}).get(period)
    if control:
        return {
            "mode": control.get("mode", "schedule"),
            "motion_sensor_id": control.get("motion_sensor_id"),
            "motion_on": control.get("motion_on", True),
            "motion_off": control.get("motion_off", True),
        }
    if device.get("motion", {}).get("enabled"):
        return {"mode": "motion", "motion_sensor_id": None, "motion_on": True, "motion_off": True}
    default_cfg = _normalize_behaviors(device.get("behaviors", {}).get(period)).get("default")
    if default_cfg and default_cfg.get("enabled", True) is False:
        return {"mode": "button", "motion_sensor_id": None, "motion_on": True, "motion_off": True}
    return {"mode": "schedule", "motion_sensor_id": None, "motion_on": True, "motion_off": True}


def _condition_pins_device(device: dict, period: str, active_condition_ids: list[str]) -> bool:
    """True while one of the room's active conditions (e.g. a "Mys bad"
    switch) has its own enabled variant for this device this period. For a
    motion-controlled device that variant then holds for as long as the
    condition is on: ambient re-applies set it like a schedule device, and
    motion's off/dim countdown leaves it alone - nobody wants the bathroom
    to go dark ten minutes into a bath. Motion takes over again when the
    condition ends (see _resume_motion_control)."""
    behaviors = _normalize_behaviors(device.get("behaviors", {}).get(period))
    return any((behaviors.get(cid) or {}).get("enabled") for cid in active_condition_ids)


def _condition_restores_buttons(hass: HomeAssistant, room: dict, cfg: dict, condition_id: str) -> bool:
    """True if the active condition with this id that applies to the room
    (its own, its floor's or the house's - ids repeat across scopes, e.g.
    every "stadning") is flagged restore_button_devices."""
    floor_id = _room_floor_id(hass, room)
    candidates = (
        list(room.get("custom_conditions", []))
        + [c for c in cfg.get("floor_conditions", []) if c.get("floor_id") == floor_id]
        + list(cfg.get("house_conditions", []))
    )
    # Same notion of "active" as the apply path: a room condition switched
    # on through a same-named house/floor one (its own switch stays off)
    # counts too - otherwise house Städning never snapshots the room's
    # button lights and they stay on after it ends.
    if condition_id not in _active_room_conditions(hass, room, cfg):
        return False
    return any(c.get("id") == condition_id and c.get("restore_button_devices") for c in candidates)


def _snapshot_light_state(hass: HomeAssistant, entity_id: str) -> dict | None:
    """The device's current on/off (and brightness) as a behavior that
    would put it back - None if its state is unknown/unavailable. Used to
    restore a "button" device once a condition stops holding it."""
    state = hass.states.get(entity_id)
    if state is None or state.state not in ("on", "off"):
        return None
    if state.state == "off":
        return {"state": "off"}
    snapshot = {"state": "on"}
    brightness = state.attributes.get("brightness")
    if brightness is not None:
        snapshot["brightness"] = round(brightness)
    color_temp = state.attributes.get("color_temp_kelvin")
    if color_temp is not None:
        snapshot["color_temp_kelvin"] = color_temp
    return snapshot


def _behavior_signature(behavior: dict) -> tuple:
    """A comparable snapshot of what a behavior asks for, used to tell
    "the schedule's target actually changed" apart from "we're just being
    asked to re-apply the same thing again" (ambient ticks re-resolve and
    re-apply on every trigger, not only when something differs). Two
    resolved behaviors that ask for the same practical outcome compare
    equal even if a different tier (condition/away/weekend/default)
    produced them."""
    if behavior.get("state") != "on":
        return ("off",)
    return ("on", behavior.get("brightness"), behavior.get("color_temp_kelvin"))


def _click_type_value_matches(click_type: str | None, *candidates: str | None) -> bool:
    """True if a button-trigger's click_type ("single"/"double"/"long", or
    "any"/unset to always match) is a case-insensitive substring of any of
    the given candidate strings. Shared by both button-trigger mechanisms
    (entity state-change and raw HA bus event) so "single" matching a
    derived "single_press" value means the same thing either way -
    integrations/devices don't agree on exact vocabulary, so a substring
    match covers more real-world button hardware than an exact comparison
    would."""
    click_type = click_type or "any"
    if click_type == "any":
        return True
    return any(click_type.lower() in (candidate or "").lower() for candidate in candidates)


def _button_event_kind(state) -> str | None:
    """Coarse kind of a button entity state, for double-tap detection:
    "release", "long" (e.g. patched Plejd's long_press, fired while still
    held), "tap" (a completed short tap the hardware classified itself,
    e.g. patched Plejd's single_press), "press" (a bare press with no
    classification, e.g. stock Plejd), or None. Reads both the plain state
    and the event_type attribute, same as _click_type_matches."""
    if state is None:
        return None
    candidates = [
        (state.state or "").lower(),
        ((state.attributes or {}).get("event_type") or "").lower(),
    ]
    if any("release" in c for c in candidates):
        return "release"
    if any("long" in c for c in candidates):
        return "long"
    if any(k in c for c in candidates for k in ("single", "short")):
        return "tap"
    if any("press" in c for c in candidates):
        return "press"
    return None


def _click_type_matches(trigger: dict, event: Event) -> bool:
    """True if a button-trigger definition's click_type matches what this
    entity state-change event reports - checked against either the new
    state's plain state string (covers e.g. a derived "single_press"
    sensor) or its event_type attribute (covers native event.* entities,
    e.g. Zigbee2MQTT/ZHA reporting "single_push"/"1_single")."""
    new_state = event.data.get("new_state")
    if new_state is None:
        return False
    return _click_type_value_matches(
        trigger.get("click_type"), new_state.state, (new_state.attributes or {}).get("event_type")
    )


def _is_stale_reconnect_event(old_state, new_state) -> bool:
    """True if this looks like a flaky BLE/mesh link re-announcing an old
    button press after reconnecting, rather than a genuine new one. Only
    meaningful for the `event` domain, whose state is always the ISO
    timestamp of when it last fired: a real press always reports a
    timestamp close to now, so a reported timestamp far in the past -
    specifically arriving right after the entity was `unavailable` a
    moment ago, exactly the reconnect signature observed - is almost
    certainly the entity re-transmitting its last cached state rather
    than a fresh physical press."""
    if old_state is None or new_state is None:
        return False
    if new_state.domain != "event":
        return False
    # An event entity's state is the time it last fired; "unknown" means
    # it hasn't fired since it (re)appeared. Plejd's come back from a
    # reconnect/restart as "unknown" but still carrying the last
    # event_type (e.g. "press") - seen live: that started a hold-dim ramp
    # that ran the living-room stars to 100% at night, since no release
    # ever followed.
    if new_state.state in ("unknown", "unavailable"):
        return True
    if old_state.state not in ("unavailable", "unknown"):
        return False
    reported = dt_util.parse_datetime(new_state.state)
    if reported is None:
        return False
    age = (dt_util.utcnow() - dt_util.as_utc(reported)).total_seconds()
    return age > STALE_EVENT_MAX_AGE_SECONDS


def _event_match_ok(trigger: dict, profile: dict, event: Event) -> bool:
    """True if a raw-bus-event trigger's event_match filters (e.g. a
    specific Shelly device_id/channel) all agree with what this event
    reports - a blank/unset field in event_match means "don't filter on
    this one". Compared as trimmed strings since the frontend may store
    some fields (e.g. channel) as numbers while the event itself may report
    them as int or str depending on the integration that fired it."""
    match = trigger.get("event_match") or {}
    for key in profile["match_fields"]:
        expected = match.get(key)
        if expected in (None, ""):
            continue
        if str(event.data.get(key)).strip() != str(expected).strip():
            return False
    return True


def _button_attachments_for_trigger(cfg: dict, trigger_id: str) -> list[tuple[dict, dict | None, dict]]:
    """Every (room, device, attachment) that subscribes to a given button
    trigger definition - device is None for a room-level attachment
    (whole-room toggle/off, or a schedule-wide apply_now/force_period).
    The same trigger can be attached from multiple places at once, unlike
    the old flat one-entry-per-binding list."""
    result: list[tuple[dict, dict | None, dict]] = []
    for room in cfg.get("rooms", []):
        for attachment in room.get("buttons", []):
            if attachment.get("trigger_id") == trigger_id:
                result.append((room, None, attachment))
        for device in room.get("devices", []):
            for attachment in device.get("buttons", []):
                if attachment.get("trigger_id") == trigger_id:
                    result.append((room, device, attachment))
    return result


def _numeric_tracker(hass: HomeAssistant) -> NumericConditionTracker:
    data = hass.data.setdefault(DOMAIN, {})
    if "numeric_tracker" not in data:
        data["numeric_tracker"] = NumericConditionTracker(hass)
    return data["numeric_tracker"]


def _rise_trigger_condition(trigger: dict) -> dict:
    """A motion definition's "threshold_rise" trigger in the shape the
    numeric tracker evaluates: rise `rise` over the last
    `baseline_minutes`, released with hysteresis / after `max_minutes`."""
    return {
        "entity_id": trigger.get("entity_id"),
        "operator": OPERATOR_RISE,
        "value": trigger.get("rise") if trigger.get("rise") is not None else 10,
        "baseline_minutes": trigger.get("baseline_minutes"),
        "hysteresis": trigger.get("hysteresis"),
        "max_minutes": trigger.get("max_minutes"),
    }


def _all_conditions(cfg: dict) -> list[dict]:
    """Every house, floor and room condition (not seasons)."""
    conditions = list(cfg.get("house_conditions", [])) + list(cfg.get("floor_conditions", []))
    for room in cfg.get("rooms", []):
        conditions.extend(room.get("custom_conditions", []))
    return conditions


def _condition_active(hass: HomeAssistant, condition: dict) -> bool:
    if is_numeric_condition(condition):
        # above/below/rise on a sensor - see thresholds.py
        return _numeric_tracker(hass).evaluate(condition)
    entity_id = condition.get("entity_id")
    expected = condition.get("state")
    if not entity_id or not expected:
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.state == expected


def _room_floor_id(hass: HomeAssistant, room: dict) -> str | None:
    """The HA floor a room's Area belongs to (Settings -> Areas -> floor) -
    RoomFlow has no floor concept of its own, it just reads the one HA's
    own floor registry already provides."""
    area_id = room.get("area_id")
    if not area_id:
        return None
    area = ar.async_get(hass).async_get_area(area_id)
    return area.floor_id if area else None


def _active_house_conditions(hass: HomeAssistant, cfg: dict) -> list[str]:
    """IDs of the house-wide conditions (cfg.house_conditions) that are
    currently true, in priority order - same shape/semantics as a room's
    own custom_conditions, just scoped to the whole house instead of one
    room (e.g. replacing the old hus_scener_bortrest/stadning cascade)."""
    return [
        condition["id"]
        for condition in cfg.get("house_conditions", [])
        if _condition_active(hass, condition)
    ]


def _active_floor_conditions(hass: HomeAssistant, cfg: dict, floor_id: str | None) -> list[str]:
    """IDs of the conditions (cfg.floor_conditions) scoped to one floor
    that are currently true, in priority order - only ever non-empty for
    a floor_id an area is actually assigned to."""
    if not floor_id:
        return []
    return [
        condition["id"]
        for condition in cfg.get("floor_conditions", [])
        if condition.get("floor_id") == floor_id and _condition_active(hass, condition)
    ]


def _active_room_conditions(hass: HomeAssistant, room: dict, cfg: dict) -> list[str]:
    """IDs of conditions currently true for this room, in priority order
    (list order = priority, top = highest): the room's own custom
    conditions first, then any active condition shared by its floor (via
    the room's HA Area -> floor assignment), then any active house-wide
    condition - mirroring the old per-room/per-floor/per-house scene
    cascade this replaces (room's own scene beats the floor's, which
    beats the house's)."""
    floor_active = _active_floor_conditions(hass, cfg, _room_floor_id(hass, room))
    house_active = _active_house_conditions(hass, cfg)
    # A room condition named like an active floor/house one (e.g. the
    # room's own "Natt" while the house's "Natt" is on) counts as active
    # too, so turning a condition on for the whole house also applies each
    # room's own settings for it - not only those stored on the house
    # condition itself.
    wider = {
        (condition.get("name") or "").strip().casefold()
        for condition in (cfg.get("house_conditions") or []) + (cfg.get("floor_conditions") or [])
        if condition["id"] in floor_active or condition["id"] in house_active
    }
    wider.discard("")
    active = [
        condition["id"]
        for condition in room.get("custom_conditions", [])
        if _condition_active(hass, condition)
        or (condition.get("name") or "").strip().casefold() in wider
    ]
    active.extend(floor_active)
    active.extend(house_active)
    return active


def _active_season_ids(hass: HomeAssistant, cfg: dict) -> set[str]:
    """IDs of the seasons (cfg.seasons, e.g. Vinter/Jul) whose backing
    switch is currently on. Same {id, name, entity_id, state} shape as a
    condition, so _condition_active matches them the same way."""
    return {season["id"] for season in cfg.get("seasons", []) if _condition_active(hass, season)}


def _ordered_active_season_ids(hass: HomeAssistant, cfg: dict) -> list[str]:
    """Behavior keys of the active seasons' per-device variants
    ("season:<id>" - prefixed so a season can never collide with a
    condition id), in the card's list order (top = highest priority). See
    _pick_behavior."""
    active = _active_season_ids(hass, cfg)
    return [f"season:{season['id']}" for season in cfg.get("seasons", []) if season["id"] in active]


def _entity_label_ids(hass: HomeAssistant, entity_id: str | None) -> set[str]:
    """HA label ids on an entity plus on the device it belongs to - a label
    is as often put on the device (Settings -> Devices) as on the entity."""
    if not entity_id:
        return set()
    entry = er.async_get(hass).async_get(entity_id)
    if entry is None:
        return set()
    labels = set(entry.labels)
    if entry.device_id:
        device_entry = dr.async_get(hass).async_get(entry.device_id)
        if device_entry:
            labels |= device_entry.labels
    return labels


def _device_season_rules(hass: HomeAssistant, device: dict, cfg: dict) -> dict[str, str]:
    """Effective {season_id: mode} for a device: its explicit choice in
    device.seasons wins (including "none", an explicit opt-out), otherwise
    the season's HA labels decide - label_id implies "only" (e.g. label
    "Jul" on all Christmas lights), hide_label_id implies "hide" (e.g.
    "Ej Jul" on the lamps they replace); "hide" wins if a device has both.
    Rules for a since-deleted season are dropped."""
    explicit = device.get("seasons") or {}
    rules: dict[str, str] = {}
    labels: set[str] | None = None
    for season in cfg.get("seasons", []):
        season_id = season["id"]
        if season_id in explicit:
            rules[season_id] = explicit[season_id]
            continue
        if not (season.get("label_id") or season.get("hide_label_id")):
            continue
        if labels is None:
            labels = _entity_label_ids(hass, device.get("entity_id"))
        if season.get("hide_label_id") in labels:
            rules[season_id] = SEASON_MODE_HIDE
        elif season.get("label_id") in labels:
            rules[season_id] = SEASON_MODE_ONLY
    return rules


def _device_season_blocked(hass: HomeAssistant, device: dict, cfg: dict) -> bool:
    """True if a device's season rules (see _device_season_rules) currently
    keep it switched off - either a season it's hidden during is active
    (e.g. the lamp a Christmas star replaces), or it's limited to seasons
    and none of them is active (the Christmas star itself, outside Jul).
    "hide" wins over "only" if both apply."""
    rules = _device_season_rules(hass, device, cfg)
    if not rules:
        return False
    active_ids = _active_season_ids(hass, cfg)
    only_ids = []
    for season_id, mode in rules.items():
        if mode == SEASON_MODE_HIDE and season_id in active_ids:
            return True
        if mode == SEASON_MODE_ONLY:
            only_ids.append(season_id)
    return bool(only_ids) and not any(season_id in active_ids for season_id in only_ids)


def _off_when_away_entities(hass: HomeAssistant, cfg: dict) -> list[str]:
    """Entity ids of every house/floor/room condition flagged
    off_when_away that's currently active - the scenes (Mys, Städning,
    Natt, ...) to switch off the moment the house goes from home to away,
    so none of them outlives everyone leaving. Deduplicated, since several
    rooms' conditions can point at the same shared helper."""
    result: list[str] = []
    for condition in _all_conditions(cfg):
        entity_id = condition.get("entity_id")
        if is_numeric_condition(condition):
            continue  # a sensor reading, nothing to switch off
        if condition.get("off_when_away") and entity_id not in result and _condition_active(hass, condition):
            result.append(entity_id)
    return result


def _condition_name(cfg: dict, condition_id: str, room: dict | None = None) -> str | None:
    """Looks up a condition id's display name across every tier it could
    have come from - a room's own custom_conditions (only searched when a
    room is given), then floor_conditions, then house_conditions - so the
    room/floor/house status sensors can show *whichever* tier's condition
    actually won without needing to know which one it was."""
    pools = []
    if room is not None:
        pools.append(room.get("custom_conditions", []))
    pools.append(cfg.get("floor_conditions", []))
    pools.append(cfg.get("house_conditions", []))
    for pool in pools:
        for condition in pool:
            if condition.get("id") == condition_id:
                return condition.get("name")
    return None


def _resolve_status_text(
    cfg: dict,
    active_ids: list[str],
    period: str | None,
    day_type: str,
    home_state: str,
    room: dict | None = None,
) -> str | None:
    """The display text for a room/floor/house status: whichever
    condition is active wins (highest priority first - see
    _active_room_conditions/_active_floor_conditions/
    _active_house_conditions), else away if that applies, else the
    current period name. Shared by the Room/Floor/House status sensors
    (sensor.py) and the Overview tab's status summary (ws_get_dashboard
    in websocket_api.py) so the two can never disagree. The away/
    no-name-active outcomes come back as sentinels (see
    STATUS_SENTINEL_TEXT above), not literal English words - this
    function has no notion of the viewer's language.

    day_type deliberately isn't checked here (there used to be a blanket
    "day_type == weekend -> show Weekend" fallback before period, taking
    priority over it): a schedule that actually distinguishes weekday/
    weekend already does so with separate periods (e.g. "Dag" vs "Helg
    Dag" - see the main schedule), so the period name itself already
    says "weekend" when it should. The blanket fallback only ever
    masked that more specific name behind a generic "Weekend"/"Helg" -
    for a schedule with no such split it simply shows the plain weekday
    period name year-round, which beats a vague, time-of-day-blind
    "Weekend" label."""
    if active_ids:
        return _condition_name(cfg, active_ids[0], room) or STATUS_SENTINEL_ACTIVE
    if home_state == "away":
        return STATUS_SENTINEL_AWAY
    if period:
        # Not .capitalize() - that lowercases everything after the first
        # letter, which is harmless for a single-word name ("dag" ->
        # "Dag") but mangles a multi-word one ("Helg Dag" -> "Helg dag").
        # By the time a name reaches here it's already properly cased
        # (or the caller's own raw period id as a last-resort fallback,
        # already lowercase either way) - nothing left to fix up.
        return period
    return None


def _normalize_behaviors(raw: dict) -> dict:
    """Backward compatibility: older formats stored the behavior directly
    without a 'default' wrapper."""
    if not raw:
        return {}
    if "default" in raw or "weekend" in raw or "away" in raw:
        return raw
    return {"default": raw}


def _device_domain(device: dict) -> str:
    return "light" if device.get("type") == DEVICE_TYPE_LIGHT else "switch"


def _parse_hms(raw: str) -> dt_time:
    hour, minute, *rest = (int(part) for part in raw.split(":"))
    return dt_time(hour, minute, rest[0] if rest else 0)


def _weekday_key(now_date) -> str:
    return WEEKDAY_KEYS[now_date.weekday()]


def _sun_boundary(hass: HomeAssistant, event: str, offset_minutes: int) -> dt_time | None:
    """Today's local time-of-day for one solar event + offset. None if the
    event doesn't occur today (polar day/night) or isn't a real astral.sun
    attribute (e.g. stale/invalid data) - a condition using it simply fails
    to match rather than crashing the rest of the room."""
    try:
        event_dt = get_astral_event_date(hass, event, dt_util.now())
    except AttributeError:
        _LOGGER.warning("RoomFlow: unrecognized sun event '%s'", event)
        return None
    if event_dt is None:
        return None
    local_dt = dt_util.as_local(event_dt) + timedelta(minutes=offset_minutes)
    return local_dt.time()


def _clamp_time(value: dt_time, earliest: str | None, latest: str | None) -> dt_time:
    """Clamp a resolved sun boundary to never be earlier/later than a fixed
    time on any day (a condition's "earliest"/"latest" fields) - e.g.
    sunset, but never before 18:00 and never after 22:00. Blank/unset means
    no clamp on that side."""
    if earliest:
        floor = _parse_hms(earliest)
        if value < floor:
            value = floor
    if latest:
        ceiling = _parse_hms(latest)
        if value > ceiling:
            value = ceiling
    return value


def _condition_boundary(hass: HomeAssistant, condition: dict) -> dt_time | None:
    """The dt_time a time/sun condition compares 'now' against, or None if
    it can't currently be resolved (e.g. a sun event that doesn't occur
    today)."""
    if condition.get("type") == CONDITION_TYPE_TIME:
        value = condition.get("value")
        return _parse_hms(value) if value else None
    boundary = _sun_boundary(hass, condition.get("event") or "sunrise", condition.get("offset_minutes") or 0)
    if boundary is None:
        return None
    return _clamp_time(boundary, condition.get("earliest"), condition.get("latest"))


def _numeric_condition_ok(hass: HomeAssistant, condition: dict) -> bool:
    entity_id = condition.get("entity_id")
    if not entity_id:
        return False
    state = hass.states.get(entity_id)
    if state is None:
        return False
    operator = condition.get("operator", "above")
    raw_value = condition.get("value")
    if operator == "equals":
        return bool(raw_value) and state.state.lower() == str(raw_value).lower()
    try:
        current = float(state.state)
        threshold = float(raw_value)
    except (TypeError, ValueError):
        return False
    return current <= threshold if operator == "below" else current >= threshold


def _state_condition_ok(hass: HomeAssistant, condition: dict) -> bool:
    entity_id = condition.get("entity_id")
    expected = condition.get("value")
    if not entity_id or not expected:
        return False
    state = hass.states.get(entity_id)
    if state is None:
        return False
    matches = state.state.lower() == str(expected).lower()
    return matches if condition.get("operator", "is") == "is" else not matches


def _time_between_ok(condition: dict, now_time: dt_time) -> bool:
    """A time condition with operator "between": true from `value`
    (inclusive) to `end` (exclusive). A start later than the end wraps past
    midnight - "22:00 to 06:00" holds at 23:00 and at 05:00. Equal start
    and end never match; a missing or malformed clock value fails closed."""
    try:
        start = _parse_hms(condition.get("value") or "")
        end = _parse_hms(condition.get("end") or "")
    except ValueError:
        return False
    if start <= end:
        return start <= now_time < end
    return now_time >= start or now_time < end


def _condition_ok(
    hass: HomeAssistant, condition: dict, now_time: dt_time, is_weekend: bool, home_state: str
) -> bool:
    """True if one condition currently holds. Unknown/malformed condition
    types fail closed (never match) rather than raising, so one bad entry
    can't take down the rest of the room's period resolution."""
    ctype = condition.get("type")
    if ctype == CONDITION_TYPE_TIME and condition.get("operator") == "between":
        return _time_between_ok(condition, now_time)
    if ctype in (CONDITION_TYPE_TIME, CONDITION_TYPE_SUN):
        boundary = _condition_boundary(hass, condition)
        if boundary is None:
            return False
        return now_time >= boundary if condition.get("operator") == "after" else now_time < boundary
    if ctype == CONDITION_TYPE_NUMERIC:
        return _numeric_condition_ok(hass, condition)
    if ctype == CONDITION_TYPE_STATE:
        return _state_condition_ok(hass, condition)
    if ctype == CONDITION_TYPE_DAY_TYPE:
        return (condition.get("value") == "weekend") == is_weekend
    if ctype == CONDITION_TYPE_HOME:
        return condition.get("value") == home_state
    return False


def _period_condition_groups_match(
    hass: HomeAssistant, groups: list[dict], now_time: dt_time, is_weekend: bool, home_state: str
) -> bool:
    """A period is active if ANY of its condition groups is fully true -
    OR across groups, AND within a group (see const.py's period docs). An
    empty group (no conditions configured yet) never matches, so a freshly
    added group can't accidentally make its period always active."""
    for group in groups:
        conditions = group.get("conditions") or []
        if conditions and all(_condition_ok(hass, c, now_time, is_weekend, home_state) for c in conditions):
            return True
    return False


def _migrate_period_keys(cfg: dict) -> dict:
    """One-time migration of period dict keys from the legacy Swedish
    identifiers to the canonical English ones. Safe to run on every load."""
    default_transitions = cfg.get("default_transitions")
    if default_transitions:
        for old, new in LEGACY_PERIOD_KEY_MAP.items():
            if old in default_transitions and new not in default_transitions:
                default_transitions[new] = default_transitions.pop(old)

    for room in cfg.get("rooms", []):
        for device in room.get("devices", []):
            behaviors = device.get("behaviors")
            if behaviors:
                for old, new in LEGACY_PERIOD_KEY_MAP.items():
                    if old in behaviors and new not in behaviors:
                        behaviors[new] = behaviors.pop(old)
            transitions = device.get("transitions")
            if transitions:
                for old, new in LEGACY_PERIOD_KEY_MAP.items():
                    if old in transitions and new not in transitions:
                        transitions[new] = transitions.pop(old)
    return cfg


def _migrate_default_transitions_nesting(cfg: dict) -> dict:
    """One-time migration: default_transitions used to be a flat
    {period_id: seconds} map, shared by every room via the single old
    global periods list. Now that periods live inside per-schedule lists
    (see CONF_SCHEDULES in const.py), it nests one level deeper by
    schedule id - wrap the old flat shape under DEFAULT_SCHEDULE_ID so
    every existing room (still pointed at that schedule by default) keeps
    its exact transition timings. Detected by value type (the old shape's
    values are plain numbers, the new shape's are dicts) rather than a
    stored version flag, so it's safe to run unconditionally on every
    load."""
    transitions = cfg.get("default_transitions")
    if transitions and not any(isinstance(v, dict) for v in transitions.values()):
        cfg["default_transitions"] = {DEFAULT_SCHEDULE_ID: transitions}
    return cfg


# Every settings key any previous config-flow generation ever wrote to
# entry.data, now that all of it lives in the card-editable JSON config
# store instead. Copied over once per key so existing installs keep working
# unchanged after upgrading, with no user action required.
_MIGRATABLE_ENTRY_DATA_KEYS = [
    CONF_TIME_MODE,
    CONF_TIME_SOURCES,
    CONF_TIME_SENSOR,
    CONF_PERIOD_MAP,
    CONF_SCHEDULE,
    CONF_SUN_EVENTS,
    CONF_ILLUMINANCE_SENSOR,
    CONF_ILLUMINANCE_THRESHOLDS,
    CONF_PERIOD_BOOLEANS,
    CONF_DAY_TYPE_MODE,
    CONF_DAY_TYPE_SENSOR,
    CONF_WEEKEND_DAYS,
    CONF_HOME_MODE,
    CONF_HOME_SENSOR,
    CONF_PERSON_ENTITIES,
    CONF_DEVICE_NAME,
    CONF_AREA_ID,
]


def _migrate_entry_data_to_config(entry: ConfigEntry, config: dict) -> None:
    for key in _MIGRATABLE_ENTRY_DATA_KEYS:
        if key not in config and key in entry.data:
            config[key] = entry.data[key]


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY)
    stored = await store.async_load()
    config = _migrate_period_keys(stored or {})
    config = _migrate_default_transitions_nesting(config)
    _migrate_entry_data_to_config(entry, config)
    config.setdefault("rooms", [])
    config.setdefault("buttons", [])
    config.setdefault("default_transitions", {DEFAULT_SCHEDULE_ID: dict(DEFAULT_TRANSITIONS)})

    hass.data.setdefault(DOMAIN, {})
    hass.data[DOMAIN]["store"] = store
    hass.data[DOMAIN]["config"] = config
    hass.data[DOMAIN]["entry"] = entry
    hass.data[DOMAIN].setdefault("button_unsubs", [])
    hass.data[DOMAIN].setdefault("button_press_started", {})
    hass.data[DOMAIN].setdefault("button_last_tap", {})
    hass.data[DOMAIN].setdefault("button_tap_class", {})
    hass.data[DOMAIN].setdefault("hold_dim_timers", {})
    hass.data[DOMAIN].setdefault("hold_dim_pending", {})
    hass.data[DOMAIN].setdefault("hold_dim_direction", {})
    hass.data[DOMAIN].setdefault("motion_unsubs", [])
    hass.data[DOMAIN].setdefault("motion_off_timers", {})
    hass.data[DOMAIN].setdefault("motion_active_state", {})
    hass.data[DOMAIN].setdefault("motion_manual_override", {})
    hass.data[DOMAIN].setdefault("motion_expected_off", set())
    hass.data[DOMAIN].setdefault("forced_period", {})
    # {schedule_id: {"period": forced period id, "natural": the naturally
    # resolved period when it was forced}} - see _get_period and
    # _expire_period_overrides. In memory only: a restart drops it.
    hass.data[DOMAIN].setdefault("period_override", {})
    # "room_id:entity_id" of motion devices currently held by an active
    # room condition's own variant - see _condition_pins_device.
    hass.data[DOMAIN].setdefault("condition_pinned", set())
    # "room_id:entity_id" -> the state a "button" device had before an
    # active condition took it over, restored when the condition ends (see
    # _apply_single_device). Saved to its own store, so a restart while a
    # condition is on (or one ending during the restart) still restores.
    held_store: Store = Store(hass, 1, "roomflow.condition_held")
    hass.data[DOMAIN]["condition_held"] = dict(await held_store.async_load() or {})

    def _save_condition_held() -> None:
        snapshot = dict(hass.data[DOMAIN]["condition_held"])
        held_store.async_delay_save(lambda: snapshot, 2)
    hass.data[DOMAIN].setdefault("last_logged_period", {})
    hass.data[DOMAIN].setdefault("last_applied_signature", {})
    hass.data[DOMAIN].setdefault("last_winning_condition", {})
    # See _natural_period: right after (re)start, a period whose sensors
    # haven't reported yet is left unresolved instead of guessed.
    hass.data[DOMAIN]["startup_grace_until"] = dt_util.utcnow() + STARTUP_GRACE
    await async_load_logs(hass)

    # Register websocket commands only once
    if not hass.data[DOMAIN].get("ws_registered"):
        from .websocket_api import async_register_commands

        async_register_commands(hass)
        hass.data[DOMAIN]["ws_registered"] = True

    # These three read hass.data[DOMAIN]["config"] fresh on every call rather
    # than closing over values captured once here, so edits saved from the
    # card's Settings tab take effect immediately - no reload needed, same
    # as how _apply_to_rooms already re-reads "default_transitions" below.

    def _get_period(schedule_id: str | None = None) -> str | None:
        """The period a schedule is in right now: a period override (the
        card's "Force period" / the roomflow.force_period service) wins
        while it lasts, otherwise the naturally resolved one
        (_natural_period). A button's one-shot force_period is separate -
        see "forced_period" in _apply_to_rooms."""
        override = hass.data[DOMAIN]["period_override"].get(schedule_id or DEFAULT_SCHEDULE_ID)
        if override is not None:
            return override["period"]
        return _natural_period(schedule_id)

    def _natural_period(schedule_id: str | None = None) -> str | None:
        """The period a schedule's own conditions resolve to, ignoring any
        forced period."""
        cfg = hass.data[DOMAIN]["config"]
        periods = periods_for_schedule(cfg, schedule_id)  # already priority-ordered (top = highest)
        if dt_util.utcnow() < hass.data[DOMAIN]["startup_grace_until"] and _period_inputs_missing(periods):
            # Just after a restart a sensor a period depends on (e.g. the
            # illuminance sensor Kväll/Dag need) may not have reported yet:
            # resolving now would fall through to a lower period (seen
            # live: Morgon for a few seconds after every restart in the
            # evening, switching morning lights on). Resolve nothing until
            # it's there - a state change or the grace timer re-applies.
            return None
        is_weekend = _get_day_type() == "weekend"
        home_state = _get_home_state()
        now_time = dt_util.now().time()

        # First period (list order, top = highest) with a true condition
        # group wins - see _period_condition_groups_match/_condition_ok
        # above and const.py's period docs for the OR-of-AND-groups shape.
        for period in periods:
            if _period_condition_groups_match(
                hass, period.get("condition_groups", []), now_time, is_weekend, home_state
            ):
                return period["id"]
        return None

    def _period_inputs_missing(periods: list[dict]) -> bool:
        entity_ids = {
            condition.get("entity_id")
            for period in periods
            for group in period.get("condition_groups", []) or []
            for condition in group.get("conditions", []) or []
            if condition.get("type") in (CONDITION_TYPE_NUMERIC, CONDITION_TYPE_STATE)
        }
        cfg = hass.data[DOMAIN]["config"]
        for key in (CONF_HOME_SENSOR, CONF_DAY_TYPE_SENSOR):
            entity_ids.add(cfg.get(key))
        entity_ids.discard(None)
        entity_ids.discard("")
        for entity_id in entity_ids:
            state = hass.states.get(entity_id)
            if state is None or state.state in ("unavailable", "unknown"):
                return True
        return False

    def _get_day_type() -> str:
        cfg = hass.data[DOMAIN]["config"]
        day_type_mode = infer_day_type_mode(cfg)
        if day_type_mode == DAY_TYPE_MODE_WEEKDAY_SELECTION:
            weekend_days = cfg.get(CONF_WEEKEND_DAYS, DEFAULT_WEEKEND_DAYS)
            return "weekend" if _weekday_key(dt_util.now().date()) in weekend_days else "weekday"
        if day_type_mode == DAY_TYPE_MODE_SENSOR:
            day_type_sensor = cfg.get(CONF_DAY_TYPE_SENSOR)
            if day_type_sensor:
                state = hass.states.get(day_type_sensor)
                if state is not None:
                    value = state.state.lower()
                    if value in WEEKEND_STATES:
                        return "weekend"
                    if value in ("on", "off"):
                        # No universal polarity for a plain binary_sensor
                        # (unlike home/away's "on" = home convention): some
                        # report "on" for weekend, others (e.g. a "workday"
                        # sensor) report "on" for weekday.
                        inverted = cfg.get(CONF_DAY_TYPE_SENSOR_INVERTED, False)
                        is_weekend = (value == "off") if inverted else (value == "on")
                        return "weekend" if is_weekend else "weekday"
        return "weekday"

    def _get_home_state() -> str:
        cfg = hass.data[DOMAIN]["config"]
        home_mode = infer_home_mode(cfg)
        if home_mode == HOME_MODE_PERSONS:
            person_entities = cfg.get(CONF_PERSON_ENTITIES, [])
            if not person_entities:
                return "home"
            for person_entity in person_entities:
                state = hass.states.get(person_entity)
                if state is not None and state.state.lower() == "home":
                    return "home"
            return "away"
        if home_mode == HOME_MODE_SENSOR:
            home_sensor = cfg.get(CONF_HOME_SENSOR)
            if home_sensor:
                state = hass.states.get(home_sensor)
                if state is not None:
                    return "home" if state.state.lower() in HOME_STATES else "away"
        return "home"

    # Exposed so the sensor platform can reuse the exact same logic instead
    # of duplicating it
    hass.data[DOMAIN]["get_period_fn"] = _get_period
    hass.data[DOMAIN]["get_day_type_fn"] = _get_day_type
    hass.data[DOMAIN]["get_home_state_fn"] = _get_home_state

    def _device_display_name(entity_id: str) -> str:
        state = hass.states.get(entity_id)
        return state.name if state and state.name else entity_id

    def _behavior_state_label(behavior: dict) -> str:
        if behavior.get("state") != "on":
            return "off"
        parts = ["on"]
        if "brightness" in behavior:
            parts.append(f"{round(behavior['brightness'] / 255 * 100)}%")
        if "color_temp_kelvin" in behavior:
            parts.append(f"{behavior['color_temp_kelvin']}K")
        return " ".join(parts)

    def _period_display_name(schedule_id: str, period_id: str | None) -> str:
        if not period_id:
            return "-"
        schedule = next((s for s in infer_schedules(hass.data[DOMAIN]["config"]) if s["id"] == schedule_id), None)
        period = next((p for p in (schedule["periods"] if schedule else []) if p["id"] == period_id), None)
        return period.get("name", period_id) if period else period_id

    def _log_device_action(
        room: dict, device: dict, state_label: str, schedule_id: str, period_id: str | None, source: str
    ) -> None:
        log_device_change(
            hass,
            room_id=room.get("id"),
            room_name=room.get("name", room.get("id")),
            entity_id=device.get("entity_id"),
            device_name=_device_display_name(device.get("entity_id")),
            state_label=state_label,
            period_name=_period_display_name(schedule_id, period_id),
            source=source,
        )

    def _record_period_change(schedule_id: str, period_id: str, source: str) -> None:
        tracker = hass.data[DOMAIN]["last_logged_period"]
        if tracker.get(schedule_id) == period_id:
            return
        tracker[schedule_id] = period_id
        schedule = next((s for s in infer_schedules(hass.data[DOMAIN]["config"]) if s["id"] == schedule_id), None)
        log_period_change(
            hass,
            schedule_id=schedule_id,
            schedule_name=schedule.get("name", schedule_id) if schedule else schedule_id,
            period_id=period_id,
            period_name=_period_display_name(schedule_id, period_id),
            source=source,
        )

    async def _apply_device(
        room: dict,
        device: dict,
        behavior: dict,
        transition: float | None,
        schedule_id: str,
        period_id: str | None,
        source: str,
    ) -> bool:
        try:
            await _apply_behavior(hass, device, behavior, transition)
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning(
                "RoomFlow: could not apply behavior to %s: %s",
                device.get("entity_id"),
                err,
            )
            return False
        _log_device_action(room, device, _behavior_state_label(behavior), schedule_id, period_id, source)
        return True

    async def _apply_single_device(
        room: dict,
        device: dict,
        period: str,
        day_type: str,
        home_state: str,
        active_condition_ids: list[str],
        default_transitions: dict,
        schedule_id: str,
        source: str,
        respect_manual_override: bool = False,
    ) -> None:
        entity_id = device["entity_id"]
        signature_key = f"{room['id']}:{entity_id}"
        held = hass.data[DOMAIN]["condition_held"]
        condition_took_over = False
        if _device_season_blocked(hass, device, hass.data[DOMAIN]["config"]):
            # Out of season (or hidden by an active one) - kept off
            # regardless of period, control mode, condition or away state.
            behavior = {"state": "off"}
            if signature_key in held:
                del held[signature_key]
                _save_condition_held()
        else:
            raw_behaviors = device.get("behaviors", {}).get(period)
            if not raw_behaviors:
                return
            behaviors = _normalize_behaviors(raw_behaviors)
            control = _control_mode(device, period)
            # The condition (if any) whose variant decides this device now -
            # when a condition newly takes over (e.g. Natt switched on) its
            # target is applied even if it matches what was last applied,
            # so a light switched on by hand meanwhile still turns off.
            winner_id = next(
                (cid for cid in active_condition_ids if (behaviors.get(cid) or {}).get("enabled")), None
            )
            last_winners = hass.data[DOMAIN]["last_winning_condition"]
            # Only a change seen since startup counts: right after a restart
            # the previous winner is unknown, and an already-active
            # condition mustn't undo what people did by hand before it.
            condition_took_over = (
                winner_id is not None
                and signature_key in last_winners
                and last_winners[signature_key] != winner_id
            )
            last_winners[signature_key] = winner_id
            behavior = _pick_behavior(
                behaviors,
                active_condition_ids,
                day_type,
                home_state,
                default_enabled=control["mode"] != "button",
                away_default=device.get("away_default"),
                active_season_ids=_ordered_active_season_ids(hass, hass.data[DOMAIN]["config"]),
            )
            if control["mode"] == "button":
                # A "button" device is normally left alone by the schedule,
                # so a condition (e.g. Städning) turning it on would leave it
                # on for good once the condition ends. Remember how it was
                # before the condition took over, and put it back after -
                # see condition_held.
                # Only for conditions flagged restore_button_devices (e.g.
                # Städning) - others (e.g. Mys) leave the device as they set it.
                winner = next(
                    (cid for cid in active_condition_ids if (behaviors.get(cid) or {}).get("enabled")), None
                )
                if winner is not None:
                    if signature_key not in held and _condition_restores_buttons(
                        hass, room, hass.data[DOMAIN]["config"], winner
                    ):
                        held[signature_key] = _snapshot_light_state(hass, entity_id)
                        _save_condition_held()
                elif signature_key in held:
                    previous = held.pop(signature_key)
                    _save_condition_held()
                    if previous is not None and not behavior:
                        behavior = previous
            if not behavior:
                return

        target_signature = _behavior_signature(behavior)

        if respect_manual_override and not condition_took_over:
            # Ambient ticks (time/day-type/home-state/sun polling) re-resolve
            # and would otherwise re-issue the exact same service call every
            # time they fire, overwriting anything a person just did by hand.
            # If the schedule's own target hasn't moved since we last set it,
            # this re-apply carries no new information - skip it, whether
            # the device still matches (nothing to do) or has since diverged
            # (someone changed it - leave it alone until the target itself
            # actually changes, e.g. the next period/condition/away-state).
            if hass.data[DOMAIN]["last_applied_signature"].get(signature_key) == target_signature:
                return

        device_transitions = device.get("transitions", {}) or {}
        transition = device_transitions.get(period)
        if transition is None:
            transition = default_transitions.get(period)

        _stop_hold_dim(signature_key)
        applied = await _apply_device(room, device, behavior, transition, schedule_id, period, source)
        if applied:
            hass.data[DOMAIN]["last_applied_signature"][signature_key] = target_signature

    async def _apply_to_rooms(
        rooms: list,
        forced_period: str | None = None,
        respect_motion_control: bool = False,
        respect_manual_override: bool = False,
    ) -> None:
        day_type = _get_day_type()
        home_state = _get_home_state()
        cfg = hass.data[DOMAIN]["config"]

        for room in rooms:
            schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
            if forced_period is not None:
                period = forced_period
                # Remembered so the "Current period" sensor reflects the
                # forced period immediately instead of the stale
                # naturally-resolved value it last computed - cleared again
                # by the next real recompute (_handle_relevant_change) so a
                # forced period never sticks past the condition that should
                # actually be governing the schedule.
                hass.data[DOMAIN]["forced_period"][schedule_id] = forced_period
            else:
                # Resolved per-room (not once for the whole batch) since
                # each room can follow a different schedule (room["schedule_id"])
                # - see const.py's CONF_SCHEDULES docs.
                period = _get_period(schedule_id)
                if period is None:
                    _LOGGER.debug(
                        "RoomFlow: could not resolve current period for room '%s', skipping", room.get("id")
                    )
                    continue

            if forced_period is not None or schedule_id in hass.data[DOMAIN]["period_override"]:
                source = "forced"
            else:
                source = "schedule"
            _record_period_change(schedule_id, period, source)

            default_transitions = transitions_for_schedule(cfg, schedule_id)
            active_condition_ids = _active_room_conditions(hass, room, cfg)
            pinned = hass.data[DOMAIN]["condition_pinned"]
            for device in room.get("devices", []):
                key = f"{room['id']}:{device['entity_id']}"
                is_motion = _control_mode(device, period)["mode"] == "motion"
                pins = is_motion and _condition_pins_device(device, period, active_condition_ids)
                if pins and key not in pinned:
                    pinned.add(key)
                    _cancel_motion_timer(key)
                elif not pins and key in pinned:
                    pinned.discard(key)
                    if is_motion:
                        await _resume_motion_control(room, device, period)
                        continue
                # Devices whose control mode is "motion" for this period are
                # exclusively controlled by the motion subsystem during
                # routine ambient reapplies (time/day-type/home-state
                # ticking) - otherwise every such tick would force them back
                # on regardless of actual motion. Explicit triggers (Test
                # now, apply_now/force_period buttons) still touch
                # everything, same as before.
                # A season-blocked motion device still goes through, so a
                # season switching on turns it off without waiting for motion.
                # A motion device pinned by an active condition goes through
                # too (see _condition_pins_device).
                if (
                    respect_motion_control
                    and is_motion
                    and not pins
                    and not _device_season_blocked(hass, device, cfg)
                ):
                    continue
                await _apply_single_device(
                    room,
                    device,
                    period,
                    day_type,
                    home_state,
                    active_condition_ids,
                    default_transitions,
                    schedule_id,
                    source,
                    respect_manual_override=respect_manual_override,
                )

        if forced_period is not None:
            # Push the just-recorded override to the "Current period" sensor
            # right away instead of waiting for whatever ambient trigger
            # happens to fire next.
            async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    async def apply_current_period() -> None:
        cfg = hass.data[DOMAIN]["config"]
        await _apply_to_rooms(cfg.get("rooms", []), respect_motion_control=True, respect_manual_override=True)

    async def apply_room(room_id: str) -> None:
        cfg = hass.data[DOMAIN]["config"]
        rooms = [r for r in cfg.get("rooms", []) if r.get("id") == room_id]
        await _apply_to_rooms(rooms)

    def _rooms_on_schedule(schedule_id: str) -> list:
        return [
            r
            for r in hass.data[DOMAIN]["config"].get("rooms", [])
            if (r.get("schedule_id") or DEFAULT_SCHEDULE_ID) == schedule_id
        ]

    async def force_schedule_period(schedule_id: str, period_id: str) -> None:
        """Hold a schedule in one period (card "Force period" / the
        roomflow.force_period service) until its own conditions move on to
        a different period than the one they resolved to when it was forced
        (_expire_period_overrides) - e.g. forcing Day during a gloomy
        Weekend afternoon holds Day until the evening starts. Unlike a
        button's one-shot force_period, every room on the schedule follows
        it, and it survives ambient ticks. Re-applied to every device right
        away, overriding manual changes; motion-controlled devices keep
        following motion."""
        cfg = hass.data[DOMAIN]["config"]
        if period_id not in {p["id"] for p in periods_for_schedule(cfg, schedule_id)}:
            raise ValueError(f"unknown period '{period_id}' for schedule '{schedule_id}'")
        hass.data[DOMAIN]["period_override"][schedule_id] = {
            "period": period_id,
            "natural": _natural_period(schedule_id),
        }
        await _apply_to_rooms(_rooms_on_schedule(schedule_id), respect_motion_control=True)
        async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    async def clear_schedule_period(schedule_id: str) -> None:
        """Drop a schedule's period override and re-apply its natural
        period to every device right away."""
        if hass.data[DOMAIN]["period_override"].pop(schedule_id, None) is None:
            return
        await _apply_to_rooms(_rooms_on_schedule(schedule_id), respect_motion_control=True)
        async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    def _expire_period_overrides() -> None:
        """Drop each period override whose schedule has naturally moved on
        to another period since it was forced."""
        overrides = hass.data[DOMAIN]["period_override"]
        for schedule_id, override in list(overrides.items()):
            if _natural_period(schedule_id) != override["natural"]:
                overrides.pop(schedule_id, None)

    def _get_room(room_id: str) -> dict | None:
        cfg = hass.data[DOMAIN]["config"]
        return next((r for r in cfg.get("rooms", []) if r.get("id") == room_id), None)

    def _motion_key(room_id: str, entity_id: str) -> str:
        return f"{room_id}:{entity_id}"

    def _device_is_on(device: dict) -> bool:
        state = hass.states.get(device["entity_id"])
        return state is not None and state.state == "on"

    def _cancel_motion_timer(key: str) -> None:
        entry = hass.data[DOMAIN]["motion_off_timers"].pop(key, None)
        if entry:
            entry["cancel"]()

    def _resolve_manual_on_behavior(
        room: dict, device: dict
    ) -> tuple[dict | None, str, str | None, float | None]:
        """What a manual "on" (button toggle) should apply to this device
        right now - the same Default/Weekend/Away/condition tiers
        _apply_single_device uses, but resolved with `_pick_manual_on_behavior`
        (see its docstring) instead of `_pick_behavior`: an off-resolving
        condition/away override never blocks a manual on, only an
        on-resolving one is honoured, falling through to the period's own
        default otherwise. Ambient/motion ticks separately skip a
        "button" control-mode device's Default variant entirely (see
        _control_mode) - but a manual button press is the *only* trigger
        such a device ever gets, so it always reaches the period's real
        configured brightness/color, never gated on control mode."""
        cfg = hass.data[DOMAIN]["config"]
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        period = _get_period(schedule_id)
        if _device_season_blocked(hass, device, cfg):
            # Not even a manual press turns on an out-of-season device.
            return {"state": "off"}, schedule_id, period, None
        if period is None:
            return None, schedule_id, None, None
        raw_behaviors = device.get("behaviors", {}).get(period)
        if not raw_behaviors:
            return None, schedule_id, period, None
        behaviors = _normalize_behaviors(raw_behaviors)
        behavior = _pick_manual_on_behavior(
            behaviors,
            _active_room_conditions(hass, room, cfg),
            _get_day_type(),
            _get_home_state(),
            away_default=device.get("away_default"),
            active_season_ids=_ordered_active_season_ids(hass, cfg),
        )
        if not behavior:
            return None, schedule_id, period, None
        device_transitions = device.get("transitions", {}) or {}
        transition = device_transitions.get(period)
        if transition is None:
            transition = transitions_for_schedule(cfg, schedule_id).get(period)
        return behavior, schedule_id, period, transition

    _DIM_STEP_PERCENT = 10

    async def _dim_device(room: dict, device: dict, direction: str, source: str) -> None:
        if _device_domain(device) != "light":
            return
        key = _motion_key(room["id"], device["entity_id"])
        hass.data[DOMAIN]["motion_manual_override"][key] = True
        _cancel_motion_timer(key)
        state = hass.states.get(device["entity_id"])
        current = (state.attributes.get("brightness") if state and state.state == "on" else 0) or 0
        step = round(255 * _DIM_STEP_PERCENT / 100)
        delta = step if direction == "up" else -step
        new_brightness = max(1, min(255, current + delta))
        try:
            await hass.services.async_call(
                "light", "turn_on", {"entity_id": device["entity_id"], "brightness": new_brightness}, blocking=True
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning("RoomFlow: could not dim %s: %s", device.get("entity_id"), err)
            return
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        pct = round(new_brightness / 255 * 100)
        _log_device_action(room, device, f"on {pct}%", schedule_id, _get_period(schedule_id), source)
        _follow_motion_after_button(room, device)

    def _follow_motion_after_button(room: dict, device: dict) -> None:
        """A light a button switched on (or dimmed) during a period where it
        is motion-controlled with "turn off on no motion" keeps following
        the motion sensor instead of being locked on by hand: it dims and
        turns off when the room empties and comes back up on motion, like
        a light motion turned on itself. If nobody is moving right now the
        off countdown starts at once."""
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        period = _get_period(schedule_id)
        if period is None:
            return
        control = _control_mode(device, period)
        definition_id = control.get("motion_sensor_id")
        if control["mode"] != "motion" or not control["motion_off"] or not definition_id:
            return
        key = _motion_key(room["id"], device["entity_id"])
        hass.data[DOMAIN]["motion_manual_override"].pop(key, None)
        if hass.data[DOMAIN]["motion_active_state"].get(definition_id):
            return  # the countdown starts when motion stops
        if key in hass.data[DOMAIN]["condition_pinned"]:
            return
        definition = next(
            (m for m in hass.data[DOMAIN]["config"].get("motion_sensors", []) if m.get("id") == definition_id), None
        )
        if definition:
            _schedule_motion_off(room["id"], device, definition, period)

    async def _turn_off_room(room: dict) -> None:
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        for device in room.get("devices", []):
            key = _motion_key(room["id"], device["entity_id"])
            hass.data[DOMAIN]["motion_manual_override"][key] = True
            _cancel_motion_timer(key)
            try:
                await hass.services.async_call(
                    _device_domain(device), "turn_off", {"entity_id": device["entity_id"]}, blocking=True
                )
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning(
                    "RoomFlow: could not turn off %s: %s", device.get("entity_id"), err
                )
                continue
            _log_device_action(room, device, "off", schedule_id, _get_period(schedule_id), "button_off")

    async def _toggle_room(room: dict) -> None:
        devices = room.get("devices", [])
        if not devices:
            return
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        on_count = 0
        for device in devices:
            state = hass.states.get(device["entity_id"])
            if state and state.state == "on":
                on_count += 1
        turn_on = on_count < (len(devices) / 2)
        for device in devices:
            key = _motion_key(room["id"], device["entity_id"])
            hass.data[DOMAIN]["motion_manual_override"][key] = True
            _cancel_motion_timer(key)
            if turn_on:
                behavior, dev_schedule_id, period, transition = _resolve_manual_on_behavior(room, device)
                await _apply_device(
                    room, device, behavior or {"state": "on"}, transition, dev_schedule_id, period, "button_toggle"
                )
                _follow_motion_after_button(room, device)
                continue
            try:
                await hass.services.async_call(
                    _device_domain(device), "turn_off", {"entity_id": device["entity_id"]}, blocking=True
                )
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning(
                    "RoomFlow: could not toggle %s: %s", device.get("entity_id"), err
                )
                continue
            _log_device_action(room, device, "off", schedule_id, _get_period(schedule_id), "button_toggle")

    async def _toggle_device(room: dict, device: dict, source: str = "button_toggle") -> None:
        state = hass.states.get(device["entity_id"])
        turn_on = not (state and state.state == "on")
        key = _motion_key(room["id"], device["entity_id"])
        hass.data[DOMAIN]["motion_manual_override"][key] = True
        _cancel_motion_timer(key)
        if turn_on:
            behavior, schedule_id, period, transition = _resolve_manual_on_behavior(room, device)
            await _apply_device(room, device, behavior or {"state": "on"}, transition, schedule_id, period, source)
            _follow_motion_after_button(room, device)
            return
        try:
            await hass.services.async_call(
                _device_domain(device), "turn_off", {"entity_id": device["entity_id"]}, blocking=True
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning(
                "RoomFlow: could not toggle %s: %s", device.get("entity_id"), err
            )
            return
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        _log_device_action(room, device, "off", schedule_id, _get_period(schedule_id), source)

    hass.data[DOMAIN]["apply_fn"] = apply_current_period
    hass.data[DOMAIN]["apply_room_fn"] = apply_room
    hass.data[DOMAIN]["force_period_fn"] = force_schedule_period
    hass.data[DOMAIN]["clear_period_fn"] = clear_schedule_period

    # Services - thin wrappers that always call the current entry's
    # functions via hass.data, so they keep working across a reload.
    async def _svc_force_period(call: ServiceCall) -> None:
        try:
            await hass.data[DOMAIN]["force_period_fn"](call.data[ATTR_SCHEDULE_ID], call.data[ATTR_PERIOD_ID])
        except ValueError as err:
            raise ServiceValidationError(str(err)) from err

    async def _svc_clear_forced_period(call: ServiceCall) -> None:
        await hass.data[DOMAIN]["clear_period_fn"](call.data[ATTR_SCHEDULE_ID])

    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_FORCE_PERIOD,
        _svc_force_period,
        schema=vol.Schema(
            {
                vol.Required(ATTR_PERIOD_ID): cv.string,
                vol.Optional(ATTR_SCHEDULE_ID, default=DEFAULT_SCHEDULE_ID): cv.string,
            }
        ),
    )
    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_CLEAR_FORCED_PERIOD,
        _svc_clear_forced_period,
        schema=vol.Schema({vol.Optional(ATTR_SCHEDULE_ID, default=DEFAULT_SCHEDULE_ID): cv.string}),
    )

    # ---------- Physical buttons ----------

    def _entity_double_window(entity_id: str | None) -> timedelta | None:
        """The double-tap window for this entity if any button trigger on it
        uses CLICK_TYPE_DOUBLE_TIMED, else None - double-tap tracking (and
        holding back single taps) only happens for entities that ask for it."""
        if not entity_id:
            return None
        windows = [
            t.get("double_press_ms") or DEFAULT_DOUBLE_PRESS_MS
            for t in hass.data[DOMAIN]["config"].get("button_triggers", [])
            if t.get("entity_id") == entity_id and t.get("click_type") == CLICK_TYPE_DOUBLE_TIMED
        ]
        return timedelta(milliseconds=max(windows)) if windows else None

    def _classify_tap(entity_id: str, old_state, new_state, window: timedelta) -> str | None:
        """"double", "tap" or None for this state change of a button entity.

        Every trigger bound to the entity gets its own listener, so this is
        computed once per state change and cached - the classification
        consumes the previous tap, and a second listener redoing that would
        see the tap already gone. All times are the states' last_updated:
        patched Plejd fires single_press and release back to back, and an
        event entity's state (its timestamp) doesn't always change between
        the two, so last_changed would not move.

        - "tap": a completed short tap - a classified one (single_press),
          or a bare press followed by its release within the long-press
          threshold.
        - "double": a tap within `window` of the previous one, or a second
          bare press with no release in between (how a fast double tap
          shows up on the Plejd mesh: the first release gets lost)."""
        if new_state is None:
            return None
        now = new_state.last_updated
        # Keyed on the event_type too, so single_press and the release right
        # behind it can never share a cache entry even on an identical
        # timestamp.
        cache_key = (now, new_state.state, (new_state.attributes or {}).get("event_type"))
        cache = hass.data[DOMAIN]["button_tap_class"]
        cached = cache.get(entity_id)
        if cached is not None and cached[0] == cache_key:
            return cached[1]

        track = hass.data[DOMAIN]["button_last_tap"].setdefault(
            entity_id, {"tap": None, "double": None, "press": None}
        )
        long_ms = timedelta(milliseconds=DEFAULT_LONG_PRESS_MS)
        kind = _button_event_kind(new_state)
        old_kind = _button_event_kind(old_state)
        result = None
        if kind == "press":
            prev_press = old_state.last_updated if old_state is not None else None
            track["press"] = now
            if (
                old_kind == "press"
                and prev_press is not None
                and prev_press != track["double"]
                and now - prev_press <= window + long_ms
            ):
                result = "double"
        elif kind == "tap" or (kind == "release" and old_kind == "press"):
            if kind == "tap":
                completed = True
            else:
                started = track["press"]
                # The release of a press that already counted as the second
                # half of a double is not a new tap.
                completed = started is not None and started != track["double"] and now - started < long_ms
            if completed:
                result = "double" if track["tap"] is not None and now - track["tap"] <= window else "tap"

        if result == "double":
            track["tap"] = None
            track["double"] = now
        elif result == "tap":
            track["tap"] = now
        cache[entity_id] = (cache_key, result)
        return result

    async def _run_trigger_attachments(trigger: dict, entity_id: str | None, state_label: str) -> None:
        cfg = hass.data[DOMAIN]["config"]
        attachments = _button_attachments_for_trigger(cfg, trigger.get("id"))
        for room, device, attachment in attachments:
            await _run_button_attachment(room, device, attachment, trigger)
        log_button_press(
            hass,
            trigger_name=trigger.get("name") or entity_id or "?",
            entity_id=entity_id,
            state_label=state_label,
            outcome="ran" if attachments else "no_attachments",
            detail=str(len(attachments)) if attachments else None,
        )

    def _run_unless_double(trigger: dict, entity_id: str, state_label: str, window: timedelta) -> None:
        """Run a single-tap trigger once `window` has passed without this tap
        turning into the first half of a double tap."""
        tap_at = hass.data[DOMAIN]["button_last_tap"].get(entity_id, {}).get("tap")

        async def _fire(_now) -> None:
            if hass.data[DOMAIN]["button_last_tap"].get(entity_id, {}).get("tap") != tap_at:
                log_button_press(
                    hass,
                    trigger_name=trigger.get("name") or entity_id or "?",
                    entity_id=entity_id,
                    state_label=state_label,
                    outcome="part_of_double",
                    detail=trigger.get("click_type"),
                )
                return
            await _run_trigger_attachments(trigger, entity_id, state_label)

        async_call_later(hass, window.total_seconds(), _fire)

    async def _handle_button_press(trigger: dict, event: Event) -> None:
        old_state = event.data.get("old_state")
        new_state = event.data.get("new_state")
        if old_state is None:
            # Avoid triggering on HA restart / entity just appearing
            return
        click_type = trigger.get("click_type") or "any"

        if _is_stale_reconnect_event(old_state, new_state):
            log_button_press(
                hass,
                trigger_name=trigger.get("name") or trigger.get("entity_id") or "?",
                entity_id=trigger.get("entity_id"),
                state_label=new_state.state if new_state else "?",
                outcome="stale_reconnect",
                detail=click_type,
            )
            return

        # Classify before the first await: every trigger on this entity has
        # its own listener, and they must all see the same tap history.
        entity_id = trigger.get("entity_id")
        double_window = _entity_double_window(entity_id)
        tap_class = _classify_tap(entity_id, old_state, new_state, double_window) if double_window else None

        if click_type == CLICK_TYPE_DOUBLE_TIMED:
            # Silent on everything but a double tap - logging every ordinary
            # press as a mismatch here would drown out the useful rows.
            if tap_class == "double":
                await _run_trigger_attachments(trigger, entity_id, "double_press")
            return

        if click_type in TIMED_CLICK_TYPES:
            await _handle_timed_button_press(trigger, event, new_state, click_type, tap_class, double_window)
            return

        if click_type == CLICK_TYPE_HOLD:
            await _handle_hold_button_press(trigger, new_state)
            return

        state_label = new_state.state if new_state else "?"
        trigger_name = trigger.get("name") or trigger.get("entity_id") or "?"

        # Log every recognized state change on this entity regardless of
        # outcome - not just successful runs - so "is Home Assistant even
        # seeing this press" is answerable from the card's Buttons tab
        # instead of only from server logs.
        if not _click_type_matches(trigger, event):
            log_button_press(
                hass,
                trigger_name=trigger_name,
                entity_id=trigger.get("entity_id"),
                state_label=state_label,
                outcome="click_type_mismatch",
                detail=trigger.get("click_type"),
            )
            return

        if click_type in SINGLE_TAP_CLICK_TYPES and double_window is not None:
            if tap_class == "double":
                log_button_press(
                    hass,
                    trigger_name=trigger_name,
                    entity_id=entity_id,
                    state_label=state_label,
                    outcome="part_of_double",
                    detail=click_type,
                )
                return
            if tap_class == "tap":
                _run_unless_double(trigger, entity_id, state_label, double_window)
                return

        await _run_trigger_attachments(trigger, entity_id, state_label)

    async def _handle_timed_button_press(
        trigger: dict,
        event: Event,
        new_state,
        click_type: str,
        tap_class: str | None = None,
        double_window: timedelta | None = None,
    ) -> None:
        """Derive short_press_timed/long_press_timed from a plain
        press/release pair (hardware with no click-duration classification
        of its own, e.g. Plejd's event.* button entities, which only ever
        report "press"/"release") by timing the gap between the two -
        unlike every other click_type, this can't be matched against a
        single state-change event in isolation."""
        if new_state is None:
            # Entity went unavailable/was removed - no press/release value
            # to classify.
            return
        entity_id = trigger.get("entity_id")
        trigger_name = trigger.get("name") or entity_id or "?"
        candidates = [new_state.state or "", (new_state.attributes or {}).get("event_type") or ""]
        is_release = any("release" in c.lower() for c in candidates)
        is_press = not is_release and any("press" in c.lower() for c in candidates)

        if is_press:
            hass.data[DOMAIN]["button_press_started"][entity_id] = event.time_fired
            return
        if not is_release:
            return

        # Read, don't pop: a second trigger bound to the same entity (e.g.
        # the paired short/long trigger on the same physical button) needs
        # to independently read this same start time when its own listener
        # processes this same release event.
        started = hass.data[DOMAIN]["button_press_started"].get(entity_id)
        if started is None:
            # No matching press seen (e.g. right after a restart) - can't
            # classify this release.
            return

        threshold_ms = trigger.get("long_press_ms") or DEFAULT_LONG_PRESS_MS
        elapsed_ms = (event.time_fired - started).total_seconds() * 1000
        resolved = CLICK_TYPE_LONG_TIMED if elapsed_ms >= threshold_ms else CLICK_TYPE_SHORT_TIMED
        state_label = f"{resolved} ({elapsed_ms:.0f}ms)"

        if resolved != click_type:
            log_button_press(
                hass,
                trigger_name=trigger_name,
                entity_id=entity_id,
                state_label=state_label,
                outcome="click_type_mismatch",
                detail=click_type,
            )
            return

        if resolved == CLICK_TYPE_SHORT_TIMED and double_window is not None:
            if tap_class == "double":
                log_button_press(
                    hass,
                    trigger_name=trigger_name,
                    entity_id=entity_id,
                    state_label=state_label,
                    outcome="part_of_double",
                    detail=click_type,
                )
                return
            if tap_class == "tap":
                _run_unless_double(trigger, entity_id, state_label, double_window)
                return

        await _run_trigger_attachments(trigger, entity_id, state_label)

    def _stop_hold_dim(key: str) -> None:
        """Stop a running (or pending) hold-to-dim ramp - when RoomFlow itself
        sets the device (a condition or period change), so a ramp still in
        progress can't switch it straight back on."""
        for store in ("hold_dim_timers", "hold_dim_pending"):
            cancel = hass.data[DOMAIN][store].pop(key, None)
            if cancel:
                cancel()

    def _start_hold_dim(room: dict, device: dict) -> None:
        if _device_domain(device) != "light":
            return
        key = _motion_key(room["id"], device["entity_id"])
        if key in hass.data[DOMAIN]["hold_dim_timers"]:
            return  # already ramping - a duplicate press event, don't stack timers
        hass.data[DOMAIN]["motion_manual_override"][key] = True
        _cancel_motion_timer(key)

        state = hass.states.get(device["entity_id"])
        current = (state.attributes.get("brightness") if state and state.state == "on" else 0) or 0
        pct = current / 255 * 100
        if pct > 80:
            direction = "down"
        elif pct < 20:
            direction = "up"
        else:
            # Alternate from whichever direction the last hold used, so
            # repeated holds in the comfortable middle range ping-pong
            # instead of always ramping the same way.
            direction = hass.data[DOMAIN]["hold_dim_direction"].get(key, "up")
        hass.data[DOMAIN]["hold_dim_direction"][key] = "down" if direction == "up" else "up"

        started = dt_util.utcnow()
        # The ramp keeps its own running level instead of re-reading the
        # light's state every tick: Plejd only reports a new brightness
        # seconds after a write, so a state-based ramp kept recomputing
        # from the same stale value and only ever moved one step per hold
        # (seen live: 255 -> 245 after a 4s hold).
        level = {"value": int(current)}

        def _stop() -> None:
            cancel = hass.data[DOMAIN]["hold_dim_timers"].pop(key, None)
            if cancel:
                cancel()

        async def _tick(_now) -> None:
            # Never ramp unattended: a button that doesn't send a release
            # (some Plejd modules don't - the patched entity then reports
            # every tap as long_press) would otherwise keep firing a
            # turn_on every tick forever and flood the mesh. Stop at the
            # brightness limit, and after HOLD_DIM_MAX_SECONDS regardless.
            if (dt_util.utcnow() - started).total_seconds() > HOLD_DIM_MAX_SECONDS:
                _stop()
                return
            delta = HOLD_DIM_STEP if direction == "up" else -HOLD_DIM_STEP
            new_brightness = max(1, min(255, level["value"] + delta))
            if new_brightness == level["value"]:
                _stop()
                return
            level["value"] = new_brightness
            try:
                await hass.services.async_call(
                    "light", "turn_on", {"entity_id": device["entity_id"], "brightness": new_brightness}
                )
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("RoomFlow: could not hold-dim %s: %s", device.get("entity_id"), err)

        hass.data[DOMAIN]["hold_dim_timers"][key] = async_track_time_interval(
            hass, _tick, timedelta(seconds=HOLD_DIM_INTERVAL_SECONDS)
        )

    async def _handle_hold_button_press(trigger: dict, new_state) -> None:
        """Start/stop a continuous brightness ramp on every hold_dim
        attachment for this trigger, for as long as the button is held.
        Domain-aware press/release detection so the same mechanism covers
        both an `event.*` entity (Plejd/Zigbee-style press/release) and a
        `binary_sensor.*` entity (a Shelly channel's own *_input sensor,
        "on" for exactly as long as the physical button is held) - see
        CLICK_TYPE_HOLD's docstring in const.py for why a raw device-event
        trigger can't drive this at all. Ramping doesn't actually start
        until DEFAULT_LONG_PRESS_MS after the press (see the pending-timer
        dance below) so a plain short click - which also briefly reports
        "on"/"press" on the same entity - never nudges the brightness,
        even if a separate toggle trigger shares the same physical button."""
        entity_id = trigger.get("entity_id")
        trigger_name = trigger.get("name") or entity_id or "?"
        if not entity_id or new_state is None:
            return
        domain = entity_id.split(".")[0]
        is_confirmed_hold = False
        if domain == "binary_sensor":
            is_press = new_state.state == "on"
            is_release = new_state.state == "off"
        else:
            candidates = [
                (new_state.state or "").lower(),
                ((new_state.attributes or {}).get("event_type") or "").lower(),
            ]
            is_release = any("release" in c for c in candidates)
            # A classified "long_press" fired while the button is still
            # held (the patched Plejd event entity: release / single_press
            # / long_press, see BUTTON_PROFILES.md) is already a confirmed
            # hold - ramp right away instead of waiting out the press-to-
            # hold delay below a second time. A completed tap
            # ("single_press"/"double_press"/"short_press") is never the
            # start of a hold, even though it contains "press".
            is_confirmed_hold = not is_release and any("long_press" in c for c in candidates)
            is_completed_tap = any(k in c for c in candidates for k in ("single", "double", "short"))
            is_press = (
                not is_release
                and not is_confirmed_hold
                and not is_completed_tap
                and any("press" in c for c in candidates)
            )
        if not is_press and not is_release and not is_confirmed_hold:
            return

        cfg = hass.data[DOMAIN]["config"]
        attachments = [
            (room, device)
            for room, device, attachment in _button_attachments_for_trigger(cfg, trigger.get("id"))
            if attachment.get("action") == "hold_dim" and device is not None
        ]

        if is_confirmed_hold:
            for room, device in attachments:
                key = _motion_key(room["id"], device["entity_id"])
                pending_cancel = hass.data[DOMAIN]["hold_dim_pending"].pop(key, None)
                if pending_cancel:
                    pending_cancel()
                _start_hold_dim(room, device)
        elif is_press:
            for room, device in attachments:
                key = _motion_key(room["id"], device["entity_id"])
                # Don't start ramping the instant the input goes "on" - a
                # plain short click holds it "on" too, just for under
                # DEFAULT_LONG_PRESS_MS, and would otherwise nudge the
                # brightness by a tick or two on every ordinary click if a
                # toggle trigger shares the same physical button. Wait to
                # confirm this is actually a hold before touching the light.
                async def _confirm_hold(_now, room=room, device=device, key=key) -> None:
                    hass.data[DOMAIN]["hold_dim_pending"].pop(key, None)
                    _start_hold_dim(room, device)

                hass.data[DOMAIN]["hold_dim_pending"][key] = async_call_later(
                    hass, DEFAULT_LONG_PRESS_MS / 1000, _confirm_hold
                )
        else:
            for room, device in attachments:
                key = _motion_key(room["id"], device["entity_id"])
                pending_cancel = hass.data[DOMAIN]["hold_dim_pending"].pop(key, None)
                if pending_cancel:
                    pending_cancel()  # released before the hold was confirmed - never started ramping
                cancel = hass.data[DOMAIN]["hold_dim_timers"].pop(key, None)
                if cancel:
                    cancel()

        log_button_press(
            hass,
            trigger_name=trigger_name,
            entity_id=entity_id,
            state_label="released" if is_release else "held",
            outcome="ran" if attachments else "no_attachments",
            detail=str(len(attachments)) if attachments else None,
        )

    async def _handle_button_raw_event(trigger: dict, profile: dict, event: Event) -> None:
        # Unlike the entity path above, a raw bus event only ever fires
        # from an actual physical action - HA never replays one
        # synthetically on restart/entity-registration - so there's no
        # analogous "old_state is None" startup guard needed here.
        if not _event_match_ok(trigger, profile, event):
            # Different physical device/channel sharing the same event
            # type (e.g. a second Shelly button elsewhere in the house) -
            # stay silent here, not a click_type_mismatch, to avoid a
            # confusing log row every time an unrelated button is pressed.
            return

        click_value = event.data.get(profile["click_type_field"])
        state_label = str(click_value) if click_value is not None else "?"
        trigger_name = trigger.get("name") or "?"

        if not _click_type_value_matches(trigger.get("click_type"), click_value):
            log_button_press(
                hass,
                trigger_name=trigger_name,
                entity_id=None,
                state_label=state_label,
                outcome="click_type_mismatch",
                detail=trigger.get("click_type"),
            )
            return

        cfg = hass.data[DOMAIN]["config"]
        attachments = _button_attachments_for_trigger(cfg, trigger.get("id"))
        for room, device, attachment in attachments:
            await _run_button_attachment(room, device, attachment, trigger)

        log_button_press(
            hass,
            trigger_name=trigger_name,
            entity_id=None,
            state_label=state_label,
            outcome="ran" if attachments else "no_attachments",
            detail=str(len(attachments)) if attachments else None,
        )

    async def _run_button_attachment(
        room: dict, device: dict | None, attachment: dict, trigger: dict
    ) -> None:
        # device is set for a per-device attachment (toggle/off just that
        # device); None for a room-level attachment (toggle/off the whole
        # room by majority vote, or a schedule-wide action).
        action = attachment.get("action")
        try:
            if action == "toggle":
                if device:
                    await _toggle_device(room, device)
                else:
                    await _toggle_room(room)
            elif action == "off":
                if device:
                    await _turn_off_device(room, device, "button_off")
                else:
                    await _turn_off_room(room)
            elif action == "apply_now":
                await apply_room(room["id"])
            elif action == "force_period":
                await _apply_to_rooms([room], forced_period=attachment.get("force_period"))
            elif action in ("dim_up", "dim_down"):
                # Device-only, like the per-device toggle/off attachment -
                # dimming a whole room in lockstep isn't useful, so this
                # action simply doesn't exist on a room-level attachment.
                if device:
                    await _dim_device(room, device, "up" if action == "dim_up" else "down", "button_dim")
            elif action == "toggle_condition":
                # Room-level only, like apply_now/force_period - a custom
                # condition (e.g. "Mys") belongs to the room, not to any one
                # device, so this toggles the helper entity it's defined
                # against directly (almost always an input_boolean) rather
                # than resolving/applying a light behavior at all.
                condition = next(
                    (c for c in room.get("custom_conditions", []) if c.get("id") == attachment.get("condition_id")),
                    None,
                )
                if condition and condition.get("entity_id") and not is_numeric_condition(condition):
                    await hass.services.async_call(
                        "homeassistant", "toggle", {"entity_id": condition["entity_id"]}, blocking=True
                    )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning(
                "RoomFlow: error handling button press (%s): %s",
                trigger.get("entity_id"),
                err,
            )

    def _setup_button_listeners() -> None:
        for unsub in hass.data[DOMAIN].get("button_unsubs", []):
            unsub()
        unsubs = []
        triggers = hass.data[DOMAIN]["config"].get("button_triggers", [])
        for trigger in triggers:
            if trigger.get("source") == "event":
                profile = EVENT_DEVICE_PROFILES.get(trigger.get("profile"))
                if not profile:
                    _LOGGER.warning(
                        "RoomFlow: unknown button event profile '%s' for trigger '%s'",
                        trigger.get("profile"),
                        trigger.get("name"),
                    )
                    continue

                def _make_event_handler(trg, prof):
                    async def _handler(event: Event) -> None:
                        await _handle_button_raw_event(trg, prof, event)

                    return _handler

                unsubs.append(
                    hass.bus.async_listen(profile["event_type"], _make_event_handler(trigger, profile))
                )
                continue

            entity_id = trigger.get("entity_id")
            if not entity_id:
                continue

            def _make_handler(trg):
                async def _handler(event: Event) -> None:
                    await _handle_button_press(trg, event)

                return _handler

            unsubs.append(
                async_track_state_change_event(hass, [entity_id], _make_handler(trigger))
            )
        hass.data[DOMAIN]["button_unsubs"] = unsubs

    hass.data[DOMAIN]["refresh_buttons_fn"] = _setup_button_listeners
    _setup_button_listeners()

    # ---------- Motion / threshold triggers ----------

    def _is_trigger_active(trigger: dict) -> bool:
        entity_id = trigger.get("entity_id")
        if not entity_id:
            return False
        state = hass.states.get(entity_id)
        if state is None:
            return False
        ttype = trigger.get("type", "motion")
        if ttype == "motion":
            return state.state == "on"
        if ttype == "threshold_above":
            try:
                value = float(state.state)
            except (TypeError, ValueError):
                return False
            threshold = trigger.get("threshold", 100)
            return value > threshold
        if ttype == "threshold_rise":
            # Rise over the sensor's own rolling average (thresholds.py) -
            # e.g. humidity after a shower, whatever the season's normal is.
            return _numeric_tracker(hass).evaluate(_rise_trigger_condition(trigger))
        return False

    def _is_definition_active(definition: dict) -> bool:
        triggers = definition.get("triggers", [])
        return any(_is_trigger_active(t) for t in triggers)

    def _motion_trigger_just_pulsed(definition: dict, event: Event) -> bool:
        """True if this specific state-change event is a "motion"-type
        trigger (not threshold_above) genuinely transitioning to "on" - a
        real presence pulse, as opposed to the combined definition merely
        staying active because a different trigger (e.g. humidity sitting
        above its threshold for a long time) never dropped. Used to
        re-light a motion_on device that's unexpectedly off even when the
        aggregate active flag was already true and so wouldn't otherwise
        cause anything to re-apply - a sticky secondary trigger shouldn't
        be able to swallow every later, genuine motion pulse."""
        changed_entity_id = event.data.get("entity_id")
        new_state = event.data.get("new_state")
        old_state = event.data.get("old_state")
        if new_state is None or new_state.state != "on":
            return False
        if old_state is not None and old_state.state == "on":
            return False
        return any(
            trigger.get("entity_id") == changed_entity_id and trigger.get("type", "motion") == "motion"
            for trigger in definition.get("triggers", [])
        )

    def _motion_on_devices(room: dict, period: str, definition_id: str) -> list:
        """Devices to turn on when the given motion-sensor definition
        becomes active this period - control mode "motion", subscribed to
        this specific definition, with motion_on enabled."""
        result = []
        for device in room.get("devices", []):
            control = _control_mode(device, period)
            if (
                control["mode"] == "motion"
                and control["motion_sensor_id"] == definition_id
                and control["motion_on"]
            ):
                result.append(device)
        return result

    def _motion_off_devices(room: dict, period: str, definition_id: str) -> list:
        """Devices to schedule off when the given motion-sensor definition
        becomes inactive this period - control mode "motion", subscribed
        to this specific definition, with motion_off enabled."""
        result = []
        for device in room.get("devices", []):
            control = _control_mode(device, period)
            if control["mode"] != "motion" or control["motion_sensor_id"] != definition_id:
                continue
            if control["motion_off"]:
                result.append(device)
        return result

    async def _turn_off_device(room: dict, device: dict, source: str = "motion_off") -> None:
        try:
            await hass.services.async_call(
                _device_domain(device), "turn_off", {"entity_id": device["entity_id"]}, blocking=True
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning(
                "RoomFlow: could not turn off %s: %s", device.get("entity_id"), err
            )
            return
        # Plejd's own entities are the reason this exists: turn_off is a
        # fire-and-forget mesh write, and the entity's reported state only
        # updates once (if ever) the mesh confirms it with a broadcast -
        # blocking=True above only waits for the write to be sent, not for
        # that confirmation. hass.states.get(...).state can therefore still
        # read "on" for a while (sometimes indefinitely, on a dropped
        # write) right after this call - tracked here so callers that need
        # to know "did we just tell this device to turn off" (the motion
        # re-trigger skip-check below) aren't fooled by that lag into
        # thinking the device is still genuinely on.
        hass.data[DOMAIN]["motion_expected_off"].add(_motion_key(room["id"], device["entity_id"]))
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        _log_device_action(room, device, "off", schedule_id, _get_period(schedule_id), source)

    async def _dim_device_for_warning(room: dict, device: dict, brightness: float) -> None:
        if _device_domain(device) != "light":
            return  # the dim-warning stage only makes sense for lights
        try:
            await hass.services.async_call(
                "light", "turn_on", {"entity_id": device["entity_id"], "brightness": brightness}, blocking=True
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning(
                "RoomFlow: could not dim %s for motion warning: %s", device.get("entity_id"), err
            )
            return
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        _log_device_action(
            room, device, f"on {round(brightness / 255 * 100)}%", schedule_id, _get_period(schedule_id), "motion_warn"
        )

    async def _apply_motion_device_on(room: dict, device: dict, source: str = "motion_on") -> None:
        hass.data[DOMAIN]["motion_expected_off"].discard(_motion_key(room["id"], device["entity_id"]))
        schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        period = _get_period(schedule_id)
        if period is None:
            return
        day_type = _get_day_type()
        home_state = _get_home_state()
        cfg = hass.data[DOMAIN]["config"]
        active_condition_ids = _active_room_conditions(hass, room, cfg)
        default_transitions = transitions_for_schedule(cfg, schedule_id)
        await _apply_single_device(
            room, device, period, day_type, home_state, active_condition_ids, default_transitions, schedule_id, source
        )

    async def _resume_motion_control(room: dict, device: dict, period: str) -> None:
        """A condition that held a motion device just ended: hand it back
        to motion - the motion-on behavior if its sensor is active right
        now, otherwise the usual off/dim countdown starting now."""
        control = _control_mode(device, period)
        definition = next(
            (m for m in hass.data[DOMAIN]["config"].get("motion_sensors", []) if m.get("id") == control["motion_sensor_id"]),
            None,
        )
        if definition is None:
            return
        if _is_definition_active(definition):
            if control["motion_on"]:
                await _apply_motion_device_on(room, device)
        elif control["motion_off"]:
            _schedule_motion_off(room["id"], device, definition, period)

    def _schedule_motion_off(room_id: str, device: dict, motion_cfg: dict, period_id: str | None = None) -> None:
        entity_id = device["entity_id"]
        key = _motion_key(room_id, entity_id)
        device_motion_cfg = device.get("motion", {})
        off_delay = device_motion_cfg.get("off_delay_minutes")
        if off_delay is None:
            off_delay = motion_cfg.get("timeout_minutes", 10)
        # A real motion sensor typically keeps reporting "on" for a while
        # after actual movement stops (a hardware/firmware hold time that
        # varies per sensor model) - the binary_sensor going "off" already
        # has that baked in, so counting the full configured timeout from
        # there would overshoot the time the user actually intends by that
        # same amount. Subtract the largest hold_seconds among this
        # definition's own motion-type triggers so the total elapsed time
        # since the person actually left matches what was configured.
        hold_seconds = max(
            (t.get("hold_seconds", 0) or 0 for t in motion_cfg.get("triggers", []) if t.get("type", "motion") == "motion"),
            default=0,
        )
        off_delay = max(0.0, off_delay - hold_seconds / 60)
        warn_enabled = motion_cfg.get("warn_enabled", False)
        warn_minutes = motion_cfg.get("warn_minutes", 3)
        # A device can override the shared warn brightness for one specific
        # period (e.g. dim to 5% at night instead of the room's usual 25%)
        # without affecting other devices on this same motion sensor or
        # other times of day - see warn_overrides on device.motion.
        warn_overrides = device_motion_cfg.get("warn_overrides", {}) or {}
        period_override = warn_overrides.get(period_id, {}) if period_id else {}
        warn_brightness = period_override.get("brightness", motion_cfg.get("warn_brightness", 25))

        async def _after_warn(_now) -> None:
            hass.data[DOMAIN]["motion_off_timers"].pop(key, None)
            if key in hass.data[DOMAIN]["condition_pinned"]:
                return
            final_room = _get_room(room_id)
            if not final_room:
                return
            final_device = next(
                (d for d in final_room.get("devices", []) if d["entity_id"] == entity_id), None
            )
            if final_device:
                await _turn_off_device(final_room, final_device, "motion_warn_expired")

        async def _after_off_delay(_now) -> None:
            hass.data[DOMAIN]["motion_off_timers"].pop(key, None)
            if key in hass.data[DOMAIN]["condition_pinned"]:
                return
            current_room = _get_room(room_id)
            if not current_room:
                return
            current_device = next(
                (d for d in current_room.get("devices", []) if d["entity_id"] == entity_id), None
            )
            if not current_device:
                return
            if not _device_is_on(current_device):
                return  # already off (e.g. switched off by hand) - nothing to warn about or turn off
            if warn_enabled:
                await _dim_device_for_warning(current_room, current_device, warn_brightness)
                cancel = async_call_later(hass, warn_minutes * 60, _after_warn)
                hass.data[DOMAIN]["motion_off_timers"][key] = {
                    "cancel": cancel,
                    "next_action": "off",
                    "fires_at": dt_util.utcnow() + timedelta(minutes=warn_minutes),
                }
            else:
                await _turn_off_device(current_room, current_device)

        # Exposed to the frontend (see ws_get_dashboard) so the Overview
        # tab can show a live countdown under the room - "next_action" is
        # what happens when *this* timer fires: dims first if warn_enabled,
        # otherwise this is already the final off.
        _cancel_motion_timer(key)
        cancel = async_call_later(hass, off_delay * 60, _after_off_delay)
        hass.data[DOMAIN]["motion_off_timers"][key] = {
            "cancel": cancel,
            "next_action": "dim" if warn_enabled else "off",
            "fires_at": dt_util.utcnow() + timedelta(minutes=off_delay),
        }

    async def _handle_motion_change(definition_id: str, event: Event) -> None:
        cfg = hass.data[DOMAIN]["config"]
        definition = next(
            (m for m in cfg.get("motion_sensors", []) if m.get("id") == definition_id), None
        )
        if not definition:
            return

        new_active = _is_definition_active(definition)
        previous_active = hass.data[DOMAIN]["motion_active_state"].get(definition_id, False)

        if new_active and previous_active and _motion_trigger_just_pulsed(definition, event):
            for room in cfg.get("rooms", []):
                schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
                period = _get_period(schedule_id)
                if period is None:
                    continue
                for device in _motion_on_devices(room, period, definition_id):
                    key = _motion_key(room["id"], device["entity_id"])
                    state = hass.states.get(device["entity_id"])
                    # Same staleness concern as the fresh-trigger branch
                    # below (see _turn_off_device) - don't let a live "on"
                    # reading we haven't ourselves confirmed skip a device
                    # we just told to turn off.
                    if key not in hass.data[DOMAIN]["motion_expected_off"] and state and state.state == "on":
                        continue
                    hass.data[DOMAIN]["motion_manual_override"].pop(key, None)
                    _cancel_motion_timer(key)
                    await _apply_motion_device_on(room, device)

        if new_active == previous_active:
            return
        hass.data[DOMAIN]["motion_active_state"][definition_id] = new_active

        # A definition can be subscribed to by devices scattered across
        # several rooms (that's the point - a shared, reusable trigger set)
        # so every room needs checking, not just one.
        for room in cfg.get("rooms", []):
            schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
            period = _get_period(schedule_id)
            if period is None:
                continue

            if new_active:
                restored = set()
                for device in _motion_on_devices(room, period, definition_id):
                    key = _motion_key(room["id"], device["entity_id"])
                    # A device with a warn-dim or off-countdown timer still
                    # running needs the full re-apply below to restore it
                    # (that's the actual point of "motion resumed") - but a
                    # device that's already steadily on, with no timer
                    # pending, has nothing to restore. Found live: Toa's
                    # built-in Plejd motion sensor (binary_sensor.
                    # toa_takbelysning) can briefly report inactive-then-
                    # active again while someone is still in the room,
                    # which used to unconditionally re-send "turn on" to an
                    # already-lit ceiling light every time - harmless to
                    # the light itself, but a visible re-trigger/flicker
                    # for no reason.
                    had_pending_timer = key in hass.data[DOMAIN]["motion_off_timers"]
                    # hass.states, not motion_expected_off, is what can be
                    # stale here (see _turn_off_device) - a device we
                    # haven't ourselves just told to turn off is exactly
                    # the case a live state read can be trusted for.
                    expected_off = key in hass.data[DOMAIN]["motion_expected_off"]
                    state = hass.states.get(device["entity_id"])
                    # A fresh motion cycle always releases any manual-mode
                    # lock from a prior button press, per RoomFlow's design.
                    hass.data[DOMAIN]["motion_manual_override"].pop(key, None)
                    _cancel_motion_timer(key)
                    if not had_pending_timer and not expected_off and state and state.state == "on":
                        restored.add(device["entity_id"])
                        continue
                    await _apply_motion_device_on(room, device)
                    restored.add(device["entity_id"])
                # A motion_off-only device (e.g. turned on by a bound button,
                # then left to motion purely to dim-and-turn-off after
                # inactivity) never went through _motion_on_devices above, so
                # it needs its own restore path here: if motion returns while
                # its off-timer/dim-warning is still counting down, that's an
                # in-progress countdown being interrupted, not a fresh
                # "motion turned this on" event - resuming to full
                # brightness only makes sense with an actual pending timer
                # to interrupt.
                #
                # The manual-override lock always gets released here
                # regardless, though (unlike the resume action above it) -
                # a motion_off-only device never passes through
                # _motion_on_devices, which is the only other place that
                # ever clears it (see the loop above). Gating the release
                # itself on a pending timer, the way this used to work,
                # meant that once the override was ever set without a
                # timer somehow also running (e.g. a timer lost to a
                # restart - motion_off_timers doesn't survive one, while
                # motion_manual_override, being restored from
                # last_applied_signature's persisted state, effectively
                # does) no future motion could ever clear it again: the
                # very next "motion stopped" tick would see the still-set
                # override and skip scheduling a new timer (see the
                # `else` branch below) - silently stuck on forever, not
                # just until the next restart.
                for device in _motion_off_devices(room, period, definition_id):
                    if device["entity_id"] in restored:
                        continue
                    key = _motion_key(room["id"], device["entity_id"])
                    hass.data[DOMAIN]["motion_manual_override"].pop(key, None)
                    if key not in hass.data[DOMAIN]["motion_off_timers"]:
                        continue
                    _cancel_motion_timer(key)
                    if not _device_is_on(device):
                        # Switched off meanwhile (by hand, or never on) -
                        # motion only restores what it was counting down.
                        continue
                    await _apply_motion_device_on(room, device, source="motion_restored")
            else:
                for device in _motion_off_devices(room, period, definition_id):
                    key = _motion_key(room["id"], device["entity_id"])
                    if hass.data[DOMAIN]["motion_manual_override"].get(key):
                        continue
                    if key in hass.data[DOMAIN]["condition_pinned"]:
                        # Held by an active condition - no countdown.
                        continue
                    if not _device_is_on(device):
                        # Nothing to time out. Counting down anyway made an
                        # already-off light look "mid-countdown", so the
                        # next motion "restored" it to on (seen live: the
                        # Toa ceiling light, motion_off only in the morning,
                        # switched on by every motion after the first).
                        _cancel_motion_timer(key)
                        continue
                    _schedule_motion_off(room["id"], device, definition, period)

    class _TickEvent:
        """Stand-in for a state-change event when a clock tick (not the
        sensor) flips a rise trigger - nothing 'just pulsed'."""

        def __init__(self, entity_id: str) -> None:
            state = hass.states.get(entity_id)
            self.data = {"entity_id": entity_id, "new_state": state, "old_state": state}

    async def _motion_rise_tick(_now) -> None:
        """A rise trigger can end without the sensor reporting (its max
        time running out), so check definitions with one every minute."""
        cfg = hass.data[DOMAIN]["config"]
        for definition in cfg.get("motion_sensors", []):
            rise = [t for t in definition.get("triggers", []) if t.get("type") == "threshold_rise" and t.get("entity_id")]
            if not rise:
                continue
            previous = hass.data[DOMAIN]["motion_active_state"].get(definition["id"], False)
            if _is_definition_active(definition) != previous:
                await _handle_motion_change(definition["id"], _TickEvent(rise[0]["entity_id"]))

    def _setup_motion_listeners() -> None:
        for unsub in hass.data[DOMAIN].get("motion_unsubs", []):
            unsub()
        for entry in hass.data[DOMAIN].get("motion_off_timers", {}).values():
            entry["cancel"]()
        hass.data[DOMAIN]["motion_off_timers"] = {}
        hass.data[DOMAIN]["motion_active_state"] = {}
        hass.data[DOMAIN]["motion_manual_override"] = {}

        unsubs = []
        cfg = hass.data[DOMAIN]["config"]
        definitions = cfg.get("motion_sensors", [])
        for definition in definitions:
            triggers = definition.get("triggers", [])
            entity_ids = [t.get("entity_id") for t in triggers if t.get("entity_id")]
            if not entity_ids:
                continue

            active = _is_definition_active(definition)
            hass.data[DOMAIN]["motion_active_state"][definition["id"]] = active
            if not active:
                # Every pending off-timer was just cancelled above with no
                # memory of how far it had got - this runs on every config
                # save (see refresh_motion_fn in websocket_api.py), not
                # just a full restart, so it's not a rare edge case. Left
                # alone, any device that was mid-countdown (or had
                # already reached "time to turn off" but lost its own
                # timer to this exact reset first) is now stuck on with
                # nothing to ever turn it off again - not even a fresh
                # motion pulse necessarily helps, for a motion_on=False
                # device (see _handle_motion_change). Re-arm a full-length
                # timer for anything currently on that this definition's
                # (already-inactive) motion would otherwise be timing out.
                for room in cfg.get("rooms", []):
                    schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
                    period = _get_period(schedule_id)
                    if period is None:
                        continue
                    for device in _motion_off_devices(room, period, definition["id"]):
                        state = hass.states.get(device["entity_id"])
                        if state and state.state == "on":
                            _schedule_motion_off(room["id"], device, definition, period)

            def _make_handler(definition_id):
                async def _handler(event: Event) -> None:
                    await _handle_motion_change(definition_id, event)

                return _handler

            unsubs.append(
                async_track_state_change_event(hass, entity_ids, _make_handler(definition["id"]))
            )
        rise_triggers = [
            _rise_trigger_condition(t)
            for definition in definitions
            for t in definition.get("triggers", [])
            if t.get("type") == "threshold_rise" and t.get("entity_id")
        ]
        if rise_triggers:
            hass.async_create_task(async_seed_from_recorder(hass, _numeric_tracker(hass), rise_triggers))
            unsubs.append(async_track_time_interval(hass, _motion_rise_tick, timedelta(minutes=1)))
        hass.data[DOMAIN]["motion_unsubs"] = unsubs

    hass.data[DOMAIN]["refresh_motion_fn"] = _setup_motion_listeners
    _setup_motion_listeners()

    # ---------- Time / day-type / home listeners ----------
    #
    # Whatever combination of "existing entity" vs "built-in" modes is
    # active, every trigger source funnels through the same callback: apply
    # the current period to the rooms, then tell the sensor platform (which
    # has no entity of its own to watch in built-in modes) to recompute too.

    async def _turn_off_scenes_on_leave() -> bool:
        """On a home -> away transition, switch off every active condition
        flagged off_when_away (see _off_when_away_entities). Only on the
        transition itself, not on every tick while away - someone turning
        a scene back on remotely while away is left alone. Returns True if
        this call was that transition."""
        home_state = _get_home_state()
        previous = hass.data[DOMAIN].get("last_home_state")
        hass.data[DOMAIN]["last_home_state"] = home_state
        if previous != "home" or home_state != "away":
            return False
        for entity_id in _off_when_away_entities(hass, hass.data[DOMAIN]["config"]):
            try:
                await hass.services.async_call(
                    "homeassistant", "turn_off", {"entity_id": entity_id}, blocking=True
                )
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("RoomFlow: could not turn off %s on leaving: %s", entity_id, err)
                continue
            _LOGGER.info("RoomFlow: house became empty - turned off %s", entity_id)
        return True

    # Seeded once so a restart while already away isn't mistaken for a
    # fresh home -> away transition.
    hass.data[DOMAIN]["last_home_state"] = _get_home_state()

    async def _handle_relevant_change(*_args) -> None:
        # A real ambient trigger firing means whatever period a button
        # forced earlier is no longer the last word - let the naturally
        # resolved period win again.
        hass.data[DOMAIN]["forced_period"].clear()
        _expire_period_overrides()
        if await _turn_off_scenes_on_leave():
            # Leaving the house ends any period override too - the away
            # targets below must win, not a period someone forced earlier.
            hass.data[DOMAIN]["period_override"].clear()
            # The house just emptied: enforce the away targets on every
            # device, not only on those whose target changed. A light
            # someone switched on by hand after its target was already
            # "off" (e.g. under an off-resolving Mys/Natt condition) would
            # otherwise be skipped as a manual override and stay on all
            # day. Motion-controlled devices still time out on their own.
            await _apply_to_rooms(
                hass.data[DOMAIN]["config"].get("rooms", []),
                respect_motion_control=True,
                respect_manual_override=False,
            )
        else:
            await apply_current_period()
        async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    def _setup_time_listeners() -> None:
        for unsub in hass.data[DOMAIN].get("time_unsubs", []):
            unsub()

        cfg = hass.data[DOMAIN]["config"]
        # Every schedule's periods need listeners, regardless of which
        # rooms currently follow which schedule - a room can be pointed at
        # a different schedule at any time from the card, with no reload.
        periods = [period for schedule in infer_schedules(cfg) for period in schedule["periods"]]
        day_type_mode = infer_day_type_mode(cfg)
        home_mode = infer_home_mode(cfg)
        day_type_sensor = cfg.get(CONF_DAY_TYPE_SENSOR)
        home_sensor = cfg.get(CONF_HOME_SENSOR)
        person_entities = cfg.get(CONF_PERSON_ENTITIES, [])

        unsubs: list = []

        tracked_entities: list[str] = []
        time_boundary_values: set[str] = set()
        has_sun_condition = False
        for period in periods:
            for group in period.get("condition_groups", []):
                for condition in group.get("conditions", []):
                    ctype = condition.get("type")
                    if ctype in (CONDITION_TYPE_NUMERIC, CONDITION_TYPE_STATE):
                        entity_id = condition.get("entity_id")
                        if entity_id:
                            tracked_entities.append(entity_id)
                    elif ctype == CONDITION_TYPE_TIME:
                        value = condition.get("value")
                        if value:
                            time_boundary_values.add(value)
                        end = condition.get("end")
                        if end and condition.get("operator") == "between":
                            time_boundary_values.add(end)
                    elif ctype == CONDITION_TYPE_SUN:
                        has_sun_condition = True

        if day_type_mode == DAY_TYPE_MODE_SENSOR and day_type_sensor:
            tracked_entities.append(day_type_sensor)
        if home_mode == HOME_MODE_SENSOR and home_sensor:
            tracked_entities.append(home_sensor)
        if home_mode == HOME_MODE_PERSONS:
            tracked_entities.extend(person_entities)
        numeric_entities: list[str] = []
        for condition in _all_conditions(cfg) + cfg.get("seasons", []):
            entity_id = condition.get("entity_id")
            if not entity_id:
                continue
            if is_numeric_condition(condition):
                numeric_entities.append(entity_id)
            else:
                tracked_entities.append(entity_id)

        if tracked_entities:
            unsubs.append(
                async_track_state_change_event(hass, tracked_entities, _handle_relevant_change)
            )

        for time_str in time_boundary_values:
            boundary = _parse_hms(time_str)
            unsubs.append(
                async_track_time_change(
                    hass,
                    _handle_relevant_change,
                    hour=boundary.hour,
                    minute=boundary.minute,
                    second=boundary.second,
                )
            )

        rise_conditions = [c for c in _all_conditions(cfg) if c.get("operator") == OPERATOR_RISE]
        if rise_conditions:
            # A rise is measured against a moving average and released
            # after max_minutes even if the sensor never reports again -
            # both need a clock, not only state changes.
            hass.async_create_task(async_seed_from_recorder(hass, _numeric_tracker(hass), rise_conditions))

        async def _numeric_tick(*_args) -> None:
            # Only a condition actually flipping counts as an ambient
            # change - a plain tick mustn't clear a forced period.
            tracker = _numeric_tracker(hass)
            before = tracker.active_keys()
            for condition in _all_conditions(hass.data[DOMAIN]["config"]):
                if is_numeric_condition(condition):
                    tracker.evaluate(condition)
            if tracker.active_keys() != before:
                await _handle_relevant_change()

        if numeric_entities:
            # A humidity/illuminance sensor reports all the time; only a
            # threshold condition actually switching on or off is an
            # ambient change worth re-applying for.
            unsubs.append(async_track_state_change_event(hass, numeric_entities, _numeric_tick))
        if rise_conditions:
            unsubs.append(async_track_time_interval(hass, _numeric_tick, timedelta(minutes=1)))

        if has_sun_condition:
            # Solar event times shift by a minute or two each day, so exact
            # per-boundary scheduling would need dynamic rescheduling. A
            # coarse 1-minute poll is far simpler and the resulting lag is
            # negligible.
            unsubs.append(
                async_track_time_interval(hass, _handle_relevant_change, timedelta(minutes=1))
            )

        if day_type_mode == DAY_TYPE_MODE_WEEKDAY_SELECTION:
            unsubs.append(
                async_track_time_change(hass, _handle_relevant_change, hour=0, minute=0, second=0)
            )

        hass.data[DOMAIN]["time_unsubs"] = unsubs

    hass.data[DOMAIN]["refresh_time_fn"] = _setup_time_listeners
    _setup_time_listeners()

    async def _handle_label_change(event: Event) -> None:
        """A label added to/removed from an entity or device can flip a
        lamp in/out of a season (season label_id/hide_label_id, see
        _device_season_rules) - re-apply right away instead of waiting for
        the next unrelated ambient tick. Only label edits count, and only
        while some season is actually linked to a label."""
        if event.data.get("action") != "update" or "labels" not in (event.data.get("changes") or {}):
            return
        cfg = hass.data[DOMAIN]["config"]
        if not any(s.get("label_id") or s.get("hide_label_id") for s in cfg.get("seasons", [])):
            return
        await apply_current_period()
        async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    for registry_event in (er.EVENT_ENTITY_REGISTRY_UPDATED, dr.EVENT_DEVICE_REGISTRY_UPDATED):
        entry.async_on_unload(hass.bus.async_listen(registry_event, _handle_label_change))

    def _refresh_device_registration() -> None:
        cfg = hass.data[DOMAIN]["config"]
        device_registry = dr.async_get(hass)
        device = async_get_roomflow_device(hass, entry.entry_id)
        if device:
            device_registry.async_update_device(
                device.id,
                area_id=cfg.get(CONF_AREA_ID),
                name=cfg.get(CONF_DEVICE_NAME, DEFAULT_DEVICE_NAME),
            )

    hass.data[DOMAIN]["refresh_device_fn"] = _refresh_device_registration

    # Apply immediately on start/reload so the current state takes effect
    await apply_current_period()

    async def _startup_grace_over(_now) -> None:
        # Whatever the sensors say by now is what counts, even a sensor
        # that's still unavailable (fail closed as usual).
        await apply_current_period()
        async_dispatcher_send(hass, SIGNAL_RECOMPUTE)

    entry.async_on_unload(async_call_later(hass, STARTUP_GRACE.total_seconds() + 1, _startup_grace_over))

    # Warn about lights that "turn themselves on" after being turned off
    # (bulbs that never really switched off) - see ghost_on.py.
    entry.async_on_unload(async_setup_ghost_on_detector(hass))

    # Serve the card straight from this component's own www/ folder, so
    # installing/copying just this one folder is enough for the sidebar
    # page - no manual config/www copy needed.
    try:
        await hass.http.async_register_static_paths(
            [StaticPathConfig(_CARD_URL_PATH, str(Path(__file__).parent / "www"), cache_headers=False)]
        )
    except (RuntimeError, ValueError):
        # Already registered (e.g. on entry reload)
        pass
    # Not add_extra_js_url (v0.0.69): that injected the whole ~300 kB card
    # into every page of the frontend, for every user, through the same
    # extra_module_url mechanism the REMOVED note below shows can race the
    # frontend's bootstrap - while only RoomFlow's own panel needs it, and
    # the panel loads module_url itself. To put the card on a dashboard,
    # add /roomflow_static/roomflow-card.js as a JavaScript module resource
    # (README, "Using the card on a dashboard").

    # REMOVED (v0.0.41): this used to mirror every registered Lovelace
    # resource into RoomFlow's own panel via add_extra_js_url, so a custom
    # icon pack (e.g. a "phu:some-icon" namespace) would resolve here too,
    # not just on a real dashboard. That mechanism - `extra_module_url` -
    # races Home Assistant's own frontend bootstrap: app.js swaps
    # `window.customElements` for a scoped registry shim while these
    # extra modules are loading concurrently, and whichever side loses the
    # race throws "Failed to execute 'define' ... already been used with
    # this registry" - breaking the *entire* frontend (sidebar, every
    # dashboard), not just RoomFlow's own panel. Confirmed live: with this
    # block active alongside ~35 HACS card resources, every single page
    # load crashed; disabling RoomFlow's config entry alone (with
    # everything else untouched) took it from 8/8 crashes to 0/8. See
    # https://github.com/aex351/home-assistant-neerslag-card/issues/58 for
    # the same race in another integration, and its own recommendation:
    # don't use extra_module_url for anything that isn't the one panel
    # script itself - a real Lovelace resource (loaded by the frontend
    # itself, after bootstrap, not racing it) is the only safe way to add
    # a script to every page. Custom icon packs not resolving inside
    # RoomFlow's own panel is a real, known regression from removing this
    # - accepted deliberately over the alternative (the regression this
    # was fixing was cosmetic; this one took down the whole app).

    # Register a dedicated sidebar page (reuses the same card as a full page)
    try:
        await panel_custom.async_register_panel(
            hass,
            webcomponent_name="roomflow-card",
            frontend_url_path="roomflow",
            sidebar_title="RoomFlow",
            sidebar_icon="mdi:home-lightning-bolt-outline",
            module_url=_CARD_JS_URL,
            embed_iframe=False,
            require_admin=True,
            config={},
        )
    except ValueError:
        # Already registered (e.g. on entry reload)
        pass

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    # The device is created by the sensor/binary_sensor platforms above via
    # their DeviceInfo, so only now does it exist to update.
    _refresh_device_registration()

    hass.data[DOMAIN]["plejd_watchdog_unsub"] = _setup_plejd_watchdog(hass)

    return True


# The probe is a real "turn_off" mesh write - Plejd's async_turn_off()
# always sends it rather than short-circuiting a same-state call, so it's a
# true round-trip test. That also means it must only ever target a light
# that is already off: probing a fixed entity unconditionally turned the
# Toa ceiling light off mid-shower every 15 minutes (found live
# 2026-12-15). The preferred entity is tried first; otherwise any other
# Plejd light that is currently off. With every Plejd light on, the tick
# is skipped.
PLEJD_WATCHDOG_PROBE_ENTITY = "light.toa_takbelysning"
PLEJD_WATCHDOG_INTERVAL = timedelta(minutes=15)
PLEJD_WATCHDOG_PROBE_TIMEOUT = timedelta(seconds=8)


def _plejd_probe_entity(hass: HomeAssistant, entry_id: str) -> str | None:
    """A Plejd light that is off right now (preferred entity first), or
    None when there is none - see PLEJD_WATCHDOG_PROBE_ENTITY."""
    candidates = [PLEJD_WATCHDOG_PROBE_ENTITY] + sorted(
        e.entity_id
        for e in er.async_entries_for_config_entry(er.async_get(hass), entry_id)
        if e.domain == "light" and e.entity_id != PLEJD_WATCHDOG_PROBE_ENTITY
    )
    for entity_id in candidates:
        state = hass.states.get(entity_id)
        if state is not None and state.state == "off":
            return entity_id
    return None


def _setup_plejd_watchdog(hass: HomeAssistant):
    """Recover from the Plejd integration's BLE mesh silently wedging -
    found live 2026-09-17: the local link to the gateway device can stay
    "connected" (even after the pyplejd fix for BUG 9 - a dead client
    object that never clears itself - see the dead-connection-detection
    commit on the pyplejd fork this house runs) while writes to other
    mesh devices just hang indefinitely, recovering only once something
    reloads the integration and forces a fresh connection. Manually
    reloading it after noticing lights not responding isn't sustainable,
    so this periodically probes with a real service call under a timeout
    and reloads the config entry itself the moment the probe hangs,
    rather than waiting for a person to notice.
    """

    async def _tick(_now) -> None:
        entries = hass.config_entries.async_entries("plejd")
        if not entries:
            return
        entry = entries[0]
        probe = _plejd_probe_entity(hass, entry.entry_id)
        if probe is None:
            return

        try:
            async with asyncio.timeout(PLEJD_WATCHDOG_PROBE_TIMEOUT.total_seconds()):
                await hass.services.async_call(
                    "light",
                    "turn_off",
                    {"entity_id": probe},
                    blocking=True,
                )
        except (TimeoutError, asyncio.TimeoutError):
            _LOGGER.warning(
                "RoomFlow: Plejd mesh probe hung for over %ss - reloading the "
                "Plejd integration to force a fresh connection",
                PLEJD_WATCHDOG_PROBE_TIMEOUT.total_seconds(),
            )
            await hass.config_entries.async_reload(entry.entry_id)
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning("RoomFlow: Plejd mesh probe failed: %s", err)

    return async_track_time_interval(hass, _tick, PLEJD_WATCHDOG_INTERVAL)


async def _apply_behavior(
    hass: HomeAssistant, device: dict, behavior: dict, transition: float | None
) -> None:
    entity_id = device["entity_id"]
    device_type = device.get("type", DEVICE_TYPE_LIGHT)
    state = behavior.get("state", "off")

    if device_type == DEVICE_TYPE_LIGHT:
        service_data: dict = {"entity_id": entity_id}
        # Turning off with a transition goes through the level cluster on
        # Zigbee (ZHA "off_with_transition"); older IKEA TRÅDFRI bulbs (seen
        # live: the star lamps, fw 0x01010020) then stop at level 1 instead
        # of switching off and report "on" again minutes later. A device
        # flagged off_without_transition, or a 0 transition, gets a plain off.
        if transition is not None and not (
            state != "on" and (not transition or device.get("off_without_transition"))
        ):
            service_data["transition"] = transition

        if state == "on":
            if "brightness" in behavior:
                service_data["brightness"] = behavior["brightness"]
            if "color_temp_kelvin" in behavior:
                service_data["color_temp_kelvin"] = behavior["color_temp_kelvin"]
            await hass.services.async_call("light", "turn_on", service_data, blocking=True)
        else:
            await hass.services.async_call("light", "turn_off", service_data, blocking=True)
    elif device_type == DEVICE_TYPE_OUTLET:
        service = "turn_on" if state == "on" else "turn_off"
        await hass.services.async_call("switch", service, {"entity_id": entity_id}, blocking=True)


async def async_remove_config_entry_device(
    hass: HomeAssistant, entry: ConfigEntry, device_entry: dr.DeviceEntry
) -> bool:
    """Lets a device with no entities left be deleted from Settings ->
    Devices (or via the equivalent websocket call) - without this hook
    Home Assistant refuses with "Config entry does not support device
    removal" for every integration that doesn't explicitly opt in, no
    matter how empty the device already is. Every device this
    integration creates is virtual (a room/floor/schedule grouping, not
    real hardware) and HA only invokes this in the first place once a
    device's last entity is already gone (see
    _async_remove_entity_and_its_device in sensor.py, which removes both
    together going forward) - so unconditionally allowing it here is
    safe."""
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if not unload_ok:
        return False

    for unsub in hass.data[DOMAIN].get("time_unsubs", []):
        unsub()
    for button_unsub in hass.data[DOMAIN].get("button_unsubs", []):
        button_unsub()
    for motion_unsub in hass.data[DOMAIN].get("motion_unsubs", []):
        motion_unsub()
    for entry in hass.data[DOMAIN].get("motion_off_timers", {}).values():
        entry["cancel"]()
    for cancel in hass.data[DOMAIN].get("hold_dim_timers", {}).values():
        cancel()
    for cancel in hass.data[DOMAIN].get("hold_dim_pending", {}).values():
        cancel()
    watchdog_unsub = hass.data[DOMAIN].get("plejd_watchdog_unsub")
    if watchdog_unsub:
        watchdog_unsub()
    hass.data[DOMAIN].get("period_override", {}).clear()
    hass.data[DOMAIN].get("condition_pinned", set()).clear()
    hass.data[DOMAIN].get("condition_held", {}).clear()
    for service in (SERVICE_FORCE_PERIOD, SERVICE_CLEAR_FORCED_PERIOD):
        hass.services.async_remove(DOMAIN, service)
    try:
        async_remove_panel(hass, "roomflow")
    except ValueError:
        pass
    hass.data.pop(DOMAIN, None)
    return True
