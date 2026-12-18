"""Warn when a light "turns itself on" shortly after being turned off.

Seen live: older IKEA TRÅDFRI bulbs (the star lamps, fw 0x01010020) turned
off with a transition stop at level 1 instead of switching off. HA shows
"off" until the bulb's next report minutes later, when it reappears as
"on" at brightness 1 - with no command, button or automation behind it.

Detection: a RoomFlow light (or a member of a RoomFlow light group) goes
off -> on within GHOST_WINDOW of turning off, the state change wasn't
caused by any service call (its context isn't one a recent call_service
event carried), and it reports a very low brightness. That last check
keeps wall switches and directly bound remotes - also "uncommanded" from
HA's point of view - from raising false alarms.

On a hit: a log warning, a persistent notification (one per light,
replaced on repeats), a line in RoomFlow's device log and a
`roomflow_ghost_on` event for automations.
"""
from __future__ import annotations

from collections import deque
from datetime import datetime, timedelta
import logging

from homeassistant.const import EVENT_CALL_SERVICE, EVENT_STATE_CHANGED
from homeassistant.core import CALLBACK_TYPE, Event, HomeAssistant, callback
from homeassistant.util import dt as dt_util

from .const import DOMAIN
from .logs import log_device_change

_LOGGER = logging.getLogger(__name__)

GHOST_WINDOW = timedelta(minutes=30)
GHOST_MAX_BRIGHTNESS = 5
# How long a service call's context is remembered as "commanded".
COMMAND_CONTEXT_TTL = timedelta(seconds=30)
EVENT_GHOST_ON = f"{DOMAIN}_ghost_on"


def _watched_lights(hass: HomeAssistant) -> dict[str, dict]:
    """entity_id -> {room, device} for every RoomFlow light, plus the
    members of RoomFlow light groups (the bulb itself is often a member)."""
    watched: dict[str, dict] = {}
    for room in (hass.data[DOMAIN].get("config") or {}).get("rooms", []):
        for device in room.get("devices", []):
            entity_id = device.get("entity_id") or ""
            if not entity_id.startswith("light."):
                continue
            watched[entity_id] = {"room": room, "device": device}
            state = hass.states.get(entity_id)
            for member in (state.attributes.get("entity_id") or []) if state else []:
                if isinstance(member, str) and member.startswith("light."):
                    watched.setdefault(member, {"room": room, "device": device})
    return watched


def async_setup_ghost_on_detector(hass: HomeAssistant) -> CALLBACK_TYPE:
    commanded: deque[tuple[datetime, str]] = deque()
    commanded_ids: set[str] = set()
    off_since: dict[str, datetime] = {}
    counts: dict[str, int] = hass.data[DOMAIN].setdefault("ghost_on_counts", {})

    def _prune(now: datetime) -> None:
        while commanded and now - commanded[0][0] > COMMAND_CONTEXT_TTL:
            commanded_ids.discard(commanded.popleft()[1])

    @callback
    def _on_call_service(event: Event) -> None:
        now = dt_util.utcnow()
        _prune(now)
        commanded.append((now, event.context.id))
        commanded_ids.add(event.context.id)

    @callback
    def _on_state_changed(event: Event) -> None:
        entity_id: str = event.data.get("entity_id", "")
        if not entity_id.startswith("light."):
            return
        old, new = event.data.get("old_state"), event.data.get("new_state")
        if old is None or new is None:
            return
        now = dt_util.utcnow()
        if new.state == "off" and old.state == "on":
            off_since[entity_id] = now
            return
        if not (old.state == "off" and new.state == "on"):
            return
        turned_off = off_since.pop(entity_id, None)
        if turned_off is None or now - turned_off > GHOST_WINDOW:
            return
        _prune(now)
        context = new.context
        if context.id in commanded_ids or (context.parent_id and context.parent_id in commanded_ids):
            return
        if context.user_id:
            return
        brightness = new.attributes.get("brightness")
        if brightness is None or brightness > GHOST_MAX_BRIGHTNESS:
            return
        watched = _watched_lights(hass)
        info = watched.get(entity_id)
        if info is None:
            return

        minutes = round((now - turned_off).total_seconds() / 60)
        counts[entity_id] = counts.get(entity_id, 0) + 1
        name = new.attributes.get("friendly_name", entity_id)
        room = info["room"]
        _LOGGER.warning(
            "RoomFlow: %s (%s) reported on at brightness %s %s min after turning off, "
            "with no command behind it - the bulb probably never switched off "
            "(seen %s time(s) since start)",
            name, entity_id, brightness, minutes, counts[entity_id],
        )
        log_device_change(
            hass,
            room_id=room.get("id"),
            room_name=room.get("name", room.get("id")),
            entity_id=entity_id,
            device_name=name,
            state_label=f"Tändes av sig själv ({brightness}/255, {minutes} min efter släckning)",
            period_name="-",
            source="ghost_on",
        )
        hass.bus.async_fire(
            EVENT_GHOST_ON,
            {
                "entity_id": entity_id,
                "roomflow_device": info["device"].get("entity_id"),
                "room_id": room.get("id"),
                "brightness": brightness,
                "minutes_after_off": minutes,
                "count": counts[entity_id],
            },
        )
        hass.async_create_task(
            hass.services.async_call(
                "persistent_notification",
                "create",
                {
                    "notification_id": f"roomflow_ghost_on_{entity_id}",
                    "title": f"RoomFlow: {name} tände sig själv",
                    "message": (
                        f"{name} rapporterade \"på\" med ljusstyrka {brightness}/255, "
                        f"{minutes} min efter att den släcktes, utan något kommando. "
                        f"Lampan släcktes troligen aldrig helt. "
                        f"Sett {counts[entity_id]} gång(er) sedan start "
                        f"(senast {dt_util.as_local(now).strftime('%H:%M')})."
                    ),
                },
            )
        )

    unsubs = [
        hass.bus.async_listen(EVENT_CALL_SERVICE, _on_call_service),
        hass.bus.async_listen(EVENT_STATE_CHANGED, _on_state_changed),
    ]

    @callback
    def _unsub() -> None:
        for unsub in unsubs:
            unsub()

    return _unsub
