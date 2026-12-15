"""Numeric (threshold) house/floor/room conditions.

A condition normally holds while its entity's state equals `state`
exactly. Setting `operator` turns it into a numeric condition on a
sensor instead:

- "above"/"below": the value is at/above (at/below) `value`, e.g.
  illuminance below 500.
- "rise": the value has risen at least `value` above its own recent
  average (`baseline_minutes`, default 30) - e.g. bathroom humidity 15
  points above normal after a shower. A fixed humidity level misfires
  because the normal level drifts between summer and winter; the
  rolling average follows it.

All three release with hysteresis, so a value hovering right at the
limit doesn't flap: "above" ends once the value drops below
`value - hysteresis` (default 0), "rise" once it's back below
`baseline + value - hysteresis` (default half the rise). While a "rise"
condition is on, its baseline is frozen and the samples taken meanwhile
are left out of the average - otherwise a long shower would pull the
"normal" level up and switch the condition off while it's still humid.
A "rise" that stays on for `max_minutes` (default 120) is released and
the average restarted from the current value, so a humid day that
started mid-shower can't keep it on forever.

Samples are taken lazily: every evaluation compares the entity's current
state to the last recorded sample, so no listener of its own is needed -
the entity is already in the ambient listener's tracked set (see
_setup_time_listeners), which evaluates the conditions on every change.
"""
from __future__ import annotations

from datetime import timedelta
from functools import partial
import logging

from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

_LOGGER = logging.getLogger(__name__)

OPERATOR_EQUALS = "equals"
OPERATOR_ABOVE = "above"
OPERATOR_BELOW = "below"
OPERATOR_RISE = "rise"
NUMERIC_OPERATORS = (OPERATOR_ABOVE, OPERATOR_BELOW, OPERATOR_RISE)

DEFAULT_BASELINE_MINUTES = 30
DEFAULT_RISE_MAX_MINUTES = 120
SEED_LOOKBACK_MINUTES = 120


def is_numeric_condition(condition: dict) -> bool:
    return condition.get("operator") in NUMERIC_OPERATORS


def _float(raw) -> float | None:
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


def _baseline_minutes(condition: dict) -> int:
    minutes = _float(condition.get("baseline_minutes"))
    return int(minutes) if minutes and minutes > 0 else DEFAULT_BASELINE_MINUTES


def _hysteresis(condition: dict, operator: str, value: float) -> float:
    hysteresis = _float(condition.get("hysteresis"))
    if hysteresis is not None and hysteresis >= 0:
        return hysteresis
    return value / 2 if operator == OPERATOR_RISE else 0.0


def condition_key(condition: dict) -> str:
    """Identifies a numeric condition by what it measures rather than by
    id - condition ids repeat across scopes, and two conditions with the
    same entity and settings always agree anyway."""
    return "|".join(
        str(condition.get(field) or "")
        for field in ("entity_id", "operator", "value", "hysteresis", "baseline_minutes", "max_minutes")
    )


class NumericConditionTracker:
    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        # entity_id -> [(timestamp, value, calm)], oldest first. "calm" is
        # False for samples taken while a rise condition on that entity
        # was on - those are left out of its baseline.
        self._samples: dict[str, list[tuple[float, float, bool]]] = {}
        # condition_key -> {"since": ts, "baseline": float | None}
        self._active: dict[str, dict] = {}
        # (entity_id, minutes) -> last baseline computed from real samples
        self._last_baseline: dict[tuple[str, int], float] = {}
        self._window_seconds: dict[str, float] = {}

    # ---------- samples ----------

    def _rise_active_on(self, entity_id: str) -> bool:
        return any(key.startswith(f"{entity_id}|{OPERATOR_RISE}|") for key in self._active)

    def _current(self, entity_id: str) -> tuple[float, float] | None:
        """(timestamp, value) of the entity's state now, recorded as a new
        sample if it differs from the last one."""
        state = self.hass.states.get(entity_id)
        value = _float(state.state) if state is not None else None
        if value is None:
            return None
        timestamp = state.last_changed.timestamp()
        samples = self._samples.setdefault(entity_id, [])
        if not samples or samples[-1][1] != value:
            timestamp = max(timestamp, samples[-1][0]) if samples else timestamp
            samples.append((timestamp, value, not self._rise_active_on(entity_id)))
            self._prune(entity_id)
        return dt_util.utcnow().timestamp(), value

    def _prune(self, entity_id: str) -> None:
        samples = self._samples.get(entity_id) or []
        window = self._window_seconds.get(entity_id, DEFAULT_BASELINE_MINUTES * 60)
        cutoff = dt_util.utcnow().timestamp() - window
        # Keep the last sample before the window too: it's the value that
        # was in effect when the window starts.
        while len(samples) > 1 and samples[1][0] <= cutoff:
            samples.pop(0)
        # A steady sensor rarely reports, so also cap the count.
        if len(samples) > 2000:
            del samples[: len(samples) - 2000]

    def seed(
        self,
        entity_id: str,
        history: list[tuple[float, float]],
        window_minutes: int,
        rise: float | None = None,
    ) -> None:
        """Pre-fill an entity's samples from the recorder at startup, so the
        average is meaningful right away instead of after half an hour.

        With `rise` set, history readings more than half the rise above the
        lowest one (where a rise would have been released) are taken as an
        ongoing rise rather than the normal level. Without this a restart
        during or just after a shower made the shower itself the "average",
        and the rise couldn't trigger until it had dried out. The calm
        readings' average is also kept as the fallback baseline for when
        the whole window turns out to be one rise."""
        self._window_seconds[entity_id] = max(self._window_seconds.get(entity_id, 0), window_minutes * 60)
        if len(self._samples.get(entity_id) or []) > 1:
            return  # already running (a config save re-seeds) - keep its own samples
        existing = self._samples.get(entity_id) or []
        merged = sorted({(t, v) for t, v in history} | {(t, v) for t, v, _ in existing})
        if not merged:
            return
        limit = min(v for _, v in merged) + rise / 2 if rise else None
        samples = [(t, v, limit is None or v < limit) for t, v in merged]
        now = dt_util.utcnow().timestamp()
        total = weight = 0.0
        for index, (timestamp, value, calm) in enumerate(samples):
            seg_end = samples[index + 1][0] if index + 1 < len(samples) else now
            if calm and seg_end > timestamp:
                total += value * (seg_end - timestamp)
                weight += seg_end - timestamp
        if weight > 0:
            self._last_baseline[(entity_id, window_minutes)] = total / weight
        self._samples[entity_id] = samples
        self._prune(entity_id)

    def reset(self, entity_id: str) -> None:
        self._samples.pop(entity_id, None)
        for key in [k for k in self._last_baseline if k[0] == entity_id]:
            del self._last_baseline[key]

    def baseline(self, entity_id: str, minutes: int) -> float | None:
        """Time-weighted average of the calm samples over the last
        `minutes` - each sample counts for as long as it stayed the
        sensor's value. Falls back to the last real average (or the last
        calm value) when the whole window was taken during a rise."""
        self._window_seconds[entity_id] = max(self._window_seconds.get(entity_id, 0), minutes * 60)
        samples = self._samples.get(entity_id) or []
        now = dt_util.utcnow().timestamp()
        start = now - minutes * 60
        total = 0.0
        weight = 0.0
        for index, (timestamp, value, calm) in enumerate(samples):
            seg_start = max(timestamp, start)
            seg_end = samples[index + 1][0] if index + 1 < len(samples) else now
            if not calm or seg_end <= seg_start:
                continue
            total += value * (seg_end - seg_start)
            weight += seg_end - seg_start
        key = (entity_id, minutes)
        if weight > 0:
            self._last_baseline[key] = total / weight
            return self._last_baseline[key]
        if key in self._last_baseline:
            return self._last_baseline[key]
        calm_values = [value for _, value, calm in samples if calm]
        return calm_values[-1] if calm_values else None

    # ---------- evaluation ----------

    def active_keys(self) -> set[str]:
        return set(self._active)

    def evaluate(self, condition: dict) -> bool:
        operator = condition.get("operator")
        entity_id = condition.get("entity_id")
        value = _float(condition.get("value"))
        if operator not in NUMERIC_OPERATORS or not entity_id or value is None:
            return False
        key = condition_key(condition)
        current = self._current(entity_id)
        if current is None:
            # Unavailable sensor: fail closed and start over once it's back.
            self._active.pop(key, None)
            return False
        now, reading = current
        active = self._active.get(key)
        hysteresis = _hysteresis(condition, operator, value)

        if operator == OPERATOR_ABOVE:
            on = reading > value - hysteresis if active else reading >= value
        elif operator == OPERATOR_BELOW:
            on = reading < value + hysteresis if active else reading <= value
        else:
            on = self._evaluate_rise(condition, key, entity_id, now, reading, value, hysteresis, active)

        if on and not active:
            self._active[key] = {"since": now, "baseline": self._frozen_baseline(condition, entity_id)}
            if operator == OPERATOR_RISE:
                # The reading that set it off belongs to the rise, not to
                # the normal level the average stands for.
                samples = self._samples.get(entity_id) or []
                if samples:
                    timestamp, last_value, _calm = samples[-1]
                    samples[-1] = (timestamp, last_value, False)
        elif not on and active:
            self._active.pop(key, None)
        return on

    def _frozen_baseline(self, condition: dict, entity_id: str) -> float | None:
        if condition.get("operator") != OPERATOR_RISE:
            return None
        return self.baseline(entity_id, _baseline_minutes(condition))

    def _evaluate_rise(
        self,
        condition: dict,
        key: str,
        entity_id: str,
        now: float,
        reading: float,
        rise: float,
        hysteresis: float,
        active: dict | None,
    ) -> bool:
        if active:
            max_minutes = _float(condition.get("max_minutes")) or DEFAULT_RISE_MAX_MINUTES
            if now - active["since"] >= max_minutes * 60:
                _LOGGER.info(
                    "RoomFlow: %s stayed %s above its average for %s min - releasing and restarting the average",
                    entity_id,
                    rise,
                    int(max_minutes),
                )
                self._active.pop(key, None)
                self.reset(entity_id)
                self._current(entity_id)
                return False
            base = active.get("baseline")
            return base is not None and reading >= base + rise - hysteresis
        base = self.baseline(entity_id, _baseline_minutes(condition))
        return base is not None and reading >= base + rise

    def describe(self, condition: dict) -> dict | None:
        """Live numbers for the card: current value, the average a rise is
        measured against and the level that switches it on/off."""
        operator = condition.get("operator")
        entity_id = condition.get("entity_id")
        value = _float(condition.get("value"))
        if operator not in NUMERIC_OPERATORS or not entity_id or value is None:
            return None
        state = self.hass.states.get(entity_id)
        reading = _float(state.state) if state is not None else None
        active = self._active.get(condition_key(condition))
        hysteresis = _hysteresis(condition, operator, value)
        info: dict = {"value": reading, "active": bool(active)}
        if operator == OPERATOR_RISE:
            base = active.get("baseline") if active else self.baseline(entity_id, _baseline_minutes(condition))
            info["baseline"] = round(base, 2) if base is not None else None
            if base is not None:
                info["on_level"] = round(base + value, 2)
                info["off_level"] = round(base + value - hysteresis, 2)
        else:
            info["on_level"] = value
            info["off_level"] = value - hysteresis if operator == OPERATOR_ABOVE else value + hysteresis
        return info


async def async_seed_from_recorder(hass: HomeAssistant, tracker: NumericConditionTracker, conditions: list[dict]) -> None:
    """Loads the last baseline window of each rise condition's sensor from
    the recorder, if it's running. Best effort: without history the
    average simply builds up from the first reading."""
    wanted: dict[str, tuple[int, float | None]] = {}
    for condition in conditions:
        if condition.get("operator") == OPERATOR_RISE and condition.get("entity_id"):
            entity_id = condition["entity_id"]
            minutes, rise = wanted.get(entity_id, (0, None))
            value = _float(condition.get("value"))
            if value is not None and value > 0:
                rise = value if rise is None else min(rise, value)
            wanted[entity_id] = (max(minutes, _baseline_minutes(condition)), rise)
    if not wanted or "recorder" not in hass.config.components:
        return
    try:
        from homeassistant.components.recorder import get_instance, history
    except ImportError:
        return
    for entity_id, (minutes, rise) in wanted.items():
        # Look further back than the average itself, so a restart in the
        # middle of a long shower still finds the normal level before it.
        start = dt_util.utcnow() - timedelta(minutes=max(minutes, SEED_LOOKBACK_MINUTES))
        try:
            result = await get_instance(hass).async_add_executor_job(
                partial(
                    history.state_changes_during_period,
                    hass,
                    start,
                    entity_id=entity_id,
                    include_start_time_state=True,
                )
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("RoomFlow: no history for %s: %s", entity_id, err)
            continue
        points = []
        for state in result.get(entity_id, []):
            value = _float(state.state)
            if value is not None:
                points.append((max(state.last_changed.timestamp(), start.timestamp()), value))
        if points:
            tracker.seed(entity_id, points, minutes, rise)
