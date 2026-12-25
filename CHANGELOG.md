# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.10.0] — Unreleased

### Added

- **Buttons in the settings** for testing the iRobot login, refreshing rooms
  and saving captured rooms, instead of switches you turn on and confirm. The
  login test uses what is typed in, before you save it, and shows the result.
- Passwords are hidden in the settings.

### Fixed

- **A robot stayed offline after the router gave it a new address.** The
  address found by discovery was saved to the config and then treated as set
  by hand. The plugin now always uses the address the robot itself announces,
  at startup and while reconnecting. An address you set is still used when the
  robot can't be discovered, e.g. on another subnet.
- The reason a mop clean can't start (pad or tank missing) never reached
  controllers.
- Values Matter rejects are logged instead of being lost.

## [1.9.0] — 2026-12-25

### Added

- **Dock activity.** Emptying the dust bin, washing the mop pad and refilling
  the water tank are reported as Matter's `EmptyingDustBin`, `CleaningMop`
  and `FillingWaterTank` states.
- **Dock alerts**: bag missing, bag full, clogged, not sealing, not
  responding, no power. Bag problems use Matter's standard dust bin errors;
  the others have no standard equivalent, so they are manufacturer-specific
  errors with a text label. They are raised only when
  no clean is running, because Matter requires the Error state with any error.
  The plugin asks the dock when it connects, after a clean, every 15 minutes
  while idle and every minute while something is wrong, because the dock
  doesn't say when its bag is removed or replaced.
- **Faster reconnect.** A robot that comes back online is picked up within
  about a minute instead of up to ten.
- **Room tracking that follows the robot.** The current room now changes when
  the robot drives to the next one, using the travelling/cleaning signal it
  reports locally, instead of every 10 minutes. Trips to the dock, pauses and
  repositioning within a room don't count. While it drives, no room is shown
  as current. Robots without the signal use iRobot's time estimate for each
  room.
- **Choose what the clean modes do**: `vacuumPasses` for Vacuum mode, and
  `mopWetness` / `deepMopWetness` for Braava mops. Matter has no controls for
  these, so they are plugin settings; apps just pick the mode. Suggested by
  @Calyra in [#3](https://github.com/Rashed97/matterbridge-roomba/issues/3).
- `verboseState` logs the dock's status and whether the robot is travelling.

### Fixed

- **An unreachable robot was shown as cleaning.** Starting a clean always
  reported success, so an offline robot could show as cleaning for days. The
  command now fails with the reason and the mode doesn't change.
- **Rooms stuck on "Preparing"** in Apple Home for cleans started from the
  iRobot app or its schedule. The plugin now shows that clean's rooms, also
  when it (re)starts mid-clean. Whole-home cleans don't report rooms.
- **The clean mode shown after a restart wasn't applied** until someone picked
  one again, so the robot used whatever settings it last had. Reported by
  @Calyra in [#3](https://github.com/Rashed97/matterbridge-roomba/issues/3).
- **False "dust bin full"** for a few seconds while a self-emptying dock
  empties the bin.
- **Running and Error could contradict each other** when the bin filled up
  mid-clean. It is now reported once the robot stops.
- Error 43 is reported as Stuck (iRobot: "move to a new area"), not as a
  docking failure. Error 36 (bin still full after emptying) has its own error.
- `phase=run` without a clean (picked up, or a dock rinsing itself) is no
  longer shown as Running.

## [1.8.1] — 2026-12-22

Fixes for the issues and pull requests reported on GitHub. Thanks to
@Calyra, @m-ruhl and @EzraBrooks.

### Fixed

- **Braava mops failed to load on Matterbridge 3.11+**
  ([#3](https://github.com/Rashed97/matterbridge-roomba/issues/3)). Matter
  requires at least two clean modes and matter.js 0.18 enforces it; mop-only
  robots offered one. They now have a second, `Deep Mop`, which overlaps
  passes more (`rankOverlap` 85). The same failure hit vacuums without pass
  or suction settings and any robot offline at startup; those now offer
  `Quick` as well.
- **Mop modes on j7/j8/j9 robots without a mop**
  ([#1](https://github.com/Rashed97/matterbridge-roomba/issues/1)). Every one
  was treated as a Combo. They now count as Combo only if they report a water
  tank or mop pad. i1–i4 no longer offer mopping either.
- **Combo "Vacuum & Mop" couldn't be selected in Apple Home**
  ([#7](https://github.com/Rashed97/matterbridge-roomba/pull/7) by
  @EzraBrooks). The mode is no longer tagged as vacuum-then-mop.
- **Ending a clean left the robot on the floor** (from
  [#6](https://github.com/Rashed97/matterbridge-roomba/pull/6) by
  @EzraBrooks). Switching the run mode to Idle now sends the robot home, like
  "Send to Dock", instead of halting it. This applies to all robots. A stuck
  robot just has its clean ended.
- **Shown as Stopped while the dock empties the bin**, and slow updates while
  paused (from [#5](https://github.com/Rashed97/matterbridge-roomba/pull/5) by
  @EzraBrooks).
- **"Charging, resume cleaning later" after Send to Dock.** The robot keeps
  the clean open for up to half a minute after docking. Controllers are now
  told it's over as soon as the robot is on the dock.
- **A clean resumed after Send to Dock was ended at its next recharge** when
  it was resumed from the robot's button or the iRobot app.
- **Unfinished rooms marked Completed.** Sending the robot home early now
  marks the current and remaining rooms as Skipped.

### Added

- `robotType` device option to override which clean modes are offered.

## [1.8.0] — 2026-12-19

Room setup overhaul: rooms come from the iRobot app with their real names,
stay in sync, and every room edit applies without a restart.

### Added

- **Cloud room sync.** With `cloud.email` / `cloud.password` set, the plugin
  reads each robot's maps from the iRobot cloud at startup
  (`GET /v1/<blid>/pmaps`, AWS SigV4-signed with the session credentials
  from `/v2/login`) and fills in `rooms[]` / `maps[]` with the names, floors
  and room types from the iRobot app — no cleaning rooms one by one. Zones
  come through too. New top-level `cloudRoomSync` (default on) turns it off.
- **Your edits survive syncs.** Each room and map records the name the
  iRobot app uses (`cloudName`, read-only in the UI). A name you changed in
  the plugin is kept; a rename made in the iRobot app flows through. Room
  type, floor and hidden state are always kept, and area ids are stable.
  Rooms deleted in the iRobot app are removed (logged); hand-made rooms
  without a `regionId` are left alone. Old placeholder names
  (`Room 3 (rename me)`) are replaced by the real name on the first sync.
- **Map-change detection.** The plugin re-syncs when the robot runs a clean
  on a map version or map it hasn't seen (e.g. after splitting or merging
  rooms in the iRobot app), when the robot rejects a room clean with error
  224 (stale map), or on demand with the new one-shot **Refresh rooms from
  iRobot app now** (`refreshCloudRooms`). Automatic re-syncs are rate-limited
  to one per robot per 10 minutes.
- **Live room updates.** Renaming, retyping or hiding a room in the config
  UI, a cloud re-sync, and "Save rooms captured from cleans" all push the
  new room list to Matter controllers immediately (one atomic ServiceArea
  update). During a clean the update waits for the clean to finish. If the
  live update is refused, a snackbar asks for a restart.
- **Hide rooms.** New per-room `enabled` (**Show in Home apps**). Hidden
  rooms stay in the config — so a sync doesn't bring them back — but are
  not offered to controllers. All hidden → the single "Everywhere" area.
- **Room type dropdown** in the config UI, with readable labels. Types are
  filled in from the iRobot app's room type (`living_room`, `dining_room`,
  …) or guessed from the room name ("Master Bath" → Primary bathroom).
  Older spellings (`Living`, `RecRoom`) are rewritten to the canonical
  value at startup; unknown values (and `null`) are cleared with a warning.

### Changed

- **Local room capture (no iRobot account) is easier to name.** Captures
  are kept across restarts (plugin storage), and placeholders say how to
  identify the room: `Room 3 (cleaned alone Dec 19 14:02)` for a room that
  was the only one in a clean, `Room 4 (first seen …, with other rooms)`
  otherwise. Re-saving updates placeholders but never renames a room you
  named, and never drops configured rooms that weren't re-captured. The
  button is now labelled **Save rooms captured from cleans**.
- Generated room fields (`areaId`, `regionId`, `regionType`, `cloudName`,
  `source`) and map ids are read-only in the config UI.
- The iRobot cloud login is reused for the whole run (re-login on expiry).
  A login that fails on credentials or a captcha is not retried until the
  credentials change, so a wrong password can't lock the account.
- `discoverRooms` logging now prints a one-line summary of captured regions
  instead of a JSON block to paste.

### Fixed

- **Robot-started maps no longer flood the room list.** The cloud also
  returns maps from unfinished or abandoned mapping runs that were never
  saved in the iRobot app (no `user_pmapv_id`, no name). They're skipped
  (and logged) — their rooms can't be cleaned by id anyway. Seen on a j8
  with one real map and three such leftovers.
- **Rooms from an unsaved robot map update are left out.** The cloud's
  room summary comes from the robot's latest map version, but room cleans
  are sent with the version saved in the iRobot app. When the robot has
  updated the map on its own (e.g. a phantom 17 m strip from a mapping
  glitch) the extra regions appeared as rooms that couldn't be cleaned —
  the robot drove off and came straight back. The plugin now reads the saved
  version's room list (`/versions/<user_pmapv_id>/umf`) when the two
  versions differ and logs the areas it left out.
- **Error 1010** (j-series: can't find or reach the dock) now maps to
  Matter's `FailedToFindChargingDock` instead of the generic
  `UnableToCompleteOperation`.
- **Unhandled `ECONNRESET` on shutdown.** Disconnecting removed every
  listener on the MQTT client, including dorita980's own error swallower, so
  the robot's socket reset after disconnect surfaced as an unhandled
  exception in matterbridge.
- Two rooms on different floors with the same region id, or a room and a
  zone with the same id, no longer collide on one Matter area id.
- Duplicate room or map names no longer make matter.js reject the room
  list (duplicates get a ` (2)` suffix in the controller).

## [1.7.3] — 2026-10-13

"Send to dock" and mission-lifecycle fixes, from a day of live runs on a j5+.

### Fixed

- **"Send to dock" halted the robot in place.** Apple Home sends Pause, then
  GoHome. Our handler sent `stop()` before `dock()` (added in v1.1.1 to
  pre-empt a resume-at-dock loop) — but `stop()` *cancels* the mission, and
  the firmware only honours `dock` against a paused mission, so the dock
  command was ignored and the robot sat where it was (`cycle=none
  phase=stop`, never `hmUsrDock`). The handler now pauses if needed, waits
  for the robot to confirm the pause, then docks — and guards against the
  resume loop by sending `stop()` only once the robot reports it has
  reached the dock with the mission still paused. If the robot is already
  on the dock with a mission in progress, it just ends the mission.
- **Mission "completed" mid-mission.** The lifecycle was keyed on
  `running` → `!running`, which also happens on every pause and every trip
  home — a Skip in the iRobot app (`phase=hmMidMsn`) or the final return
  (`hmPostMsn`) fired `OperationCompletion`, pushed `SeekingCharger`, and
  flipped `RvcRunMode` to Idle while the robot was still working (two
  completion events per mission, with split durations). Mission state is now
  keyed on the robot's own mission signal, `cleanMissionStatus.cycle`
  (`clean` → `none`): RunMode stays `Cleaning` through pauses, recharges
  and the return home; OperationalState carries the phase; completion fires
  exactly once, when the mission actually ends.
- **Idle on the floor reported as "Docked".** `cycle=none phase=stop` (a
  cancelled mission, or the robot stopped via its button) fell through to
  `Docked`. It is now `Stopped`. On the dock with a mission still in
  progress (just started, or recharging mid-mission) is `Charging`, and
  bin-full only becomes an Error once the robot has settled on the dock.
- **Stale rooms shown for button-started missions.** A mission started from
  the robot's button or the iRobot app kept displaying the previous
  Matter-initiated mission's `currentArea` / per-area progress. Externally
  started missions now clear them.
- **Controller-side writes raced our dedupe cache.** matterbridge's
  RvcOperationalState server writes `operationalState` / `currentMode`
  itself right after the pause / resume / goHome handlers (Paused+Idle,
  Running+Cleaning, Docked+Idle). The plugin's last-pushed cache is now
  invalidated in those handlers so the robot's real state re-asserts on the
  next update instead of being deduped away.
- `updateMatterState` failures were logged at debug (i.e. invisible). They
  now log at warn, once per distinct message.
- **Stale "Fully operational" text inside error events.** matter.js patches
  struct attributes rather than replacing them, so writing
  `{ errorStateId: DustBinFull }` kept matterbridge's seeded
  `errorStateDetails: 'Fully operational'` — and the `OperationalError`
  event for a full bin read "Dust bin full / Fully operational".
  `errorCodeToMatterError` now returns the optional text fields as explicit
  `undefined`, which a matter.js patch treats as delete.

### Added

- `test/stateMapping.test.ts` — phase/cycle → OperationalState / RunMode
  table and the error-code mapping, including the regressions above.

## [1.7.2] — 2026-06-02

Room-discovery workflow overhaul. Fixes the "toggles revert / Save does
nothing" quirks reported against the matterbridge 3.9.x config lifecycle,
and removes every unnecessary restart from the room-onboarding flow.

### Fixed

- **Config mutations could silently revert across restarts.** The platform
  captured its own `config` alias at construction time, but matterbridge's
  frontend Confirm flow *replaces* `platform.config` with a fresh object on
  every save, and matterbridge re-writes `platform.config` to disk after
  every plugin start. Once the two references diverged, our mutations
  (saved rooms, one-shot toggle resets) landed on the object matterbridge
  no longer persisted — and the post-start write-back clobbered them.
  The platform now always operates through matterbridge's live reference
  (getter over `this.config`), so there is exactly one config object.
- **"Save discovered rooms to config" did nothing for cloud-auto-added
  robots.** Robots added automatically from cloud credentials lived only in
  a local array inside `onStart` — the persistent `devices` list stayed
  empty, so the save action warned "no devices configured" (visible only in
  the log) and returned. `onStart` now persists the effective device list
  (auto-added robots included, `_resolvedFromCloud` marker stripped), and
  the save action additionally synthesizes an entry from the live
  connection if one is still missing.
- **One-shot toggles pending at startup were never processed.** The
  frontend flags every config save "restart required", so users routinely
  restarted right after flipping "Save discovered rooms" — and the pending
  `applyDiscoveredRooms: true` sat in the config unprocessed forever.
  One-shot actions now run from BOTH `onConfigChanged` (live saves) and
  the end of `onConfigure` (pending at startup).

### Changed

- **Room capture no longer involves restarts.** Capture was always passive
  (the `discoverRooms` flag only gates logging) — the flow and docs now
  reflect that: clean rooms from the iRobot app → click Save → rename →
  one final restart to expose the rooms to Matter. The `discoverRooms`
  logging toggle itself now takes effect immediately on Confirm (listeners
  check the live config at event time instead of being attached only when
  the flag was set at startup).
- **One-shot actions now give frontend feedback.** "Save discovered rooms"
  and failure cases push a snackbar to the matterbridge UI (success / "no
  rooms captured yet — run a room clean first" / error) instead of logging
  only, so the button no longer appears to do nothing.
- Schema descriptions for `discoverRooms` / `applyDiscoveredRooms` and
  ONBOARDING.md Part 2 rewritten for the new flow.

## [1.7.1] — 2026-05-30

Compatibility + correctness fix for Matter event firing. **Recommended for
all users** — the event bugs below silently affect 1.7.0 on matterbridge
3.7.10+ (operation-completion notifications never reach controllers).

### Fixed

- **Build break on matterbridge ≥ 3.9.** `triggerEvent`'s string-name
  overload tightened its payload type to `Record<string, …>`, which the
  named `ErrorStateStruct` (no index signature) no longer satisfies — CI
  builds against `matterbridge@latest` (3.9.1) failed with TS2769 "No
  overload matches this call" at the `operationalError` trigger.
- **`operationalError` event double-fired / wrong payload.** matter.js's
  `OperationalStateServer` already auto-emits the `operationalError` event
  (with the spec payload `{ errorState }`) via its `operationalError$Changed`
  reactor whenever the attribute is set. The plugin was *also* calling
  `triggerEvent` manually with a bare struct payload — redundant, wrong
  shape, and silently failing at runtime on newer matterbridge. Removed the
  manual calls; `setAttribute` alone now drives the event correctly.
- **`operationCompletion` event never fired.** It's an *optional* Matter
  event (§7.4.8.2) and matter.js leaves optional events disabled unless
  explicitly enabled — so `triggerEvent('rvcOperationalState',
  'operationCompletion', …)` failed at runtime with "cluster not found on
  endpoint" (observed on a j8 / Costco j7+ running matterbridge 3.7.10).
  The `RoombaVacuumCleaner` subclass now overrides
  `createDefaultRvcOperationalStateClusterServer` to re-require
  `MatterbridgeRvcOperationalStateServer` (preserving pause/resume/goHome)
  with `.enable({ events: { operationCompletion: true } })`, so the
  "cleaning finished" notification actually reaches Apple Home / HA.

## [1.7.0] — 2026-05-29

Focused release on controller metadata correctness + per-room progress.
Includes several follow-up fixes discovered during live testing on a j5+:
hex SSID decoding, hardware-version uint16 clamping, spec-compliant
NetworkCommissioning command handlers, and four bisection-friendly config
toggles for working around controller-specific quirks.

### Added

- **Auto-IP via LAN discovery.** The plugin now broadcasts a UDP/5678
  `irobotmcs` probe at startup and fills in each `devices[].ipAddress` from the
  matching reply. Works on every Roomba generation (600 / 700 / 900 / i / j /
  s / Braava m). `ipAddress` is now optional in config — set it only when
  broadcast-discovery can't reach the robot (docker bridge networking, VLAN
  without broadcast forwarding). A warning is logged if DHCP has moved the
  robot vs the configured value.
- **ServiceArea `ProgressReporting` (PROG) feature.** Matter 1.4 §1.17.4.2
  per-area progress tracking is now enabled on the cluster server. During a
  multi-room mission the plugin writes a `Progress[]` attribute with
  `{areaId, status}` entries that flip Pending → Operating → Completed as the
  sqft-heuristic advances `currentArea`. `Skipped` is marked when the user
  taps Skip in the iRobot app. On mission-end, remaining Operating/Pending
  areas become Completed (clean finish) or Operating → Skipped on error.
- **Vacuum-accurate `BasicInformation` on root node.** `partNumber`,
  `productLabel`, and `serialNumber` are now populated from the robot's SKU
  and BLID respectively — Google Home and HA's "Matter Info" pane show these
  in the device details where they previously displayed "Unknown".
- **`NetworkCommissioning(WiFi)` behavior on root node.** Attached after
  server-node creation, populated with the **Roomba's own SSID**
  (`wlcfg.ssid` from the robot's MQTT state, not the Matterbridge host's
  network). Flips HA's "Network type" display from "Ethernet" to "Wi-Fi" and
  surfaces the vacuum's SSID in the Matter Info pane.
- **Pre-run mop/water guard.** When entering Mop or VacuumThenMop mode, the
  plugin now validates `padFaulted` / tank presence / tank level BEFORE
  dispatching the clean command. A doomed mission is rejected up front with
  the appropriate Matter `OperationalError`
  (MopCleaningPadMissing / WaterTankMissing / WaterTankEmpty, §7.4.7.1
  ErrorState 68-71) rather than the robot starting and error-ing out mid-run.
- **`interruptOnMidMissionSelectAreas` config surface** (default `true`).
  Reserved for v1.7.1 — the schema lands in 1.7.0 so upgraders don't have to
  re-edit when the mid-mission `selectAreas` handling actually ships.
- **Type definitions for robot Wi-Fi state fields** (`wlcfg`, `netinfo`,
  `wifistat`, `mac`, `country`) in `src/dorita980.d.ts`, so future features
  that want to surface robot network info have types to lean on.

### Changed

- `RoombaInfo` now includes a `network: { mac?, ssid?, bssid? }` block sourced
  from the robot's own MQTT state. Plugin authors forking the code can use
  these to populate additional Matter attributes.
- Subclassed `RoboticVacuumCleaner` → `RoombaVacuumCleaner` locally to enable
  the ServiceArea PROG feature at construction time. Matterbridge's default
  `createDefaultServiceAreaClusterServer` registers the behavior with only the
  `Maps` feature; we override the method in the subclass to add
  `ProgressReporting` too. No upstream matterbridge patch needed.

### Fixed

- **Roomba SSID is hex-encoded over MQTT.** `wlcfg.ssid` arrives as a
  hex string of the UTF-8 bytes (e.g. `426C756520526162626974` for
  `Blue Rabbit`). Decode in `RoombaConnection.getInfo()` before handing to
  Matter — without the decode, controllers display the raw hex.
- **`wlcfg` / `netinfo` / `wifistat` / `mac` aren't in the default state
  stream.** j-series firmware omits these from MQTT heartbeats. Added an
  explicit `getWirelessConfig()` fetch during `fetchIdentity()` so SSID and
  signal info are available at startup.
- **`hardwareVersion` uint16 overflow.** Deriving hardwareVersion from the
  Roomba SKU (e.g. `j517020` → `517020`) overflowed Matter's uint16 limit
  (65535) and caused matter.js to atomically reject the whole
  BasicInformation override (silently reverting `softwareVersionString` /
  `hardwareVersionString` back to matterbridge's defaults). `parse-
  HardwareVersion` now extracts the digit after a letter prefix (j5 → 5)
  and clamps to uint16.
- **Robot MAC sourced from UDP discovery when MQTT omits it.** j-series
  firmware doesn't publish the `mac` top-level field even after explicit
  fetch. The UDP/5678 discovery probe reply always carries it; the
  platform now harvests this metadata on startup unconditionally so it's
  available for use even when ipAddress was configured manually.
- **NetworkCommissioning(WiFi) command handlers spec-compliance.**
  matter.js's default implementations of `scanNetworks`, `addOrUpdate-
  WiFiNetwork`, `removeNetwork`, `connectNetwork`, and `reorderNetwork`
  throw "unimplemented exception" — Matter §11.9 marks them mandatory
  when the WiFi feature is declared, so the throws surfaced as
  ValidatedElements warnings at startup and (suspected, never confirmed)
  contributed to Apple Home subscription instability. Subclassed
  `NetworkCommissioningServer.with(WiFiNetworkInterface)` on the fly with
  read-only no-op responses (`NetworkIdNotFound` / `BoundsExceeded` /
  `OtherConnectionFailure`) that the spec defines for exactly this case
  ("device's Wi-Fi is managed out of band").
- **`OperationCompletion` event no longer fires on running→idle**
  transitions when the mission's last error was already cleared by
  Roomba's clear-on-dock behavior. Latches the last non-zero error during
  the mission so the completion event reports the actual failure cause.
- **`ipAddress` mismatch warning.** When discovery finds a robot at an IP
  different from the configured one, log a clear warning pointing at DHCP
  renumbering as the likely cause.

### Configuration toggles (added for bisection / opt-in features)

- **`exposeRobotNetworkInfo`** (default `true`) — controls whether the
  read-only `NetworkCommissioning(WiFi)` cluster is attached to the root
  node. Affects HA's "Network name" (SSID) display.
- **`overrideRobotNetworkInterfaces`** (default `false`) — replaces root
  `GeneralDiagnostics.NetworkInterfaces` with a synthetic WiFi entry
  carrying the Roomba's own MAC. Default off because faking the
  hardware address tripped iOS Home's reachability checks during network
  transitions; opt-in for users who want HA to show the robot's MAC.
- **`useExtendedBasicInformation`** (default `false`) — gates the v1.7.0
  BasicInformation extras (`partNumber`, `productLabel`, `serialNumber`)
  on top of the v1.6.0 baseline. Bisection-friendly toggle for isolating
  Apple Home regressions after upgrade.
- **`disableRootCustomizations`** (default `false`) — debug kill-switch
  that skips ALL root-node customizations (BasicInformation, Network-
  Commissioning, GeneralDiagnostics). Use to verify whether an Apple
  Home connectivity issue is caused by our root overrides or something
  upstream.

### Documentation

- README "Limitations we've chosen not to fix" section: MAC-address in
  `GeneralDiagnostics.NetworkInterfaces` always shows the host's (with a
  pointer to the override approach); BridgedDeviceBasicInformation
  StartUp/ShutDown events not wired for `serverMode: false` users.
- Highlights list updated with auto-IP, PROG, metadata accuracy entries.
- Quick-start config example now omits `ipAddress`.
- README documents the `softwareVersionString` / `hardwareVersionString`
  matterbridge upstream limitation (those fields are hardcoded to
  matterbridge's own version + host kernel string; the plugin's runtime
  override applies in-memory but matterbridge's persisted-storage write
  wins for what Apple Home reads at commission time).

## [1.6.0] — 2026-04-20

First public npm release. Consolidates everything since 1.5.0 (never published):
capability-aware clean modes, completion events, and the iOS Home "All Rooms"
workaround.

### Added

- **Capability-gated `RvcCleanMode`**. The plugin now reads Roomba's reported
  `cap.multiPass`, `cap.carpetBoost`, `cap.pp`, and `cap.floorTypeDetect` fields
  and only exposes the clean modes a given robot actually supports. A 600/i3+
  no longer sees a non-functional Deep Clean option; a j5+ gets Vacuum + Quick +
  Max + Deep Clean; a Combo model gets Vacuum + Mop + Vacuum-then-Mop. Swappable
  models (j5/j6) toggle Mop vs Vacuum based on which reservoir is installed.
- **`Quick` and `Max` clean modes** on vacuum-capable robots that support them —
  mapped to `setCleaningPassesOne` + carpet-boost-eco and
  `setCleaningPassesTwo` + carpet-boost-performance respectively.
- **`OperationCompletion` events** (`RvcOperationalState`). Fires on every
  running-to-idle transition with `totalOperationalTime` and `completionErrorCode`
  so controllers can push notifications for "Roomba finished cleaning".
- **`ReachableChanged` events** (`BridgedDeviceBasicInformation`). The plugin
  now updates `reachable` on MQTT connect/disconnect, so controllers show the
  right online/offline state when a robot goes dark.
- **`iosAllRoomsWorkaround` config option** (default on). Works around an iOS
  Home UI bug where picking "All Rooms" leaves the picker checkboxes showing only
  the first room. When enabled, the plugin mirrors the full room list back to
  `SelectedAreas` so iOS Home's summary display matches intent within a few
  seconds. Technically violates Matter spec §1.17.6.4 (attribute-via-command-only);
  set to `false` to return to spec-compliant behavior.

### Fixed

- **Stale error on `OperationCompletion`**. The plugin now latches the last
  non-zero error code during a mission so it survives Roomba's
  clear-error-on-dock behavior and is reported accurately on completion.
- **iOS Home "All Rooms" picker reset**. Previously the picker summary briefly
  showed "1 Room" and sometimes stuck there; now resolves to "All Rooms" once
  the subscription update lands (full fix requires the iOS side; see known
  limitations in README.md).

## [1.4.0] — 2026-04-20

### Added

- **Multi-floor home support** via the `ServiceArea` cluster's `Maps` feature
  (Matter 1.4 §17.7). Each persistent map on the robot becomes a `SupportedMap`
  entry; rooms are grouped under the right floor in Apple Home / Google Home.
- **`maps[]` config array** for multi-pmap setups, and a `mapId` field on each
  room entry to associate it with a map. Single-map setups continue to work
  with the top-level `pmapId` / `userPmapvId` fields.
- **Multi-map discovery**. `applyDiscoveredRooms` now detects 2+ distinct
  pmaps and writes the `maps[]` array automatically, preserving any renamed
  entries from previous runs.

### Fixed

- Multi-map discovery previously saved only the primary pmap; all discovered
  maps are now preserved.

## [1.3.0] — 2026-04-20

### Added

- **Model-aware `RvcCleanMode`**. SKU classification (j5/j6 swappable,
  j7+/j9+ combo, m-series mop-only, older vacuum-only) drives which clean modes
  appear in the Matter controller.
- **Mop mode** on swappable models with runtime gating based on which reservoir
  is installed — picking Mop while the bin is in raises an error.
- **Vacuum-then-Mop mode** on Combo models, routed through Roomba's native
  combo behavior.

## [1.2.0] — 2026-04-20

### Added

- **Full Matter 1.4 RVC error enum coverage**: Stuck, WheelsJammed, BrushJammed,
  NavigationSensorObscured, CannotReachTargetArea, BinMissing, BinFull,
  WaterTankMissing, WaterTankEmpty, WaterTankLidOpen, MopCleaningPadMissing,
  FailedToFindChargingDock, low-battery — all mapped from Roomba error codes.
- **`OperationalError` events** fire on transitions into error states so
  controllers can push-notify. No event spam on clear-to-zero transitions.
- **`Mapping` run mode** routed to Roomba's `train()` mission so training
  runs are triggerable from the Matter controller.

## [1.1.2] — 2026-04-20

### Added

- **Multi-room progress tracking**. `currentArea` auto-advances across rooms
  during a multi-room mission using a cumulative-sqft heuristic, with
  wall-clock time as fallback. Tuned by `roomCleanSqft` and
  `roomCleanDurationMinutes` config keys.
- **Skip detection** from the iRobot app. Pressing Skip advances the Matter
  controller's "currently cleaning" indicator within ~1 second.

## [1.1.1] — 2026-04-20

### Fixed

- **Dock-loop bug**. "Send to Dock" previously left Roomba in a paused mission,
  which caused the robot to re-undock after the controller's subsequent
  refresh. The plugin now sends `stop()` before `dock()` to cancel any paused
  state.
- Various operational-state edge cases around pause/resume and charging.

## [1.1.0] — 2026-04-19

### Added

- **Room-targeted cleans** via `ServiceArea.SelectAreas`. Apple Home / Google
  Home room selection is translated to Roomba's `cleanRoom` command with pmap
  + region IDs resolved from config.
- **Cloud-assisted onboarding**. Enter your iRobot account email/password in
  config and the plugin auto-fetches each robot's BLID and local MQTT password
  at startup via the Gigya federated login.
- **Frontend actions**: `testCloudLogin` and `applyDiscoveredRooms` toggles
  exposed in the Matterbridge UI for one-click ops.
- **Room discovery mode**. Toggle `discoverRooms: true` on a device and the
  plugin captures room/region IDs from the robot's own clean commands, ready
  for `applyDiscoveredRooms` to snapshot into config.
- **CI workflow** (GitHub Actions) building against Node 18/20/22/24.

## [1.0.2] — 2026-04-19

### Added

- **Standalone server mode per robot** (`serverMode: true`, default). Each
  robot gets its own Matter server node and QR code, avoiding Apple Home's
  bridged-RVC-device quirks.

### Fixed

- Root-node identity now uses the robot's own vendor/product info instead of
  inheriting Matterbridge's.

## [1.0.1] — 2026-04-18

### Fixed

- Device registration timing and initial state update race conditions.
- `BasicInformation` metadata correctness (vendor, model, firmware).

## [1.0.0] — 2026-03-24

Initial implementation. Exposes a single Roomba as a Matter RVC device with
basic clean / pause / resume / dock commands and operational-state mapping.

[1.10.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.10.0
[1.9.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.9.0
[1.8.1]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.8.1
[1.8.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.8.0
[1.7.3]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.7.3
[1.7.2]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.7.2
[1.7.1]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.7.1
[1.7.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.7.0
[1.6.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.6.0
[1.4.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.4.0
[1.3.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.3.0
[1.2.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.2.0
[1.1.2]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.1.2
[1.1.1]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.1.1
[1.1.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.1.0
[1.0.2]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.0.2
[1.0.1]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.0.1
[1.0.0]: https://github.com/Rashed97/matterbridge-roomba/releases/tag/v1.0.0
