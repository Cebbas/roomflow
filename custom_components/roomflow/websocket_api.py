"""Websocket commands used by the RoomFlow card."""
from __future__ import annotations

import copy

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.helpers import (
    area_registry as ar,
    device_registry as dr,
    entity_registry as er,
    floor_registry as fr,
)

from . import (
    _numeric_tracker,
    _active_floor_conditions,
    _active_house_conditions,
    _active_room_conditions,
    _resolve_status_text,
)
from .const import DOMAIN, DEFAULT_SCHEDULE_ID, infer_schedules


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/get_config"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_get_config(hass: HomeAssistant, connection, msg):
    data = hass.data[DOMAIN]["config"]
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_config",
        vol.Required("config"): dict,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_config(hass: HomeAssistant, connection, msg):
    await _store_and_apply(hass, msg["config"])
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_motion_sensor",
        vol.Required("motion_sensor"): vol.Schema({vol.Required("id"): str}, extra=vol.ALLOW_EXTRA),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_motion_sensor(hass: HomeAssistant, connection, msg):
    """Replace (or add) one motion-sensor definition by id, leaving the rest
    of the config untouched - a small alternative to save_config, which
    always sends the whole thing."""
    definition = msg["motion_sensor"]
    config = dict(hass.data[DOMAIN]["config"])
    definitions = list(config.get("motion_sensors", []))
    index = next((i for i, d in enumerate(definitions) if d.get("id") == definition["id"]), None)
    if index is None:
        definitions.append(definition)
    else:
        definitions[index] = definition
    config["motion_sensors"] = definitions
    await _store_and_apply(hass, config)
    connection.send_result(msg["id"], {"ok": True, "created": index is None})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_room",
        vol.Required("room"): vol.Schema({vol.Required("id"): str}, extra=vol.ALLOW_EXTRA),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_room(hass: HomeAssistant, connection, msg):
    """Replace one existing room by id, leaving the rest of the config
    untouched - like save_motion_sensor, a small alternative to
    save_config. Unknown ids are refused rather than added."""
    room = msg["room"]
    config = dict(hass.data[DOMAIN]["config"])
    rooms = list(config.get("rooms", []))
    index = next((i for i, r in enumerate(rooms) if r.get("id") == room["id"]), None)
    if index is None:
        connection.send_error(msg["id"], "not_found", f"No room with id {room['id']}")
        return
    rooms[index] = room
    config["rooms"] = rooms
    await _store_and_apply(hass, config)
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/set_device_variant",
        vol.Required("room_id"): str,
        vol.Required("entity_id"): str,
        vol.Required("key"): str,
        vol.Required("variant"): dict,
        vol.Optional("periods"): [str],
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_device_variant(hass: HomeAssistant, connection, msg):
    """Set one behavior variant (e.g. a condition's "stadning") on one
    device, for the given periods or every period the device has -
    without sending the room or the whole config."""
    config = copy.deepcopy(hass.data[DOMAIN]["config"])
    room = next((r for r in config.get("rooms", []) if r.get("id") == msg["room_id"]), None)
    device = room and next((d for d in room.get("devices", []) if d.get("entity_id") == msg["entity_id"]), None)
    if device is None:
        connection.send_error(msg["id"], "not_found", "No such room/device")
        return
    behaviors = device.setdefault("behaviors", {})
    periods = msg.get("periods") or list(behaviors.keys())
    for period in periods:
        period_behaviors = behaviors.setdefault(period, {})
        if not isinstance(period_behaviors, dict):
            continue
        period_behaviors[msg["key"]] = dict(msg["variant"])
    await _store_and_apply(hass, config)
    connection.send_result(msg["id"], {"ok": True, "periods": periods})


DEVICE_OPTIONS = {"off_without_transition": bool}


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/set_device_option",
        vol.Required("room_id"): str,
        vol.Required("entity_id"): str,
        vol.Required("option"): vol.In(list(DEVICE_OPTIONS)),
        vol.Required("value"): vol.Any(bool, None),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_device_option(hass: HomeAssistant, connection, msg):
    """Set (or with None, clear) one device-level option, e.g.
    off_without_transition, on one device."""
    config = copy.deepcopy(hass.data[DOMAIN]["config"])
    room = next((r for r in config.get("rooms", []) if r.get("id") == msg["room_id"]), None)
    device = room and next((d for d in room.get("devices", []) if d.get("entity_id") == msg["entity_id"]), None)
    if device is None:
        connection.send_error(msg["id"], "not_found", "No such room/device")
        return
    if msg["value"] is None:
        device.pop(msg["option"], None)
    else:
        device[msg["option"]] = msg["value"]
    await _store_and_apply(hass, config)
    connection.send_result(msg["id"], {"ok": True})


async def _store_and_apply(hass: HomeAssistant, config: dict) -> None:
    hass.data[DOMAIN]["config"] = config
    await hass.data[DOMAIN]["store"].async_save(config)

    # Refresh button/motion/time-source listeners and the device name/area
    # so newly added/removed/changed settings take effect immediately -
    # no integration reload needed
    for refresh_key in (
        "refresh_buttons_fn",
        "refresh_motion_fn",
        "refresh_time_fn",
        "refresh_device_fn",
        "refresh_rooms_fn",
        "refresh_periods_fn",
        "refresh_schedule_sensors_fn",
        "refresh_floor_sensors_fn",
        "refresh_condition_switches_fn",
    ):
        refresh_fn = hass.data[DOMAIN].get(refresh_key)
        if refresh_fn:
            refresh_fn()

    # Apply immediately so changes are visible without waiting for the next
    # period change
    apply_fn = hass.data[DOMAIN].get("apply_fn")
    if apply_fn:
        await apply_fn()


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/apply_now"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_apply_now(hass: HomeAssistant, connection, msg):
    apply_fn = hass.data[DOMAIN].get("apply_fn")
    if apply_fn:
        await apply_fn()
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/apply_room",
        vol.Required("room_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_apply_room(hass: HomeAssistant, connection, msg):
    apply_room_fn = hass.data[DOMAIN].get("apply_room_fn")
    if apply_room_fn:
        await apply_room_fn(msg["room_id"])
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/list_areas"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_list_areas(hass: HomeAssistant, connection, msg):
    registry = ar.async_get(hass)
    areas = [
        {"area_id": a.id, "name": a.name, "icon": a.icon, "floor_id": a.floor_id}
        for a in registry.async_list_areas()
    ]
    connection.send_result(msg["id"], areas)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/list_floors"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_list_floors(hass: HomeAssistant, connection, msg):
    registry = fr.async_get(hass)
    floors = [
        {"floor_id": f.floor_id, "name": f.name, "icon": f.icon, "level": f.level}
        for f in registry.async_list_floors()
    ]
    connection.send_result(msg["id"], floors)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/list_entities"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_list_entities(hass: HomeAssistant, connection, msg):
    entity_registry = er.async_get(hass)
    device_registry = dr.async_get(hass)
    result = []
    for state in hass.states.async_all():
        domain = state.entity_id.split(".")[0]
        if domain not in ("light", "switch"):
            continue
        entry = entity_registry.async_get(state.entity_id)

        # Most entities get their area from the device they belong to
        # (set via "Settings -> Devices" on the device, not the entity) -
        # only fall back to that when the entity has no area of its own.
        area_id = None
        labels: set[str] = set()
        if entry:
            area_id = entry.area_id
            labels = set(entry.labels)
            device = device_registry.async_get(entry.device_id) if entry.device_id else None
            if device:
                if area_id is None:
                    area_id = device.area_id
                # Same entity + device label union as _entity_label_ids,
                # so the card can show which lamps a season label picks up.
                labels |= device.labels

        supported_color_modes = (
            state.attributes.get("supported_color_modes", []) if domain == "light" else []
        )
        supports_brightness = any(m != "onoff" for m in supported_color_modes)
        supports_color_temp = "color_temp" in supported_color_modes

        result.append(
            {
                "entity_id": state.entity_id,
                "name": state.attributes.get("friendly_name", state.entity_id),
                "domain": domain,
                "area_id": area_id,
                "labels": sorted(labels),
                "supports_brightness": supports_brightness,
                "supports_color_temp": supports_color_temp,
            }
        )
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/get_dashboard"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_get_dashboard(hass: HomeAssistant, connection, msg):
    """Overview tab data: each schedule's currently resolved period (forced
    override wins if one is active, same precedence the sensors use - see
    sensor.py/binary_sensor.py), plus the persisted logs, newest first."""
    domain_data = hass.data[DOMAIN]
    cfg = domain_data["config"]
    get_period_fn = domain_data.get("get_period_fn")
    forced = domain_data.get("forced_period", {})

    schedules = []
    for schedule in infer_schedules(cfg):
        schedule_id = schedule["id"]
        period_id = forced.get(schedule_id) or (get_period_fn(schedule_id) if get_period_fn else None)
        period = next((p for p in schedule["periods"] if p["id"] == period_id), None)
        override = domain_data.get("period_override", {}).get(schedule_id)
        schedules.append(
            {
                "id": schedule_id,
                "name": schedule.get("name", schedule_id),
                "period_id": period_id,
                "period_name": period.get("name", period_id) if period else period_id,
                # Set while the card's "Force period" holds this schedule
                # (see force_schedule_period in __init__.py).
                "override_period_id": override["period"] if override else None,
                "periods": [{"id": p["id"], "name": p.get("name", p["id"])} for p in schedule["periods"]],
            }
        )

    get_day_type_fn = domain_data.get("get_day_type_fn")
    get_home_state_fn = domain_data.get("get_home_state_fn")
    day_type = get_day_type_fn() if get_day_type_fn else "weekday"
    home_state = get_home_state_fn() if get_home_state_fn else "home"
    # House/floor status has no one room's schedule to follow - same as
    # the House/Floor status sensors (sensor.py), it reads the default
    # schedule's period as its own time-of-day fallback.
    house_period_id = forced.get(DEFAULT_SCHEDULE_ID) or (
        get_period_fn(DEFAULT_SCHEDULE_ID) if get_period_fn else None
    )
    default_schedule = next(
        (s for s in infer_schedules(cfg) if s["id"] == DEFAULT_SCHEDULE_ID), None
    )
    house_period_name = None
    if default_schedule:
        house_period = next(
            (p for p in default_schedule["periods"] if p["id"] == house_period_id), None
        )
        house_period_name = house_period.get("name", house_period_id) if house_period else house_period_id

    house_active_ids = _active_house_conditions(hass, cfg)
    house_status = _resolve_status_text(cfg, house_active_ids, house_period_name, day_type, home_state)

    floors = []
    for floor in fr.async_get(hass).async_list_floors():
        floor_active_ids = _active_floor_conditions(hass, cfg, floor.floor_id) + house_active_ids
        floors.append(
            {
                "floor_id": floor.floor_id,
                "name": floor.name,
                "status": _resolve_status_text(cfg, floor_active_ids, house_period_name, day_type, home_state),
            }
        )

    motion_off_timers = domain_data.get("motion_off_timers", {})

    rooms = []
    for room in cfg.get("rooms", []):
        room_schedule_id = room.get("schedule_id") or DEFAULT_SCHEDULE_ID
        room_period_id = forced.get(room_schedule_id) or (
            get_period_fn(room_schedule_id) if get_period_fn else None
        )
        room_schedule = next((s for s in schedules if s["id"] == room_schedule_id), None)
        room_period_name = (
            room_schedule["period_name"]
            if room_schedule and room_schedule["period_id"] == room_period_id
            else room_period_id
        )
        room_active_ids = _active_room_conditions(hass, room, cfg)
        # Any device currently counting down to a motion-triggered dim/off
        # (see _schedule_motion_off in __init__.py) - lets the Overview
        # tab show a live countdown under the room instead of just the
        # motion sensor's raw on/off state. The key format (f"{room_id}:
        # {entity_id}") is duplicated rather than imported since it's a
        # closure local to async_setup_entry there.
        motion_timers = []
        for device in room.get("devices", []):
            entry = motion_off_timers.get(f"{room['id']}:{device['entity_id']}")
            if entry:
                motion_timers.append(
                    {
                        "entity_id": device["entity_id"],
                        "name": device.get("name", device["entity_id"]),
                        "next_action": entry["next_action"],
                        "fires_at": entry["fires_at"].isoformat(),
                    }
                )
        rooms.append(
            {
                "room_id": room["id"],
                "status": _resolve_status_text(cfg, room_active_ids, room_period_name, day_type, home_state, room),
                "motion_timers": motion_timers,
            }
        )

    # Live numbers for every above/below/rise condition, keyed like the
    # card's condition rows ("<scope>|<scope key>|<condition id>").
    tracker = _numeric_tracker(hass)
    numeric_conditions = {}
    scoped = [("house", "", c) for c in cfg.get("house_conditions", [])]
    scoped += [("floor", c.get("floor_id") or "", c) for c in cfg.get("floor_conditions", [])]
    for room in cfg.get("rooms", []):
        scoped += [("room", room["id"], c) for c in room.get("custom_conditions", [])]
    for scope, scope_key, condition in scoped:
        info = tracker.describe(condition)
        if info is not None:
            numeric_conditions[f"{scope}|{scope_key}|{condition.get('id')}"] = info

    connection.send_result(
        msg["id"],
        {
            "numeric_conditions": numeric_conditions,
            "schedules": schedules,
            "device_log": list(reversed(domain_data.get("device_log", []))),
            "period_log": list(reversed(domain_data.get("period_log", []))),
            "button_log": list(reversed(domain_data.get("button_log", []))),
            "house_status": house_status,
            "floor_status": floors,
            "room_status": rooms,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/force_period",
        vol.Optional("schedule_id", default=DEFAULT_SCHEDULE_ID): str,
        vol.Required("period_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_force_period(hass: HomeAssistant, connection, msg):
    """Hold a schedule in a period until it naturally moves on - see
    force_schedule_period in __init__.py."""
    try:
        await hass.data[DOMAIN]["force_period_fn"](msg["schedule_id"], msg["period_id"])
    except ValueError as err:
        connection.send_error(msg["id"], "invalid_period", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/clear_forced_period",
        vol.Optional("schedule_id", default=DEFAULT_SCHEDULE_ID): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_clear_forced_period(hass: HomeAssistant, connection, msg):
    await hass.data[DOMAIN]["clear_period_fn"](msg["schedule_id"])
    connection.send_result(msg["id"], {"ok": True})


def async_register_commands(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, ws_get_config)
    websocket_api.async_register_command(hass, ws_save_config)
    websocket_api.async_register_command(hass, ws_save_motion_sensor)
    websocket_api.async_register_command(hass, ws_save_room)
    websocket_api.async_register_command(hass, ws_set_device_variant)
    websocket_api.async_register_command(hass, ws_set_device_option)
    websocket_api.async_register_command(hass, ws_apply_now)
    websocket_api.async_register_command(hass, ws_apply_room)
    websocket_api.async_register_command(hass, ws_list_areas)
    websocket_api.async_register_command(hass, ws_list_floors)
    websocket_api.async_register_command(hass, ws_list_entities)
    websocket_api.async_register_command(hass, ws_get_dashboard)
    websocket_api.async_register_command(hass, ws_force_period)
    websocket_api.async_register_command(hass, ws_clear_forced_period)
