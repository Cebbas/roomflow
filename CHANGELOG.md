# Changelog

## Unreleased

## 0.0.86 - 2026-12-19

- **Double press for Plejd buttons.** New click type **Double press
  (timed)** (`double_press_timed`) for entity buttons that can't tell a
  double tap apart themselves. Two short taps on the same button within
  500 ms (patched Plejd: two `single_press`) count as one double press,
  and so does a second `press` with no `release` in between (a fast
  double tap on the stock Plejd mesh, where the first release is lost).
  While a button has a double-press trigger, its **Single** and **Short
  press (timed)** triggers wait those 500 ms before running, so the first
  tap of a double never also toggles the light; buttons without one react
  as fast as before. A held-back tap shows up in the Buttons log as
  "held back (first tap of a double press)". Replaces the
  `plejd_knapp_klassificering.yaml` automation in the HA config.

## 0.0.85 - 2026-12-18

- **Button replays after a restart no longer count as presses.** Plejd
  button entities come back from a reconnect as "unknown" while still
  carrying their last `event_type` (e.g. "press"). That was taken as a
  new press: after a restart a hold trigger started a hold-dim ramp with
  no release to stop it, running the living-room stars to 100 % at
  night. An event entity in state unknown/unavailable is now always
  ignored, and the old-timestamp check also applies after "unknown".

## 0.0.84 - 2026-12-18

- **Warning when a light turns itself on.** A RoomFlow light (or a
  member of a RoomFlow light group) that reports "on" at a very low
  brightness (5/255 or less) within 30 minutes of turning off, with no
  service call behind it, is flagged as a bulb that never really switched
  off. RoomFlow then writes a log warning, shows a persistent
  notification per light, adds a line to the device log and fires a
  `roomflow_ghost_on` event for automations.

## 0.0.83 - 2026-12-18

- **Plain off for bulbs that can't turn off with a transition.** Older
  IKEA TRÅDFRI bulbs stop at level 1 when turned off with a transition
  and report "on" again minutes later. A device flagged
  `off_without_transition` (new websocket command
  `roomflow/set_device_option`) is now turned off without a transition;
  turning on still fades. A transition of 0 is no longer sent on turn-off
  either.

## 0.0.82 - 2026-12-18

- **Button lights are restored again after a house-wide Städning.** A
  room's Städning switched on through the house's (its own switch stays
  off) never saved the button lights' previous state, so they stayed on
  after Städning ended. The restore check now uses the same "active"
  rule as the rest of the apply path.

## 0.0.81 - 2026-12-18

- **New websocket command `roomflow/set_device_variant`** sets one
  behavior variant (e.g. a condition's) on one device for chosen periods,
  or every period, without sending the room or the whole config.

## 0.0.80 - 2026-12-18

- **New websocket command `roomflow/save_room`** replaces one existing
  room by id without sending the whole config.

## 0.0.79 - 2026-12-16

- **A light switched on with a button follows motion.** In a period
  where the light is motion-controlled with "turn off on no motion", a
  button toggle (or dim step) that switches it on no longer locks it on
  by hand: it dims and turns off when the room empties and comes back up
  on motion, like a light motion switched on itself. If nobody is moving
  when the button is pressed, the off countdown starts right away.

## 0.0.78 - 2026-12-16

- **Fix: motion no longer switches on a light that was off.** A light set
  to only turn *off* with motion (e.g. the Toa ceiling light in the
  morning) got an off countdown even while already off, so the next
  motion "restored" it to on, and the warning dimmed it on at 10 %. Off
  countdowns now only start for lights that are on, motion only restores
  a light that's still on, and the warning skips a light that's off.

## 0.0.77 - 2026-12-15

- **A house/floor condition also activates the rooms' conditions with the
  same name.** Turning on the house's "Natt" now applies every room's own
  "Natt" settings too, not only those stored on the house condition.
- **A condition that takes over is applied even over a manual change.**
  A light switched on with its button before Natt was turned on now
  turns off when Natt starts. Buttons keep working as usual afterwards.
- **Fix: no "Morgon" for a few seconds after a restart.** For up to
  3 minutes after (re)start, a schedule whose period sensors (e.g. the
  illuminance sensor) haven't reported yet is left unresolved instead of
  falling through to a lower period and switching its lights.
- **Fix: a running hold-to-dim ramp no longer switches a light back on**
  right after a condition or period change turned it off.

## 0.0.76 - 2026-12-15

- **Fix: the room menu scrolls again on phones.** The row of room chips
  was sized to all its items and clipped at the screen edge, so rooms
  past it couldn't be reached. It now fits the screen and scrolls
  sideways, keeps its position across re-renders and scrolls the
  selected item into view.
- **Rise triggers/conditions survive a restart mid-shower.** Seeding
  from the recorder now looks back 2 hours and treats readings more than
  half the rise above the lowest one as an ongoing rise, not the normal
  level. Before, a restart during a shower made the shower the average
  and the rise couldn't trigger until it had dried out.

## 0.0.75 - 2026-12-15

- **New websocket command `roomflow/save_motion_sensor`** replaces (or
  adds) one motion definition by id without sending the whole config.
- **Device lookups no longer use the deprecated
  `async_get_device(identifiers=...)`** (stops working in Home Assistant
  2027.8); they use the per-config-entry lookup where it exists and fall
  back on older Home Assistant versions.

## 0.0.74 - 2026-12-15

- **Fix: the Plejd watchdog no longer turns off a lit light.** Its
  15-minute probe sent `turn_off` to `light.toa_takbelysning` whether it
  was on or not, so the Toa ceiling light went dark every 15 minutes
  while in use. The probe now only targets a Plejd light that is already
  off (the Toa ceiling light first, else any other), and skips the tick
  when every Plejd light is on.

## 0.0.73 - 2026-12-15

- **Motion definitions get a "rises over its average" trigger**
  (`threshold_rise`: `rise`, `baseline_minutes`, `hysteresis`,
  `max_minutes`) using the same engine as rise conditions - e.g. the
  toilet's humidity keeping the lights on after a shower, whatever the
  season's normal level. Checked every minute too, so the max time can
  end it without the sensor reporting. The fixed `threshold_above`
  trigger stays.
- **Redesigned card.** Same features, simpler structure:
  - The panel draws HA's own app toolbar, **menu button included**, so
    HA's sidebar can be opened from RoomFlow on a phone or with the
    sidebar hidden (`ha-menu-button`, fed `hass`/`narrow`).
  - A side menu (a scrollable row on narrow screens) with **Rooms** and
    **House** (conditions & seasons, buttons, motion sensors, settings)
    instead of one tab row mixing rooms and settings.
  - Room page: one "Settings for <period>" picker at the top, devices
    first, then "Conditions in this room" and "Buttons for the whole
    room" as collapsible sections with counts.
  - Devices are collapsed by default with a one-line summary - how
    they're controlled this period, what they do ("On · 60 % · 2700 K")
    and a tag per exception. Opened: control mode as a segmented
    control, **Normally**, **Exceptions** (only the ones in use; others
    are "+ Weekend / + Away / + Mys / + Jul" chips) and a **More** section
    for transition, away, seasons and buttons.
  - Brightness shown in percent, colour temperature in K.
  - Conditions and seasons are small cards: name and entity, "Active
    when …", then options. Threshold fields are labelled.
  - Every view has the same page header; settings sections, overview
    and forms share one card style; native inputs styled to match HA.
  - Shorter help texts, clearer Swedish wording ("Rörelsesensorer").

## 0.0.72 - 2026-12-15

- **Sensor thresholds on house, floor and room conditions.** Next to
  "is <state>", a condition can now be **above**/**below** a fixed level
  (e.g. illuminance below 500) or **rise by** N units over the sensor's
  own average for the last N minutes (default 30) - e.g. bathroom
  humidity after a shower, where a fixed level misfires because the
  normal level differs between summer and winter. While a rise is on its
  average is frozen and the samples taken meanwhile are left out of it;
  a rise lasting longer than `max_minutes` (default 120) is released and
  the average restarted. All three have an optional hysteresis (default
  0, half the rise for "rises by"). The average is seeded from the
  recorder at startup. The row shows the live value, average and on/off
  levels (`numeric_conditions` in `get_dashboard`). New `thresholds.py`;
  fields `operator`, `value`, `hysteresis`, `baseline_minutes`,
  `max_minutes`. A frequently reporting sensor only re-applies when the
  condition actually flips, so it doesn't clear a forced period.
- **Seasons can switch themselves.** A yearly date range (`auto_start` /
  `auto_end` as "MM-DD", inclusive, may wrap the new year) and/or a
  calendar entity (`calendar_entity`, optionally only events whose title
  contains `calendar_match`). The season switch follows them when what
  they ask for changes, so switching it by hand in between sticks.
- **Per-period season settings.** A device can have its own
  brightness/colour per period during a season (behavior key
  `season:<id>`), checked after away and before weekend. Like the
  default, it's skipped for button-controlled periods.
- **"Restore after" survives a restart.** The snapshot of button devices
  a condition took over is now saved (`roomflow.condition_held`), so a
  restart while the condition is on - or the condition ending during
  one - still restores them.
- Changelog split into one section per released version.

## 0.0.71 - 2026-11-18

- **"Restore after" per condition: hand button devices back when it
  ends.** A button-controlled device (left alone by the schedule) that a
  condition turned on - e.g. a hall ceiling light lit by Städning -
  stayed on after the condition ended, since nothing else ever touches
  such a device. A condition can now be flagged **Restore after**
  (`restore_button_devices`, a toggle next to "Off when away" on room,
  floor and house conditions): RoomFlow then snapshots each button
  device's state when that condition first takes it over
  (`_snapshot_light_state`, `condition_held`) and restores it once no
  condition holds it anymore - off if it was off, otherwise its earlier
  brightness/colour. Off by default, so e.g. Mys keeps leaving lights as
  it set them. Seen live on 2026-11-17 (Hall taklampa and Entré
  takbelysning left on after cleaning). In memory only - a restart in
  between drops the snapshot.

## 0.0.70 - 2026-11-15

- **Room conditions now work on motion-controlled devices.** A
  condition's own enabled variant on a motion device used to be ignored
  when the condition switched on (ambient re-applies skip motion devices)
  and was then switched off by motion's countdown anyway. Now that variant
  holds while the condition is on - applied right away, with no off/dim
  countdown (`_condition_pins_device`, `condition_pinned`) - and motion
  takes over again when it ends (`_resume_motion_control`: the motion-on
  behavior if the sensor is active, otherwise a fresh countdown). Built
  for a "Mys bad" bath scene in a bathroom whose lights are motion-driven.
  No existing config had such variants, so nothing else changes.

## 0.0.69 - 2026-11-15

- **Time conditions can be a range: "between 22:00 and 06:00".** New
  `between` operator on the time condition (`value` = start, `end` =
  end, `_time_between_ok`); a start later than the end wraps past
  midnight. Both clock values get their own boundary listener. Fixes
  periods that tried to say "night" with `after 22:00` AND `before 06:00`
  in one group, which can never be true - seen live on 2026-11-13, when
  the house was empty all night and Natt never started.

- **RoomFlow is admin-only.** The sidebar panel now has
  `require_admin=True` (non-admin users no longer see it), every
  `roomflow/*` websocket command requires an admin, and
  `roomflow.force_period` / `roomflow.clear_forced_period` are admin
  services. Previously any logged-in user could rewrite - or, with
  import, replace - the whole configuration.

- **The card is no longer injected into every frontend page.** It was
  loaded on every page for every user via `add_extra_js_url` (~300 kB,
  and the same `extra_module_url` mechanism that once crashed the whole
  frontend - see the v0.0.41 note in `__init__.py`), though only the
  RoomFlow panel needs it and the panel loads it itself. **Breaking for
  dashboard use:** to keep `type: custom:roomflow-card` on a dashboard,
  add `/roomflow_static/roomflow-card.js` as a JavaScript module resource.

## 0.0.68 - 2026-11-15

- **Force period from the Overview tab, or as an action.** A new "Force
  period" card holds a schedule in a chosen period (e.g. Day on a gloomy
  weekend, when the weekend afternoon's lux condition starts it at noon)
  and re-applies every device on it right away, overriding manual
  changes; motion-controlled devices keep following motion. The hold
  lasts until the schedule's own conditions resolve to a different period
  than when it was forced, the house empties, or "Release" is pressed
  (`period_override` / `force_schedule_period` / `_expire_period_overrides`).
  Also exposed as the `roomflow.force_period` and
  `roomflow.clear_forced_period` actions, and as the websocket commands
  `roomflow/force_period` / `roomflow/clear_forced_period`;
  `roomflow/get_dashboard` now lists each schedule's periods and its
  `override_period_id`. A button's `force_period` attachment is
  unchanged (one-shot, its own room only) - before this, there was no way
  to make a forced period last: any ambient tick (the 1-minute sun poll,
  any lux update) cleared it within a minute.

- **Config backup: export / import in Settings.** "Export configuration"
  downloads the full config store as JSON (entity IDs included, unlike
  diagnostics); "Import configuration" validates the file (must have a
  `rooms` list), asks for confirmation, saves it with `save_config` and
  reloads the card.

## 0.0.67 - 2026-10-08

- **Hold-to-dim ramps slower: a full sweep takes ~6.5s instead of ~4s**
  (`HOLD_DIM_STEP` 10 -> 8, `HOLD_DIM_INTERVAL_SECONDS` 0.15 -> 0.2),
  after ~4s turned out a bit too fast to stop at the wanted level.

## 0.0.66 - 2026-10-08

- **Hold-to-dim actually dims Plejd lights now.** Each ramp tick
  re-read the light's brightness from its HA state, but Plejd only
  reports a new brightness seconds after a write - so every tick
  recomputed from the same stale value and sent the same target again,
  and a 4s hold moved the living room ceiling light by a single step
  (255 -> 245). The ramp now reads the brightness once when the hold
  starts and keeps its own running level. Also slowed to one step every
  150ms (`HOLD_DIM_INTERVAL_SECONDS`): a full sweep takes ~4s instead of
  ~1.3s, slow enough to let go at the level you want, and ~7 writes/s
  instead of ~20 for the BLE mesh.

## 0.0.65 - 2026-10-08

- **Hold-to-dim follows the patched Plejd buttons' `long_press`.** The
  patched Plejd event entity now reports `single_press` / `long_press` /
  `release` (no bare `press`), with `long_press` fired while the button
  is still held. A "Hold" trigger now treats `long_press` as an already
  confirmed hold and starts ramping immediately - previously it was read
  as a plain press and waited another 500ms on top of Plejd's own
  threshold, so dimming started about a second after pressing. A
  completed tap (`single_press`/`double_press`/`short_press`) is no
  longer mistaken for the start of a hold. The bare `press`/`release`
  vocabulary (stock Plejd, other integrations) works as before. Pair it
  with a **Single** toggle trigger on the same entity - see
  `BUTTON_PROFILES.md`. A ramp now also stops by itself once the light
  reaches full or minimum brightness, and after `HOLD_DIM_MAX_SECONDS`
  (15s) at the latest, so a button whose release never arrives can no
  longer keep sending `light.turn_on` every 50ms indefinitely.

- **Label changes take effect immediately.** Adding or removing an HA
  label on an entity or device (e.g. putting "Jul" on a new Christmas
  light) now re-applies the rooms right away, instead of only on the
  next unrelated period/condition/season change. Listens to
  `entity_registry_updated`/`device_registry_updated`, reacts only to
  label edits and only while some season is linked to a label
  (`_handle_label_change`).

## 0.0.64 - 2026-10-08

- **Leaving the house now enforces the away targets on every device.**
  Ambient re-applies skip a device whose resolved target hasn't changed
  since RoomFlow last set it, so a person's own manual change survives.
  That also meant a light switched on by hand while its target was
  already "off" (e.g. under an off-resolving Mys or Natt condition, or
  turned on after an earlier away) was skipped on the home -> away
  transition too - seen live on 2026-10-08, when Nadine's ceiling light
  and the living room ceiling light stayed on all morning after
  everyone left. The transition now re-applies every room with
  respect_manual_override=False; ticks while already away keep the old
  behavior, and motion-controlled devices are still left to their own
  timeout.

## 0.0.63 - 2026-10-07

- **Season label overview is now collapsible.** Under each season, both
  linked labels ("Jul" / "Ej Jul") show their name and "N found, M in a
  room"; an arrow expands the full list of labelled lamps with the room
  each one is in, or "not added to any room" - collapsed by default.

## 0.0.62 - 2026-10-07

- **Seasons (e.g. Vinter, Jul)** - a new house-wide `seasons` list,
  edited at the top of the card's "House & floors" tab. Each season gets
  its own RoomFlow-managed switch (`switch.roomflow_season_<id>`, id
  slugged from the name at creation) that is turned on/off by hand - no
  dates involved. Per device, a new "Seasons" box picks "Only during
  this season" (e.g. a Christmas star - kept off unless one of its
  seasons is on) or "Off during this season" (e.g. the lamp the star
  replaces). A season-blocked device is forced off by every path that
  could otherwise turn it on - ambient re-applies, motion, and manual
  button toggles - and a motion-controlled device is turned off right
  away when its season changes instead of waiting for motion. "Off
  during" wins if both apply. See `_device_season_blocked` in
  `__init__.py`.

- **Seasons can follow HA labels.** Each season can be linked to two
  Home Assistant labels: an "only during" label (`label_id`, e.g. "Jul")
  and an "off during" label (`hide_label_id`, e.g. "Ej Jul"), both
  picked per season row and pre-linked automatically by name when the
  season is created ("<name>" / "Ej <name>", "Not <name>", ...). Every
  RoomFlow device whose entity or device carries one of them is then
  treated as "Only during" / "Off during" this season without
  configuring it per lamp - the off-label wins if a lamp has both, and an
  explicit per-device choice (including the new "Not affected" opt-out)
  still wins over either. The season row shows how many labelled lamps
  each label picks up and lists labelled lamps not added to any room
  yet. `list_entities` now also returns each entity's labels (entity +
  device).

## 0.0.61 - 2026-10-07

- **A condition can now switch itself off when the house becomes empty**
  (`off_when_away` on any house/floor/room condition, an "Off when away"
  toggle on each condition row in the card). On a home -> away
  transition RoomFlow turns off every active condition flagged this way
  (`homeassistant.turn_off`, so managed switches and external
  input_booleans alike) before re-applying the room behaviors - a Mys or
  Städning scene left on no longer outlives everyone leaving and keeps
  winning over the away tier. Fires only on the transition itself, not
  on every tick while away, so a scene turned back on remotely is left
  alone; the last known home state is seeded at startup so a restart
  while already away isn't mistaken for a fresh departure. Replaces the
  per-room legacy `*_stang_av_scener` automations' scene-clearing half.

## 0.0.60 - 2026-09-23

- **Fixed the v0.0.56 motion re-trigger fix itself being fooled by a
  stale "on" state on Plejd entities.** That fix skips re-applying
  motion-on when a device already reads "on" with nothing pending - but
  `_turn_off_device`'s `light.turn_off` call to a Plejd entity is a
  fire-and-forget mesh write (per this integration's own pyplejd fork
  work): the entity's reported state only updates once (if ever) the
  mesh confirms it, so `hass.states.get(...).state` can keep reading
  "on" well after RoomFlow's own motion-off timer has already fired and
  sent the off command - long enough for a Toa report that the ceiling
  light stopped responding to fresh motion after its own timeout ran.
  Tracks RoomFlow's own turn-off intent directly now (`motion_expected_off`,
  set in `_turn_off_device`, cleared in `_apply_motion_device_on`) instead
  of trusting that live read for the skip decision - a device we
  haven't ourselves just told to turn off still gets the original
  optimization, but one we have is never mistaken for "already fine".

## 0.0.59 - 2026-09-23

- **A managed condition can now have a separate weekend auto-off time**
  (`auto_off_time_weekend`, a second time picker next to the first).
  Needed because "morning" and "weekend_morning" start at different
  clock times (06:00 vs 07:00 in this house's own schedule) - a single
  daily auto-off time can't "hold until morning actually starts" on
  both without either cutting a weekday short or leaving a weekend gap.
  When set, each time only fires on its own day type (`get_day_type_fn`,
  the same day-type resolution periods already use); when left blank,
  `auto_off_time` alone still applies every day exactly as before.
  Moved the Natt switches from a flat 05:00 to 06:00 weekdays / 07:00
  weekends, matching this house's own morning/weekend_morning periods
  exactly, so night-mode behavior now holds continuously until morning
  genuinely starts instead of leaving an early gap.

## 0.0.58 - 2026-09-23

- **A managed condition switch can now turn itself off automatically at
  a set time every day** (`auto_off_time` on the condition, a time
  picker in the card next to any managed condition's row). Replaces
  this household's standalone `natt_till_morgon` automation, which had
  to be hand-kept in sync with every Natt switch that existed (and
  broke silently the moment one got renamed - exactly what happened
  earlier this session). Lives on `RoomFlowConditionSwitch` itself
  (`_setup_auto_off`/`_handle_auto_off` in `switch.py`), re-registered
  on every recompute signal so editing the time from the card takes
  effect immediately. Migrated all 9 Natt switches to `05:00:00` and
  removed the now-redundant YAML automation.

## 0.0.57 - 2026-09-23

- **Managed condition switches can now be renamed** (Settings ->
  Entities), and every switch created during this household's
  input_boolean -> switch migration has been renamed back to its
  original name (`switch.hus_scen_natt`, `switch.hall_scener_stadning`,
  `switch.vardagsrum_scener_mys`, ...) instead of the generated
  `switch.roomflow_condition_<scope>_<id>` form. A rename already
  survived restarts with no code change needed - Home Assistant's entity
  registry resolves an entity's id from its unique_id on every load, so
  a stored rename always wins over whatever a fresh `__init__` proposes.

- **The house-wide "Natt" toggle can now also be set independently per
  room.** Kök, Vardagsrum, Entré, Hall, Naomis rum, Nadines rum, Sovrum
  and Utomhusbelysning each got their own managed `<rum>_scen_natt`
  switch alongside the existing `hus_scen_natt` - no code change needed
  here either, since a room's own conditions and the house-wide ones it
  inherits were already independently OR'd together (see
  `_active_room_conditions`), so a local switch and the shared one both
  keep working, in either combination.

- **Fixed a leftover `input_boolean.hus_scen_natt` reappearing after the
  input_boolean -> switch migration** (see below) - one file,
  `packages/tid_pa_dygnet/tid_pa_dygnet_helpers.yaml`, was missed during
  that migration's cleanup sweep and still defined it.

## 0.0.56 - 2026-09-22

- **Fixed a fresh motion trigger always re-sending "turn on" even when the
  device was already on with nothing pending.** Found live on Toa: its
  built-in Plejd motion sensor (`binary_sensor.toa_takbelysning`) can
  briefly report inactive-then-active again while someone is still in
  the room, and every one of those re-triggers used to unconditionally
  re-apply the motion-on behavior regardless of current state - visible
  as the ceiling light flickering/re-triggering for no reason. Now skips
  the re-apply when the device is already "on" *and* has no warn-dim or
  off-countdown timer pending (a device that's mid-countdown still gets
  the full restore, which is the actual point of "motion resumed").

## 0.0.55 - 2026-09-21

- **Added a `switch` platform so RoomFlow can own a house/floor/room
  condition's toggle entity itself** instead of requiring a manually
  pre-created `input_boolean` helper. Found live: this house's "Städning"/
  "Mys"/"Bortrest"/"Natt" toggles were 18 legacy `input_boolean` helpers
  wired into an old, parallel YAML scene system that set light brightness
  directly - completely bypassing RoomFlow's own idempotent apply logic
  (`_apply_single_device`), which then refused to "fight" a change it
  didn't make itself once the toggle went back off, leaving lights stuck
  at scene-set brightness. Marking a condition `"managed": true` now
  creates and fully owns a `switch.roomflow_condition_<scope>_<id>`
  entity for it (see `switch.py`) - condition-matching code in
  `__init__.py` needed zero changes, since it only ever reads
  `condition["entity_id"]` + its state, never caring what domain backs
  it. The card's "create a helper for this condition" button now marks
  the condition managed instead of calling `input_boolean/create`.
  Migrated this household's 18 toggles to it and retired the old scene
  layer for them.

## 0.0.54 - 2026-09-18

- **Added a self-healing watchdog for Plejd's BLE mesh wedging** - found
  live: the local Bluetooth link to the gateway device can stay
  "connected" while writes to other mesh devices just hang indefinitely,
  recovering only once something reloads the integration and forces a
  fresh connection (a different failure mode than the dead-client-object
  bug already fixed upstream in this house's pyplejd fork - both were
  needed). Every 15 minutes, probes with a real `light.turn_off` call
  against a normally-off Plejd light under an 8s timeout; if it hangs,
  reloads the Plejd config entry itself rather than waiting for someone
  to notice lights not responding.

## 0.0.53 - 2026-09-18

- **Added a per-device, per-period override for the motion "dim as a
  warning before turning off" brightness** (`warn_overrides` on
  `device.motion`, keyed by period id). Previously that brightness was
  one value shared by every device on a room's motion sensor, at every
  time of day - useful for e.g. dimming to 5% at night instead of the
  usual daytime warning level, without affecting other devices on the
  same sensor or other periods. No UI yet - set directly via
  `roomflow/save_config` for now.

## 0.0.52 - 2026-09-14

- **Fixed deleting a room/floor/schedule leaving a permanently orphaned
  device behind** in Settings -> Devices (found live: 8 of them, from
  long-past room-duplication testing). `entity.async_remove()` alone
  only unregisters the entity - Home Assistant never deletes a device
  just because its last entity is gone - so every deletion left an
  empty device with no way to clean it up: this integration didn't
  implement the hook Home Assistant requires before it'll even let a
  user delete such a device by hand ("Config entry does not support
  device removal"). Added that hook, and the room/floor/schedule
  refresh functions now remove the device alongside its entity going
  forward, so this can't recur.

## 0.0.51 - 2026-09-14

- **Condition helpers are now created automatically, not just on
  request** - adding a new room/house/floor condition creates its
  input_boolean right away (the v0.0.50 button is still there, now
  just a way to get a fresh one later if the field's been cleared or
  pointed elsewhere). Newly created helpers also get tagged with two
  labels, matching this household's own existing convention (see the
  "Städning" label already on `input_boolean.hus_scener_stadning`):
  one matching the condition's own name - reusing an existing label of
  that name rather than creating a duplicate - and the standing
  "scener_knapp" label that marks it as a scene-toggle helper.

## 0.0.50 - 2026-09-14

- **Added a "create a helper" button next to every condition's entity
  field** (room, house, and floor conditions alike) - previously the
  entity had to already exist (an input_boolean created ahead of time
  in Settings -> Helpers) before it could be typed in here. The new
  button calls the same public `input_boolean/create` websocket
  command Home Assistant's own "Add helper" UI uses, named "<room/
  house/floor> <condition name>", and fills the field with the result.

## 0.0.49 - 2026-09-14

- **Fixed lights getting permanently stuck on after motion stopped**
  (found live: a bathroom light stayed on for nearly 3 hours after the
  room emptied). Any config save re-subscribes the motion listeners
  (`refresh_motion_fn`), which cancels every pending motion dim/off
  timer with no memory of how far it had got - not just a full
  restart, but any edit made anywhere in the card while a room's
  countdown happens to be running. Nothing ever rescheduled it
  afterwards, so the light was stuck on until a fresh motion cycle -
  and even that didn't help a "motion_off-only" device (control mode
  motion, `motion_on` off - e.g. turned on by a bound button, left to
  motion purely to time the off), because clearing its manual-override
  lock was itself gated on a pending timer already existing, the very
  thing that had just been cancelled. Two fixes: motion listener setup
  now re-arms a full-length timer for anything found on with its
  motion already reading inactive; and a fresh motion pulse now always
  clears a motion_off-only device's override lock, not only when a
  timer happens to still be running.

## 0.0.48 - 2026-09-14

- **The Overview tab now polls for new motion dim/off countdowns**
  every ~20s while it's the visible tab, not just when one already
  showing runs out. `get_dashboard` was otherwise only ever fetched on
  tab-click or the manual refresh button - a motion event that started
  a brand new timer while the tab just sat open had no way to appear
  until the viewer manually refreshed.

## 0.0.47 - 2026-09-14

- **Fixed multi-word period names getting mangled in the status text**
  ("Helg Dag" showing as "Helg dag") - `_resolve_status_text` ran the
  resolved period name through `.capitalize()`, which lowercases
  everything after the first letter. Harmless for a single-word name,
  wrong for the new two-word weekend period names. Removed - the name
  reaching this point is already properly cased.

## 0.0.46 - 2026-09-14

- **Removed the blanket "it's the weekend" status override**, now that a
  schedule can distinguish weekday/weekend with its own periods (see
  below) - it used to take priority over the period name, so even once
  a schedule had a genuine "Helg Dag" period, the status text would
  still show a plain, time-of-day-blind "Weekend"/"Helg" instead of
  ever reaching it. The period name is now the only source of that
  distinction, for whichever schedules actually have weekend-specific
  periods; a schedule without any still just shows its plain period
  name on a weekend, which was already more informative than the
  generic label it's replacing.

- **Added weekend-specific periods to the main schedule**: "Helg Dag",
  "Helg Eftermiddag", "Helg Kväll" and "Helg Natt" alongside the
  existing "Dag"/"Eftermiddag"/"Kväll"/"Natt" (Morgon already had its
  own weekday/weekend time split within one period, left as-is). Each
  starts out as an exact copy of its weekday counterpart's per-device
  behavior/control/transition settings - so nothing changes in practice
  until a room's devices are given their own settings for a weekend
  period through the same per-period editor already used for the
  others. Ordered immediately ahead of its weekday counterpart in each
  case, gated on a day_type "weekend" condition, so weekday resolution
  is completely unaffected and a weekend period is always checked (and
  wins) before its weekday twin ever gets a chance to.

  This is a different mechanism from the "Helg" behavior variant that
  already existed *within* each period (visible in the per-device
  variant tabs) - that one changes a device's behavior on a weekend
  without changing which period (and so which status text) is shown;
  these are full extra periods; for the main schedule's day/afternoon/
  evening/night, the new weekend periods take over completely on a
  weekend, so that per-period "Helg" variant is no longer reachable
  there (harmless - just unused from now on, not removed).

## 0.0.45 - 2026-09-14

- **Localized the Overview tab's "Away"/"Weekend"/"Active" status
  words**, which had been hardcoded English regardless of the rest of
  the UI's language ever since the merged status card was added -
  period and condition names were already properly localized (or
  user-named), but these three fixed outcomes weren't. `_resolve_status_text`
  now returns a sentinel for each instead of the literal English word,
  since it has no notion of the viewer's language; sensor.py resolves
  the sentinel back to the original English text for the actual House/
  Floor/Room status sensors (their state should stay stable and
  language-independent), while the card translates it itself for the
  Overview tab, the same way it already does for period/condition names.

- **Fixed a real "helg" (weekend) misdetection that also broke
  buttons for part of the morning**: with `day_type_mode: sensor`
  pointed at a `binary_sensor.workday_sensor`-style entity (HA's own
  Workday integration convention: "on" = *is* a workday), the day-type
  resolver's default assumed polarity is the opposite - "on" = weekend
  - unless `day_type_sensor_inverted` is set. Every weekday read as
  "weekend", including in the main schedule's own "morning" period
  condition (which only matches weekday-time-after-06:00 OR weekend-
  time-after-07:00) - so for that first hour each weekday, *no* period
  matched at all, and a button press on a device with no matching
  period falls back to a bare on/off with no configured brightness -
  exactly what looked like "the buttons don't work" this morning. Fixed
  by setting `day_type_sensor_inverted: true` for this household's
  config (not a code change - the polarity option already existed for
  exactly this).

## 0.0.44 - 2026-09-13

- **Added a live countdown to the Overview tab for motion-triggered
  dim/off** ("Dims in 4:32" / "Turns off in 1:15" under a room), for any
  device currently counting down after motion stopped - the two-step
  dim-then-off sequence (off_delay, then optionally dim to
  warn_brightness and wait warn_minutes before actually turning off)
  already existed, but was invisible from the UI. `motion_off_timers`
  now stores each timer's target fire time and what it'll do when it
  fires (dim first, or go straight to off), exposed per room via
  `get_dashboard`; the card ticks the displayed countdown every second
  itself from that one absolute timestamp, no repeated fetching.

## 0.0.43 - 2026-09-13

- **Fixed those same custom icon-pack icons still showing blank on the
  Overview tab specifically** (a room tab opened directly showed its
  icon fine). The client-side resource load added just below isn't
  awaited before the card does its first render - deliberately, so the
  card doesn't sit blank waiting on it - but that means whatever gets
  drawn in that window (almost always the Overview tab, since it's the
  default) can render a "phu:..." room icon before its pack has
  finished loading, and nothing was re-rendering it afterwards. Now
  re-renders once the resource load resolves, so any icon that came out
  blank on that first pass gets picked up.

## 0.0.42 - 2026-09-13

- **Restored custom icon packs (e.g. "phu:...") resolving inside RoomFlow's
  own panel**, without reintroducing the race described below. The
  previous mirroring fix removed *all* resource loading from RoomFlow's
  panel, including the safe cases - some rooms/areas use a custom icon
  pack (`custom-brand-icons`, registering via `window.customIcons`, no
  `customElements.define()` at all) that never got a chance to load on
  RoomFlow's own standalone panel page, so those icons went blank.
  Reintroduced the same "load every registered Lovelace resource" idea,
  but from the card's own frontend JS instead of the backend: once per
  page load, when the card/panel first receives `hass`, it calls
  `lovelace/resources` and `import()`s each registered module URL
  client-side. This runs well after Home Assistant's own frontend
  bootstrap has already finished (panel modules are dynamically
  imported by the router itself, always after that point - unlike
  `add_extra_js_url`, which injects a `<script type="module">` that runs
  *concurrently* with bootstrap), so there's no race: a URL already
  loaded is just a module-cache hit, and importing one for the first
  time this late is exactly what a normal dashboard page already does
  safely for its own cards.

## 0.0.41 - 2026-09-13

- **Fixed RoomFlow breaking the entire Home Assistant frontend** (sidebar,
  every dashboard - not just RoomFlow's own panel) on installs with many
  custom Lovelace card resources. Since v0.0.29, RoomFlow mirrored every
  registered Lovelace resource into its own panel via
  `frontend.add_extra_js_url` (`extra_module_url`), so a custom icon pack
  would resolve inside RoomFlow's panel too, not just on a real
  dashboard. That mechanism races Home Assistant's own frontend
  bootstrap: `app.js` swaps `window.customElements` for a scoped registry
  shim while extra modules load concurrently, and whichever side loses
  throws `Failed to execute 'define' ... already been used with this
  registry` - which, unhandled, broke the *whole* frontend, not just the
  mirrored resource. Confirmed on a real install with ~35 HACS card
  resources: every single page load crashed with this active; disabling
  only RoomFlow (nothing else) took it from crashing 100% of the time to
  0%. Removed the mirroring entirely - a custom icon pack may no longer
  resolve inside RoomFlow's own panel specifically (the actual, narrower
  regression this was originally fixing), which is a real loss but a
  much smaller one than the whole app breaking. See
  https://github.com/aex351/home-assistant-neerslag-card/issues/58 for
  the same race independently reported in another integration, with the
  same conclusion: `extra_module_url` isn't safe for anything but the
  one script a panel actually needs.

## 0.0.37 - 2026-09-13

- **Merged the "House & floor status" card into "Current status"** -
  house status, then each floor's status immediately followed by that
  floor's own rooms, then any room with no floor assignment at the end -
  one hierarchy (house -> floor -> room) instead of two separate cards
  covering overlapping ground.

## 0.0.36 - 2026-09-13

- **The Overview tab now shows House/floor/room status directly**, not
  just in Developer Tools - a new "House & floor status" card (whole
  house, then each floor) plus each room's own status row now shows the
  same resolved text the House/Floor/Room status sensors compute
  (whichever condition is active, else Away/Weekend/the current period)
  instead of just the raw period name. Backed by a shared
  `_resolve_status_text` helper so the sensors and this summary can never
  disagree.

## 0.0.35 - 2026-09-13

- **House-wide and per-floor conditions, plus status sensors for both.**
  Previously only a room could define its own custom conditions (e.g.
  "Cleaning", "Cozy") - replicating the pre-RoomFlow house's
  room/floor/house scene cascade (a room's own scene, else its floor's,
  else the whole house's) meant manually wiring the same condition into
  every room on a floor or in the house. New "House & floors" tab: define
  a condition once for the whole house (`house_conditions`) or once per
  floor (`floor_conditions`, using HA's own floor registry - Settings ->
  Areas -> floor), and every room on that floor/in the house
  automatically inherits it - a room's own condition still wins over its
  floor's, which wins over the house's (same precedence order the old
  cascade used). Each device still gets its own per-period behavior for
  an inherited condition, same as for a room's own conditions, right in
  that device's period editor. Also added a "Status" sensor per floor and
  one whole-house "House status" sensor (alongside the existing per-room
  one) - each shows whichever condition is currently active at that
  level, or falls back to Away/Weekend/the current period, mirroring the
  old `hus_status`/`ov_status`/`uv_status` template sensors.

- **The Overview tab's device log is now grouped by floor** (using the
  same HA floor registry as above), instead of one flat chronological
  list mixing every room together - makes it far easier to scan what's
  been happening upstairs vs. downstairs. Falls back to the old flat list
  if this HA instance has no floors configured yet.

## 0.0.34 - 2026-09-13

- **Rooms can now be duplicated as a template.** Setting up several
  similar rooms (e.g. multiple bedrooms with the same period/device
  layout) previously meant rebuilding the whole structure - periods,
  devices, transitions, buttons, motion triggers - from scratch each
  time. A new "Duplicate" action on a room's header copies its full
  configuration (devices, per-period behaviors, overrides, transitions,
  motion control) into a new room under a chosen name. Everything wired
  to a specific piece of hardware - the area, each device's entity,
  every custom condition's helper entity, and any physical button
  binding (room-level or per-device) - is left for the new room to
  re-pick rather than silently sharing the source room's hardware, since
  keeping those would mean one physical button/light/helper controlling
  two rooms at once. A copied device shows an inline "pick which real
  entity this controls" prompt in place of its usual entity_id until
  assigned - assigning it keeps the cloned behaviors/schedule exactly as
  copied, only re-deriving type/brightness/color-temp support from the
  entity actually chosen (which may not match the source device's
  capabilities).

## 0.0.33 - 2026-09-13

- **Fixed a manual button press silently doing nothing when a device's
  "Day" period default was set to off** - found live on a room's ceiling
  light after a button appeared to fire correctly (logged as "ran") but
  never actually toggled the light during the day. The manual-on
  resolution path falls back to the period's own `default` behavior when
  no condition/away/weekend tier applies, and several devices had that
  `default` left at off for the Day period (inherited from a schedule
  design that intentionally kept the light off during the day) - so a
  button's "turn on" resolved right back to off. This is the same class
  of bug fixed earlier for the living room and entryway lights, found
  this time by a live debugging session on another button; fixed the
  same way (Day default set to on) for the affected devices found via a
  config-wide sweep, not just the one reported.

## 0.0.31 - 2026-09-13

- **A room-level button can now toggle a custom condition directly**
  (e.g. a "Mys"/scene helper), not just a device or the whole room. A
  house often has a physical button wired to flip a scene-style
  `input_boolean` rather than any one light - previously the only way to
  wire that up was a hand-written automation outside RoomFlow entirely.
  New room button action "Toggle a condition": pick which of the room's
  own custom conditions to flip, and RoomFlow calls
  `homeassistant.toggle` on that condition's own entity when the button
  fires.

## 0.0.30 - 2026-09-13

- **A motion sensor's own hold time can now be configured, so the
  turn-off timeout means what it says.** A real motion sensor typically
  keeps reporting "on" for a while after the room is actually empty (a
  hardware/firmware hold time that varies per sensor model) - RoomFlow's
  own off-timer only ever started counting from when the sensor's
  `binary_sensor` finally went "off", so the *actual* total time since
  someone left was always longer than the configured timeout by however
  long that sensor holds. Added a per-motion-trigger "hold time"
  (seconds) field in the Motion sensors tab - it's subtracted from every
  timeout that definition drives (the off-delay and, transitively, the
  warn-then-off sequence), so a configured "10 minutes" is 10 minutes
  from when the person actually left, not from whenever the specific
  sensor's own hold time happens to expire. Defaults to 0 (no change in
  behavior) for every existing definition until set.

## 0.0.29 - 2026-09-13

- **A device's own icon (e.g. from a custom icon pack like Custom Brand
  Icons) now renders correctly in RoomFlow's panel.** RoomFlow is a
  standalone page, not a Lovelace dashboard - so a custom icon
  namespace an entity's `icon` attribute points at (anything other than
  the built-in `mdi:` set) only ever resolved on the user's actual
  dashboards, where that icon pack's own resource script had already run
  once in the page. RoomFlow's own panel now best-effort mirrors every
  registered Lovelace module-type resource into itself at setup, so any
  icon pack (or other resource) that already works on a dashboard also
  works here - read from Home Assistant's own resource storage, not
  hardcoded to any specific pack.

- **The Overview tab now shows a room's motion sensor and humidity
  reading, not just its devices.** If any device in a room uses a
  motion_sensors definition, its motion trigger's live on/off state and
  its humidity threshold trigger's current reading (if either exists)
  now appear alongside the device icons in that room's status row -
  live-updating the same way the device icons already do, not just on a
  full re-render.

## 0.0.28 - 2026-09-13

- **A flaky BLE/mesh reconnect no longer fires a phantom button press.**
  An `event.*` button trigger (e.g. a Plejd device with an unstable
  connection) can cycle `unavailable` -> its own last cached press
  timestamp -> `unavailable` again purely from reconnecting - not a new
  physical press, but RoomFlow had no way to tell the difference and
  reacted to it as a real one. Since a `event` domain entity's state is
  always the ISO timestamp of when it last fired, a re-announced
  timestamp that's more than 10 seconds old, arriving right after the
  entity was `unavailable` a moment earlier, is now recognized as a stale
  reconnect echo and ignored (logged as `stale_reconnect` in the button
  activity log) rather than triggering the attached action. A genuine
  press always reports a fresh timestamp, so this doesn't affect real
  button presses at all - only ones whose own timestamp gives them away
  as old.

## 0.0.27 - 2026-09-12

- **A genuine motion pulse now re-lights a motion_on device even when a
  sticky secondary trigger already had the room "active".** A motion
  definition can combine several triggers with OR (e.g. motion OR a
  humidity threshold, so a bathroom light stays on through a shower even
  once someone stops moving) - but only the definition's own
  inactive-to-active edge used to cause anything to re-apply. If a
  secondary trigger stayed satisfied for a long time (humidity lingering
  above its threshold for tens of minutes after a shower), the combined
  flag never went back to false, so a later, real motion pulse - someone
  actually walking back in - looked like "nothing changed" and did
  nothing, even though the light itself had gone off in the meantime for
  an unrelated reason. RoomFlow now also recognizes an actual motion-type
  trigger transitioning to "on" while the definition was already active,
  and re-applies the on-behavior to any motion_on device that's currently
  off - independent of whether the combined flag itself flipped. Threshold
  triggers (humidity, etc.) don't gain this behavior on their own; only a
  real motion-type trigger's own on-transition does.

## 0.0.26 - 2026-09-12

- **Device commands are now sent blocking, so a real failure is no longer
  logged as a success.** Every light/switch service call RoomFlow makes
  (`_apply_behavior`, toggle/off/dim button actions, motion off, the
  motion dim-warning) previously used Home Assistant's default
  fire-and-forget dispatch: the call returned as soon as it was handed
  off, before the target integration actually executed it. If the device
  then failed (unavailable, a flaky Zigbee/mesh link, a timeout) that
  failure surfaced only as a separate, disconnected error in Home
  Assistant's own log - RoomFlow's own try/except never saw it, so it
  still wrote a normal success entry to the device log. Every one of
  those calls (except the 50ms hold-to-dim ramp tick, deliberately left
  fire-and-forget so a laggy device can't back up the ramp, and which
  never wrote a device-log entry anyway) now passes `blocking=True`, so a
  genuine execution failure raises where the existing error handling
  already expected it - correctly skipping the device-log entry and
  logging a warning instead. No behavior change when devices are healthy;
  the device log now only claims a light actually did something when it
  did.

## 0.0.25 - 2026-09-11

- **Motion-restore events now log as their own source instead of
  reusing `motion_on`.** A device configured with motion off but not
  motion on (e.g. turned on by a button, then left to motion purely to
  dim-and-turn-off after inactivity) could have its restore-on-return
  event - motion coming back while its off-timer/dim-warning was still
  counting down - show up in the device log as `source: motion_on`,
  which looked like motion was turning the device on from cold despite
  motion_on being disabled. That path now logs as `motion_restored`,
  keeping it clearly distinct from a genuine motion_on activation. No
  behavior change, log clarity only.

## 0.0.24 - 2026-09-11

- **A manual "turn on" button press is no longer blocked by an
  off-resolving condition or away override.** Previously, if a room
  condition (e.g. a "Natt" override tied to a global night switch) or the
  away override was active and configured to turn a device off, pressing
  its button to turn it back *on* kept resolving to that same "off"
  value for as long as the condition/away state stayed active - not just
  at the moment it started. A manual on now only honours a condition/away
  tier that itself wants "on"; an off-resolving one is skipped in favour
  of the next tier, ultimately the period's own default - so a device can
  force off automatically the moment a condition activates while still
  staying fully button-controllable afterward, on the period's configured
  brightness (set a period's default to a real "on" value, e.g. a dim
  night brightness, to control exactly what a press turns it on to during
  that period).

## 0.0.22 - 2026-09-11

- **Continuous hold-to-dim button action.** A device's Buttons section can
  now attach a trigger to "Hold to dim" - the light ramps brightness
  smoothly for as long as the button is held, alternating direction each
  time (down from above ~80%, up from below ~20%, otherwise the opposite
  of last time), the same wall-switch pattern several rooms previously
  needed a hand-written automation outside RoomFlow for. Works off any
  entity that reports a live press/release-style signal - an `event.*`
  entity (Plejd, Zigbee2MQTT/ZHA) via its state/`event_type`, or a plain
  `binary_sensor.*` (e.g. a Shelly channel's own `*_input` sensor, "on"
  for exactly as long as the button is physically held) via its on/off
  state. A raw device-event trigger (the Shelly gen1 "Device event"
  option) can't drive this - a completed `shelly.click` event carries no
  "still holding" signal, only a classification after release - point a
  hold trigger at the channel's own input `binary_sensor` instead. Doesn't
  actually start ramping until held past the same threshold used for
  timed short/long press detection, so a plain short click - which also
  briefly reports the same "on"/"press" signal - never nudges the
  brightness, even when a separate toggle trigger shares the same
  physical button/input.

## 0.0.21 - 2026-09-11

- **A motion-controlled device left to dim-and-turn-off after motion
  stops now correctly restores to full brightness if motion comes back
  mid-countdown.** Previously this only worked for devices motion itself
  also turns *on* (`motion_on` enabled) - a device meant to be turned on
  some other way (typically a bound button) and left purely to motion for
  the dim-warning/off/restore sequence (`motion_on` off, `motion_off` on)
  had no way to interrupt its own countdown: if someone was still there
  when it dimmed as a warning, it kept counting down to off regardless.
  Fixes the classic bathroom/toilet pattern of "button turns the light
  on, motion governs when it dims and turns back off."

## 0.0.20 - 2026-09-10

- **Genuine short vs. long press for press/release-only button entities
  (e.g. Plejd).** Hardware whose `event.*` entity only ever reports a
  plain `press`/`release` pair, with no click-duration classification of
  its own (confirmed with Plejd buttons via `thomasloven/hass-plejd` -
  see `BUTTON_PROFILES.md`), can now use two new click types, "Short
  press (timed)" / "Long press (timed)", which RoomFlow resolves itself
  by timing the gap between the entity's `press` and its matching
  `release` (500ms threshold by default, or a custom threshold in
  milliseconds set per trigger). Bind two triggers to the same entity,
  one of each type, to get distinct short-press and long-press actions
  from a single physical button.

## 0.0.19 - 2026-07-31

- **Physical buttons can now bind directly to a raw device event, not
  just an entity - Shelly (gen1) built in.** Some button hardware (e.g.
  Shelly gen1 relays/inputs) fires a raw Home Assistant event
  (`shelly.click`) with no backing entity at all, so it previously
  couldn't be bound without hand-writing an external template-sensor
  package to bridge it into something RoomFlow could see. The Buttons
  tab's "Add button trigger" form now offers a "Device event" option
  alongside "Entity": pick a built-in device profile (Shelly gen1 to
  start), enter its device ID/channel (found via Developer Tools →
  Events), and RoomFlow listens for and matches the raw event itself -
  same click-type (single/double/long) support as an entity-based
  trigger. Every button trigger can also be copied (as a small JSON
  snippet) and pasted into another RoomFlow install, so a working
  Shelly/Zigbee button setup can be shared with someone who has the same
  hardware. See `BUTTON_PROFILES.md` for the Shelly gen1 profile details
  and a community "tested against" hardware list, and for how to add a
  new device profile.

- **Button presses are now logged.** The Buttons tab has a new "Button
  activity" log showing every recognized press of a bound button,
  whether or not it ended up attached to anything - so a press that
  doesn't do what's expected is answerable from the card itself ("is
  Home Assistant even seeing this?") instead of only from server logs.

- **Fixed: the card could keep running a stale cached copy of itself
  after an update.** The card's JS module URL now includes a
  `?v=<version>` query string that changes on every release, so the
  browser's own module cache can't silently keep serving an old version
  against a newer backend until a hard refresh.

- **Fixed: a failed config save could fail silently.** If the
  `roomflow/save_config` websocket call was rejected (backend exception,
  connection dropped mid-request), the change stayed only in the card's
  in-memory state with no indication anything went wrong until the next
  reload quietly dropped it - now logged to the browser console.

- **Button-driven "on" now applies the device's real per-period
  brightness/color, and devices can be bound to dim up/down.** Pressing a
  toggle/on button used to call a bare `light.turn_on`/`switch.turn_on`
  with no brightness or color - the light just came back at whatever it
  last had, ignoring RoomFlow's configured Default/Weekend/Away/condition
  value for the current period, even though motion-driven "on" already
  resolved this correctly. Fixed by resolving the same behavior a manual
  press should apply (still working for "button" control-mode devices,
  which schedule/motion ticks deliberately leave alone - a manual press
  is the only trigger those ever get). "Off" is unchanged - a bare
  turn off. Also new: a device's Buttons section can bind a trigger to
  "Dim up"/"Dim down" (light devices only), stepping brightness by 10% per
  press.

## 0.0.18 - 2026-07-31

- **Fixed: adding a button trigger did nothing.** The new shared
  `button_triggers` catalog was never initialized to an empty list for
  existing configs (unlike `motion_sensors`/`rooms`/`buttons`), so both
  adding a fresh trigger and migrating old button bindings crashed with a
  silent JS error - "Add" in the Buttons tab just did nothing, and configs
  with existing bindings could fail to load at all.

## 0.0.17 - 2026-07-30

- **Buttons are now a shared trigger library, like motion sensors, with
  click-type support.** The Buttons tab is now a catalog of reusable
  button triggers (entity + optional click type: single/double/long
  press) instead of a flat list bundling entity, room, target device and
  action together. Each device gets its own small "Buttons" section
  (attach a trigger → toggle/turn off just that device) and each room
  gets a "Room buttons" section (whole-room toggle/off, or run
  schedule/force a period) - so the same physical button can drive more
  than one attachment, and a Zigbee/Shelly button's single vs. long-press
  can trigger different things. Existing button bindings migrate
  automatically with no behavior change.

## 0.0.16 - 2026-07-30

- **Motion sensors are now a shared, named library instead of a
  per-room setting.** A new "Motion sensors" tab lets you build named,
  reusable motion-sensor definitions (sensors, timeout, dim-warning)
  once. Each device's control mode now picks *which* definition it
  subscribes to, per period - not a room-wide switch, so two devices in
  the same room can react to two different sensors, and two rooms can
  share one. Existing per-room motion setups migrate automatically into
  their own definition with no behavior change.

## 0.0.15 - 2026-07-30

- **Button bindings can target one specific device, not just the whole
  room.** `toggle`/`off` button actions used to always act on every
  device in the room together (`toggle` even picked on-vs-off by majority
  vote) - there was no way to bind two physical switch channels in the
  same room to two different lights. Adding a button now lets you pick a
  device from the chosen room, or leave it as "Whole room" for the
  existing behavior.

## 0.0.14 - 2026-07-30

- **Ambient re-applies no longer fight manual changes.** Every routine
  recompute (a tracked sensor changing, a time boundary, or - if any
  period uses a sun condition - a 1-minute poll) used to re-issue the
  exact same `light.turn_on`/`turn_off` call and log entry for every
  schedule-controlled device, even when nothing had changed, which meant
  manually turning off a light that's "on" per schedule got undone again
  within a minute. RoomFlow now remembers the target it last set per
  device and skips a re-apply whenever the schedule's own target hasn't
  moved since - so a manual change (app, voice, physical button) sticks
  until the schedule's target actually changes (new period, condition,
  weekend/away state), not on every ambient tick in between. Explicit
  triggers (Test now, bound buttons' apply_now/force_period) are
  unaffected and still force a re-apply as before.

## 0.0.11 - 2026-07-29

- **Per-period control mode (schedule / motion sensor / button-manual),
  replacing the old "let the schedule control this period" checkbox.**
  Each device/period now picks explicitly how it's controlled: by the
  schedule, by this room's motion trigger (with independent "turns on
  with motion" / "turns off with motion" toggles, so a device can react
  to only one), or left alone for button/manual control only - so a
  device can be schedule-driven during the day and motion-driven at
  night, per period, instead of one all-or-nothing device-wide motion
  flag. Existing configs migrate automatically with no behavior change.

- **Device-wide default away behavior**, shown next to the period tabs
  and applying to every period while away, unless that period has its
  own away override enabled (existing per-period away setting still
  takes priority when set) - instead of having to configure away
  behavior period by period from scratch.

- The device header icon now shows the entity's own registered icon
  (falling back to the generic lightbulb/plug icon only if it has none).

## 0.0.10 - 2026-07-29

- **Multiple independent schedules, so a room (e.g. outdoor lighting) can
  follow its own periods instead of the shared indoor one.** Periods used
  to be one single global list shared by every room. Settings -> Schedules
  now lets you create as many named schedules as you want, each with its
  own independent, priority-ordered periods list (built with the same
  condition-group editor as before). Every room picks which schedule
  governs it when it's added (defaulting to the existing "Main" schedule,
  auto-created from your current periods, so nothing changes for existing
  rooms). Each schedule's periods also get their own default-transition
  timing and their own "current period"/per-period on-off sensors, grouped
  under a device named after the schedule so two schedules can both have a
  period called e.g. "morning" without colliding.

## 0.0.9 - 2026-07-28

- **Periods are now built from a condition list instead of 5 fixed source
  rows.** Each period previously always showed all 5 source types
  (schedule/sun/illuminance/boolean/sensor) at once, each with its own
  enable toggle, plus a hidden weekend-override sub-row and an "extra AND
  condition" sub-row. That's replaced by an explicit condition-list
  builder: pick a condition type (time, sun position, numeric sensor,
  sensor state, weekday/weekend, home/away) from a list to add it, group
  conditions with AND within a group and OR between groups, and use
  before/after (time/sun) or above/below/equals (numeric) or is/is not
  (state) operators - plus new earliest/latest clamps on sun conditions
  (the old "never before" floor now also has a ceiling). The backend
  resolution algorithm is simplified to match: the first period (priority
  order) with a true condition group wins, replacing the old special-cased
  clock-boundary race. Existing saved periods migrate automatically to the
  new shape with equivalent behavior.

- **Fixed: `ha-switch`/`ha-textfield` fields could end up unreadable/
  uneditable (v0.0.7).** Unlike `ha-icon`, which is always part of Home
  Assistant's core frontend bundle, `ha-textfield`/`ha-switch` are only
  loaded by more specialized panels (settings dialogs, config flows) and
  aren't guaranteed to be registered as custom elements yet just because
  the frontend is running - depends on what else was open in that browser
  session. An unregistered custom element silently renders as an empty,
  non-interactive box instead of erroring. Every checkbox and text/number
  field now checks `customElements.get(...)` first and falls back to a
  plain `<input>` when the native component isn't actually available, so
  it always works either way.

## 0.0.7 - 2026-07-28

- **Fixed: "Test now" (room and all-rooms) lost its icon after the first
  click.** The button's transient "Applying…"/"Done!" text was set via
  `textContent`, which wiped out the icon element inside it instead of
  just swapping the visible label. Now saves/restores `innerHTML` so the
  icon survives.

## 0.0.6 - 2026-07-28

- **Visual redesign of the card.** Icons throughout (device type, period,
  Default/Weekend/Away/condition variant, source type, and every action
  button), a shared stylesheet replacing most of the scattered inline
  styles, colored accent borders per behavior variant so
  Default/Weekend/Away/condition boxes are easier to tell apart at a
  glance, and device cards are now collapsible (click the header to
  expand/collapse, open by default) with a live on/off status badge
  instead of plain text. Purely visual - no config shape or behavior
  changes.

## 0.0.5 - 2026-07-28

- **Fixed: a room's period tabs didn't work.** They shared the same
  `data-room-tab` attribute as the unrelated room-switcher tabs (Living
  Room/Kitchen/+ Room/etc.), so clicking a period tab was silently
  swallowed by the room-switcher's click handler instead. Renamed to
  `data-room-period-tab` to fix it.

- **Room-level period overview tabs.** Each room now has its own row of
  period tabs (Morning/Day/Afternoon/Evening/Night) above its device list.
  Clicking one switches every device in the room to that period at once, so
  you can compare what all of a room's devices are set to do for a given
  period side by side, instead of opening each device and clicking through
  its own tabs individually. Devices can still be flipped to a different
  period on their own afterward for a closer look at just that one.

## 0.0.4 - 2026-07-28

- **The card and the config flow are now fully multi-language**, matching
  the README's 7 languages (sv/no/da/fi/de/fr/nl) plus English. The card
  (`www/roomflow-card.js`) picks its language from Home Assistant's own
  `hass.language`, via an in-file string table (`STRINGS`/`_t()`) with
  English fallback for any missing key — no build step, no external
  translation files. The config flow's confirmation step
  (`custom_components/roomflow/translations/`) is translated the same way.
  Room/device/period/condition names you type in yourself are left alone —
  only the card's own labels, buttons, and help text are translated.

## 0.0.2 - 2026-07-28

- **Schedule/sun period sources can have a different time on weekends.**
  Once a Weekday/weekend source is configured, a schedule-sourced period
  can optionally set a separate start time for weekend days, and a
  sun-sourced period can optionally set a separate solar event/offset —
  without needing a whole separate period just for weekends.

## 0.0.1 - 2026-07-28

- **The card now lives inside the integration itself**
  (`custom_components/roomflow/www/roomflow-card.js`) instead of a separate
  top-level `www/` folder. Installing (HACS or manual) is now a single
  folder copy — RoomFlow serves the card itself and auto-registers it as a
  Lovelace resource, so the old manual `config/www` copy and **Settings →
  Dashboards → Resources** steps are no longer needed. Requires Home
  Assistant 2024.7.0+ (bumped from 2024.1.0) for the static-path
  registration API this relies on

- **Time-of-day periods are now a user-editable, priority-ordered list.**
  Morning/day/afternoon/evening/night are no longer fixed — add, remove,
  rename, and reorder periods freely from the card's Settings tab. Each
  period can combine any of 5 sources at once (schedule, sun position,
  illuminance/lux sensor, an existing boolean, an existing sensor) instead
  of one source config shared across all periods — a period is active if
  ANY of its enabled sources currently resolves true (OR logic, same
  pattern as a room's motion triggers). Which period is "current" is
  resolved by priority order: the first period in the list that's active
  wins — the same model already used for per-room custom conditions.
  Existing installs migrate automatically: the 5 built-in periods keep
  their original ids, so no device behavior data or entity IDs change on
  upgrade

- **Opt a device out of the schedule for specific periods.** The "Default"
  behavior per device/period now has its own on/off toggle, just like
  weekend/away already did — uncheck it for a period to leave that device
  completely alone then (e.g. button/manual-only during the day), while
  away/weekend/room-condition overrides for that same period still apply
  normally when active. Fixed the `websocket_api.py` area lookup for the
  card's room-add flow along the way: most entities get their area from the
  *device* they belong to, not the entity itself, so devices in an area
  weren't being detected before

- **Advanced per-device motion control.** Motion/threshold triggers are still
  room-level (OR-combined), but which *devices* react and their own
  off-delay are now per-device instead of one shared room timeout. Optional
  dim-to-a-low-brightness warning stage before turning off (motion during
  the warning restores full brightness instead). A physical button
  (`toggle`/`off`) now locks a device out of motion control until the next
  fresh motion cycle (inactive→active), so a manual press doesn't get
  immediately fought by ongoing motion

- **Per-room custom conditions.** Each room can now define its own ordered
  list of conditions (name + entity + expected state, e.g. `binary_sensor.
  daughter_home` is `on`), checked in priority order above away/weekend/
  default. Each condition gets its own morning/day/afternoon/evening/night
  behavior per device, exactly like the built-in weekend/away overrides —
  useful for behavior tied to something specific to that room rather than
  the whole house's day-type/home-away state

- Weekday/weekend "existing sensor" mode now also accepts a plain on/off
  `binary_sensor` (previously only text values like "weekend"/"helg" were
  recognized) — pick which polarity "on" means (weekday or weekend) per sensor

- **All settings moved from the config flow into the card's Settings tab.**
  "Add integration" is now a single confirmation with nothing to fill in;
  time-of-day sources, weekday/weekend, home/away, and the RoomFlow device's
  name/area are all configured from the card instead, the same way
  rooms/devices/buttons/motion already are — and every change applies
  instantly, with no integration reload. Existing installs are migrated
  automatically (one-time, on first load after upgrading): whatever was set
  via the old config flow keeps working unchanged. The old "Configure"
  options flow no longer exists, since there's nothing left for it to edit

- Time-of-day, weekday/weekend, and home/away can each independently be
  sourced from an existing sensor (as before) **or** built by RoomFlow itself
  with no external entity: a clock-time schedule per period, a weekday
  checklist, or a list of `person.*` entities — mix and match freely across
  the three

- Time-of-day sources are combinable: pick any subset of existing sensor,
  existing per-period booleans (`binary_sensor`/`input_boolean`), illuminance
  (lux) sensor, sun position (solar event + offset per period), and clock
  schedule — RoomFlow tries them in that fixed order and uses whichever
  resolves first, as a fallback chain. Every source is optional; only
  picking at least one is required

- New per-period `binary_sensor` output entities (morning/day/afternoon/
  evening/night) — "on" exactly when that period is the currently resolved
  one, regardless of which source(s) determined it

- New sensor entities: current period, day type, and home state — real HA
  entities usable in your own automations

- Diagnostics support (Settings → Devices & services → RoomFlow → Download
  diagnostics)

## 0.1.0

Initial release.

- Time-of-day scheduling (5 configurable periods) per room, per light/outlet
- Optional weekend and away overrides per device/period (precedence: away > weekend > default)
- Per-device and global default transition times
- Physical button bindings: toggle, turn off, run now, or force a specific period
- Motion control per room with multiple OR-combined triggers (motion sensors
  and/or numeric threshold sensors, e.g. humidity)
- Auto-registered sidebar page, plus a reusable custom Lovelace card
- Live device status and per-room/all "test now" buttons
