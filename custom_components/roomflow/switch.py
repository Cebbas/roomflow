"""RoomFlow-managed condition toggle switches.

A house/floor/room condition (see __init__.py's _active_house_conditions
/_active_floor_conditions/_active_room_conditions) is just {id, name,
entity_id, state, ...} - it doesn't care what kind of entity backs it,
only that entity_id's state matches `state`. Historically every such
toggle was a hand-created input_boolean helper (Settings -> Helpers, or
raw YAML) that the household set up long before RoomFlow existed.

A condition flagged "managed": true is instead backed by an entity
RoomFlow creates and owns itself, right here - no more manual helper
setup, and (since __init__.py's condition-matching code is entity-domain
agnostic) nothing about the matching/listener logic needed to change to
support it; see _setup_time_listeners' tracked_entities collection,
which already picks up whatever entity_id a condition points at.
"""
from __future__ import annotations

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.device_registry import DeviceEntryType
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity import DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_track_state_change_event, async_track_time_change
from homeassistant.helpers.restore_state import RestoreEntity
from homeassistant.util import dt as dt_util

from . import _parse_hms
from .const import DOMAIN, SIGNAL_RECOMPUTE


def _parse_month_day(raw: str | None) -> tuple[int, int] | None:
    """ "MM-DD" -> (month, day), or None if missing/half-filled/invalid."""
    try:
        month, day = (int(part) for part in (raw or "").split("-"))
    except ValueError:
        return None
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return None
    return month, day


def _season_auto_active(hass: HomeAssistant, season: dict, today) -> bool | None:
    """Whether a season's own automation wants it on today: inside its
    yearly date range (auto_start..auto_end, inclusive, wrapping the new
    year when the start is later than the end), or while its calendar
    has an event going on (only events whose title contains
    calendar_match, if set). None when neither is configured - the season
    is then only ever switched by hand."""
    start = _parse_month_day(season.get("auto_start"))
    end = _parse_month_day(season.get("auto_end"))
    calendar = season.get("calendar_entity")
    if not (start and end) and not calendar:
        return None
    active = False
    if start and end:
        current = (today.month, today.day)
        active = start <= current <= end if start <= end else (current >= start or current <= end)
    if not active and calendar:
        state = hass.states.get(calendar)
        if state is not None and state.state == "on":
            match = (season.get("calendar_match") or "").strip().lower()
            title = str(state.attributes.get("message") or "").lower()
            active = not match or match in title
    return active


def _iter_managed_conditions(cfg: dict):
    """Yield (scope, scope_id, condition) for every condition currently
    flagged managed - across all three places a condition can live.

    A condition's own id is only unique within the list it lives in
    (e.g. several rooms each have their own custom_conditions entry with
    id "natt", all pointing at the same house-wide night boolean today) -
    never globally, so callers must key by (scope, scope_id, condition
    id), not by condition id alone."""
    for condition in cfg.get("house_conditions", []):
        if condition.get("managed"):
            yield "house", None, condition
    for condition in cfg.get("floor_conditions", []):
        if condition.get("managed"):
            yield "floor", condition.get("floor_id"), condition
    for room in cfg.get("rooms", []):
        for condition in room.get("custom_conditions", []):
            if condition.get("managed"):
                yield "room", room.get("id"), condition
    # Seasons (Vinter, Jul, ...) are always RoomFlow-managed - same switch
    # entity, just keyed under their own scope (see SEASON_MODE_* in const.py).
    for season in cfg.get("seasons", []):
        yield "season", None, season


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    hass.data[DOMAIN].setdefault("condition_switch_entities", {})

    def _refresh_condition_switches() -> None:
        cfg = hass.data[DOMAIN]["config"]
        existing = hass.data[DOMAIN]["condition_switch_entities"]
        current = {
            (scope, scope_id, condition["id"]): condition
            for scope, scope_id, condition in _iter_managed_conditions(cfg)
        }

        for key in list(existing):
            if key not in current:
                entity = existing.pop(key)
                hass.async_create_task(entity.async_remove(force_remove=True))

        new_entities = []
        for key in current:
            if key not in existing:
                scope, scope_id, condition_id = key
                entity = RoomFlowConditionSwitch(hass, entry, scope, scope_id, condition_id)
                existing[key] = entity
                new_entities.append(entity)
        if new_entities:
            async_add_entities(new_entities)

    hass.data[DOMAIN]["refresh_condition_switches_fn"] = _refresh_condition_switches
    _refresh_condition_switches()


class RoomFlowConditionSwitch(SwitchEntity, RestoreEntity):
    """The switch entity backing one managed condition.

    Grouped onto whatever device already represents its scope (the
    room's own status-sensor device, the floor's, or the integration's
    top-level device for a house-wide condition) rather than getting a
    device of its own - same identifiers sensor.py already uses for that
    scope, so it just shows up alongside the existing entities there.
    """

    _attr_should_poll = False
    _attr_has_entity_name = True

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        scope: str,
        scope_id: str | None,
        condition_id: str,
    ) -> None:
        self.hass = hass
        self._entry = entry
        self._scope = scope
        self._scope_id = scope_id
        self._condition_id = condition_id
        # scope_id is None for a house-wide condition - "house" fills that
        # slot so the id string stays fully qualified without a stray
        # "None" in it. unique_id is what actually identifies this entity
        # long-term (collision-free, based on ids that never change) - the
        # card writes the matching predicted entity_id into the
        # condition's entity_id field at the moment it flags a condition
        # "managed", before this entity is ever created.
        #
        # Setting entity_id here only seeds it the FIRST time this
        # unique_id is ever registered: entity_platform looks the
        # unique_id up in the entity registry and, if an entry already
        # exists (including a manually renamed one), uses ITS stored
        # entity_id instead of whatever this constructor proposes - a
        # rename via Settings -> Entities already survives every future
        # restart with no extra code needed here.
        if scope == "season":
            # Seasons have one flat, house-wide list with unique ids, so
            # no scope qualification needed - switch.roomflow_season_jul.
            self._attr_unique_id = f"{entry.entry_id}_season_{condition_id}"
            self.entity_id = f"switch.roomflow_season_{condition_id}"
            self._attr_icon = "mdi:calendar-star"
        else:
            slug = f"{scope}_{scope_id or 'house'}_{condition_id}"
            self._attr_unique_id = f"{entry.entry_id}_condition_{slug}"
            self.entity_id = f"switch.roomflow_condition_{slug}"
            self._attr_icon = "mdi:toggle-switch-outline"
        self._attr_is_on = False
        self._auto_off_key: tuple[str | None, str | None] = (None, None)
        self._auto_off_unsubs: list = []
        # Seasons only: what the date range/calendar last asked for. The
        # switch follows it only when it changes, so switching a season by
        # hand in between sticks until the next start/end.
        self._season_auto_last: bool | None = None
        self._season_calendar: str | None = None
        self._season_calendar_unsub = None
        self._refresh_device_info()

    def _condition(self) -> dict | None:
        cfg = self.hass.data.get(DOMAIN, {}).get("config", {})
        if self._scope == "house":
            pool = cfg.get("house_conditions", [])
        elif self._scope == "floor":
            pool = cfg.get("floor_conditions", [])
        elif self._scope == "season":
            pool = cfg.get("seasons", [])
        else:
            room = next((r for r in cfg.get("rooms", []) if r.get("id") == self._scope_id), None)
            pool = room.get("custom_conditions", []) if room else []
        return next((c for c in pool if c.get("id") == self._condition_id), None)

    def _refresh_device_info(self) -> None:
        if self._scope in ("house", "season"):
            identifier = self._entry.entry_id
        elif self._scope == "floor":
            identifier = f"floor_{self._scope_id}"
        else:
            identifier = f"room_{self._scope_id}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, identifier)},
            entry_type=DeviceEntryType.SERVICE,
        )

    def _update_name(self) -> None:
        condition = self._condition()
        self._attr_name = condition.get("name") if condition else self._condition_id

    def _setup_auto_off(self) -> None:
        """(Re)registers the daily auto-off time trigger(s) from this
        condition's own auto_off_time (+ optional auto_off_time_weekend)
        fields, if any - e.g. Natt turning itself back off once morning
        actually starts. Lives on the condition (not hardcoded to one
        entity) so any managed switch can have one; re-checked on every
        recompute signal so editing the time from the card takes effect
        immediately, without recreating the entity.

        Morning starts at a different clock time on weekdays vs weekends
        (see the "morning"/"weekend_morning" periods), so a single daily
        time isn't always enough to actually "hold until morning starts"
        without either an early or a late gap on one of the two - if
        auto_off_time_weekend is set too, each time only fires on its
        own day type (checked via the same get_day_type_fn every ambient
        tick already resolves periods with) instead of every day."""
        condition = self._condition()
        auto_off_time = condition.get("auto_off_time") if condition else None
        auto_off_time_weekend = condition.get("auto_off_time_weekend") if condition else None
        key = (auto_off_time, auto_off_time_weekend)
        if key == self._auto_off_key:
            return
        self._auto_off_key = key
        self._cancel_auto_off()
        if not auto_off_time:
            return
        split_by_day_type = bool(auto_off_time_weekend)
        self._auto_off_unsubs.append(self._track_auto_off(auto_off_time, "weekday" if split_by_day_type else None))
        if auto_off_time_weekend:
            self._auto_off_unsubs.append(self._track_auto_off(auto_off_time_weekend, "weekend"))

    def _track_auto_off(self, time_str: str, only_day_type: str | None):
        boundary = _parse_hms(time_str)

        async def _fire(_now) -> None:
            if only_day_type:
                get_day_type_fn = self.hass.data.get(DOMAIN, {}).get("get_day_type_fn")
                if get_day_type_fn and get_day_type_fn() != only_day_type:
                    return
            if self._attr_is_on:
                await self.async_turn_off()

        return async_track_time_change(
            self.hass, _fire, hour=boundary.hour, minute=boundary.minute, second=boundary.second
        )

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        last_state = await self.async_get_last_state()
        if last_state is not None:
            self._attr_is_on = last_state.state == "on"
            if self._scope == "season":
                self._season_auto_last = last_state.attributes.get("auto_active")
        self._update_name()
        self._setup_auto_off()
        self.async_on_remove(
            async_dispatcher_connect(self.hass, SIGNAL_RECOMPUTE, self._handle_signal)
        )
        self.async_on_remove(self._cancel_auto_off)
        if self._scope == "season":
            self.async_on_remove(
                async_track_time_change(self.hass, self._handle_season_tick, hour=0, minute=0, second=5)
            )
            self.async_on_remove(self._cancel_season_calendar)
            self._setup_season_calendar()
            self._sync_season_auto()

    # ---------- seasons: date range / calendar ----------

    @callback
    def _cancel_season_calendar(self) -> None:
        if self._season_calendar_unsub:
            self._season_calendar_unsub()
            self._season_calendar_unsub = None

    @callback
    def _setup_season_calendar(self) -> None:
        condition = self._condition()
        calendar = condition.get("calendar_entity") if condition else None
        if calendar == self._season_calendar:
            return
        self._cancel_season_calendar()
        self._season_calendar = calendar
        if calendar:
            self._season_calendar_unsub = async_track_state_change_event(
                self.hass, [calendar], self._handle_season_tick
            )

    @callback
    def _handle_season_tick(self, *_args) -> None:
        if self._sync_season_auto():
            self.async_write_ha_state()

    @callback
    def _sync_season_auto(self) -> bool:
        """Follows the season's date range/calendar on a change of what it
        asks for. Returns True if anything about the entity changed."""
        condition = self._condition()
        if condition is None:
            return False
        wanted = _season_auto_active(self.hass, condition, dt_util.now().date())
        if wanted == self._season_auto_last:
            return False
        self._season_auto_last = wanted
        if wanted is not None:
            self._attr_is_on = wanted
        return True

    @property
    def extra_state_attributes(self) -> dict | None:
        if self._scope != "season" or self._season_auto_last is None:
            return None
        return {"auto_active": self._season_auto_last}

    @callback
    def _cancel_auto_off(self) -> None:
        for unsub in self._auto_off_unsubs:
            unsub()
        self._auto_off_unsubs = []

    @callback
    def _handle_signal(self) -> None:
        # Keeps the display name and auto-off timer in sync if the
        # condition is edited from the card - mirrors the same pattern
        # binary_sensor.py/sensor.py use for their own display fields.
        self._update_name()
        self._setup_auto_off()
        if self._scope == "season":
            self._setup_season_calendar()
            self._sync_season_auto()
        self.async_write_ha_state()

    async def async_turn_on(self, **kwargs) -> None:
        self._attr_is_on = True
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs) -> None:
        self._attr_is_on = False
        self.async_write_ha_state()
