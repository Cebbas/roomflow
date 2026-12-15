"""Device-registry lookups for RoomFlow's own devices."""
from __future__ import annotations

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr

from .const import DOMAIN


def async_get_roomflow_device(hass: HomeAssistant, identifier: str) -> dr.DeviceEntry | None:
    """The RoomFlow device with this identifier.

    Home Assistant 2026.12 deprecated `async_get_device(identifiers=...)`
    (identifiers are only unique per config entry now; it stops working in
    2027.8). Use the per-entry lookup where it exists and fall back on older
    versions, which the integration still supports."""
    registry = dr.async_get(hass)
    by_identifier = getattr(registry, "async_get_device_by_identifier", None)
    if by_identifier is None:
        return registry.async_get_device(identifiers={(DOMAIN, identifier)})
    for entry in hass.config_entries.async_entries(DOMAIN):
        device = by_identifier((DOMAIN, identifier), entry.entry_id)
        if device:
            return device
    return None
