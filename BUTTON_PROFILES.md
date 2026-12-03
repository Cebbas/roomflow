# Button device profiles

RoomFlow's button triggers can bind directly to a **raw Home Assistant
event**, for hardware that doesn't expose any entity at all (the "Device
event" option in the card's Buttons tab, alongside the existing "Entity"
option). A *device profile* (`EVENT_DEVICE_PROFILES` in
`custom_components/roomflow/const.py`) tells RoomFlow which event type to
listen for, which fields in the event data identify one specific physical
device/channel, and which field carries the click type (single/double/
long).

This file documents the built-in profiles and is where reports of tested
hardware live, so other users can trust a profile works with their exact
device before trying it themselves.

## Entity-based buttons (no device profile needed)

Most button hardware doesn't need a device profile at all - only hardware
that fires a **raw event with no backing entity** (like Shelly gen1
below) does. If your button already shows up as an `event.*` entity in
Home Assistant, use the existing **"Entity"** option in the Buttons tab
(not "Device event") and point it at that entity directly.

### Plejd buttons ([hass-plejd](https://github.com/thomasloven/hass-plejd))

Plejd buttons (via `thomasloven/hass-plejd`) already register as a native
`event.*` entity per button (`custom_components/plejd/event.py`,
`PlejdButtonEvent`) with exactly two possible `event_type` values:
`press` and `release` - there's no single/double/long distinction at the
protocol level (a "long press" is only detectable by measuring the time
between a `press` and its matching `release`, which RoomFlow doesn't do
today - see "Not yet supported" below).

For a single action regardless of how long the button was held, use the
**Entity** option, entity = your button's `event.*` entity, click type =
**Press** (not "Any" - "Any" also matches the `release` event, which
would immediately undo a toggle action right after it fires, since Plejd
sends a `release` shortly after most presses too). "Press" and "Release"
are two extra click-type choices added specifically for this kind of
native press/release-only event entity - any other integration that
reports the same plain `event_type` vocabulary (not just Plejd) can use
them the same way.

To distinguish a genuine long-press from a normal press, use **Short
press (timed)** / **Long press (timed)** instead - RoomFlow times the gap
between the entity's `press` and its matching `release` and classifies
the release as one or the other (500ms threshold by default, or a custom
threshold in milliseconds via the "custom long-press threshold" option
next to the click-type picker when adding the trigger). Bind two separate
triggers on the same entity, one with each click type, to get distinct
short-press and long-press actions from a single physical button.

#### Patched Plejd: `single_press` / `long_press` / `release`

With the patched Plejd event entity (pyplejd fork + `plejd_patches/
event.py`, applied by `plejd_ccl01_fix_reapply.sh` in the HA config
repo) the entity's `event_types` are `["release", "single_press",
"long_press"]` instead - there is no bare `press` any more, so the
**Press** and the **timed** click types above no longer apply to it:

- `single_press` fires on release of a short tap;
- `long_press` fires the moment the button has been held past the
  threshold, *while it's still held*;
- `release` always fires when the button is let go.

Set up a button like this:

- **Toggle on a tap**: click type **Single** (substring match on
  `single_press`). Don't use **Press** - it would match `long_press`
  too, so every hold would also toggle the light.
- **Dim while held**: a second trigger on the same entity with click
  type **Hold**, attached to the device with the "hold to dim" action.
  `long_press` starts ramping immediately (no extra delay - the hold is
  already confirmed), `release` stops it, and a `single_press` is never
  treated as the start of a hold.

## Shift buttons (one button changes what another does)

Any trigger can be limited to run only **while another button is held
down** ("Only while another button is held"), or only **while it isn't**
("Only while another button is NOT held") - set it with the shift-key icon
on the trigger's row in the Buttons tab. Typical setup, giving button B a
second function while A is held:

1. B's normal trigger -> shift = A, "Only while ... is NOT held".
2. A second trigger on B (same click type) -> shift = A, "Only while ... is
   held", attached to the other action.

The shift button has to report both the start and the end of a hold:

| Shift button | Held | Released |
|---|---|---|
| Plejd (`press`/`release`) | `press` | `release` |
| Patched Plejd (`single_press`/`long_press`/`release`) | `long_press` | `release` |
| Shelly gen2 input (`btn_down`/`btn_up`/...`_push`) | `btn_down` | `btn_up` |
| `binary_sensor.*` input (e.g. a Shelly channel's `*_input`) | `on` | `off` |

Shelly gen1 / Dimmer 2 event entities (`single`/`long` only) can't be
used: they never report the start of a hold. A held state expires after
60 seconds, so a missed release can't leave a shift stuck on.

The shift button's own triggers still fire when you hold it. If it also
has a tap function, use **Short press (timed)** for it (Plejd) or
**Single** (Shelly gen2) so holding it as a shift doesn't toggle anything.

## Built-in profiles

### Shelly (gen1) button — `shelly_gen1_click`

Gen1 Shelly relays/inputs fire a `shelly.click` event with no backing
entity at all:

```yaml
event_type: shelly.click
event_data:
  device_id: <Home Assistant device registry ID - not the Shelly's own MQTT/cloud ID>
  channel: 1          # 2, 3... for a multi-channel/multi-input device
  click_type: single  # or "double" / "long"
```

To find your own `device_id`/`channel`: Home Assistant → Developer Tools
→ Events → listen for `shelly.click` → press the physical button once →
read the values off the event shown, then enter them in the card's "Add
button trigger" form under "Device event".

**Tested against:**

| Model | Firmware | Channels used | Notes | Reported by |
|---|---|---|---|---|
| _add yours here_ | | | | |

If you've confirmed this profile works with your Shelly device, please
open a PR adding a row above (model, firmware version, which channel(s)
you used, any quirks worth knowing) - or open an issue and a maintainer
will add it for you.

## Adding a new device profile

Every entry in `EVENT_DEVICE_PROFILES` (`custom_components/roomflow/
const.py`) is a small dict:

```python
"my_vendor_click": {
    "event_type": "my_vendor.click",           # the raw HA bus event type this device fires
    "match_fields": ["device_id", "channel"],  # event.data keys used to pick one physical device/channel
    "click_type_field": "click_type",          # event.data key whose value is compared against single/double/long
},
```

- `match_fields` become one text input each in the card's "Device event"
  form (Channel renders as a number input, everything else as text) - a
  field left blank when adding a trigger means "match any value", though
  the UI form requires all of them filled in to avoid accidentally
  creating an overly-broad trigger by mistake.
- `click_type_field`'s value is compared against the trigger's own
  click_type ("single"/"double"/"long"/"any") the same way an entity-based
  trigger's state is - a case-insensitive substring match, so the vendor's
  own vocabulary ("single"/"1_single"/"single_push"/etc.) doesn't need to
  match RoomFlow's exactly.

New profiles also need a display name string (`event_profile_<id>`) added
to each of the 8 language blocks in `custom_components/roomflow/www/
roomflow-card.js`, and the same `id`/`match_fields`/`event_type` mirrored
into that file's `EVENT_DEVICE_PROFILES` constant (used client-side only
to render the right inputs - the actual matching stays backend-side).

## Sharing a configured trigger

Any button trigger (entity- or device-event-based) can be copied from the
card's Buttons tab (the copy icon on each trigger row) as a small JSON
snippet, and pasted back in via "Paste trigger" on another RoomFlow
install - handy for sharing a working Shelly/Zigbee button setup with
someone else who has the same physical hardware, without them having to
find their own `device_id`/`channel` from scratch if they can adapt yours.
