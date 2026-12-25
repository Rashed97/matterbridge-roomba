# matterbridge-roomba

A [Matterbridge](https://matterbridge.io) plugin that exposes iRobot Roomba robotic vacuum cleaners as Matter devices, so you can control them from **Apple Home**, **Google Home**, **Amazon Alexa**, **Home Assistant** (Matter controller), or any Matter-compatible ecosystem.

Uses [`@karlvr/dorita980`](https://github.com/karlvr/dorita980) for **local MQTT** communication — a direct TLS connection to the robot on your LAN. The iRobot cloud is only touched at initial setup (if you use cloud-assisted onboarding).

## Highlights

- **Runs locally.** No cloud polling at runtime. Robot state arrives over MQTT in real time.
- **Per-room cleans that actually clean that room.** Apple Home / Google Home room selection is translated to Roomba's native `cleanRoom` command with pmap + region IDs resolved for you.
- **Model-aware clean modes.** Vacuum-only robots show just Vacuum + Deep Clean; j5+/j6 swappable robots show Vacuum + Mop (with runtime gating based on what reservoir is installed); j7/j9 Combo robots show Vacuum + Mop + Vacuum & Mop; Braava mops show Mop + Deep Mop. Vacuum-only j7/j8/j9 models are told apart from Combos automatically.
- **Standalone Matter device per robot.** Own QR code, own Matter server node — skips Apple Home's single-device-bridge quirks.
- **Full Matter 1.4 RVC error coverage.** Stuck, brush/wheel jammed, bin missing/full, water tank missing/empty/lid-open, mop-pad missing, failed-to-dock, low battery — all mapped from Roomba error codes and surfaced via `OperationalError` events so your phone can push-notify you.
- **Multi-floor homes.** j7+/j9+/s9+ with multiple persistent maps show rooms grouped by floor.
- **Cloud-assisted onboarding.** Paste your iRobot account email/password; the plugin auto-fetches every robot's BLID and local MQTT password.
- **Auto-IP on the LAN.** A UDP/5678 broadcast probe at startup finds every Roomba on the subnet and fills in `ipAddress` automatically. Follows the robot when your router gives it a new address.
- **Per-room progress reporting.** Matter 1.4 ServiceArea `ProgressReporting` feature exposes Pending / Operating / Completed / Skipped per room during a multi-room mission — so Apple Home can show "cleaning: Living Room → Kitchen → Done" as it happens.
- **Vacuum-accurate metadata in HA / Google Home.** Hardware version, serial number, part number, and the robot's own SSID show up correctly in the controller's "Matter Info" panel — not the Matterbridge host's.
- **Rooms with their real names.** With your iRobot account set, rooms, floors and room types are read from the iRobot app automatically and kept in sync when you edit the map. Without an account, rooms are captured from your cleans. Rename, retype or hide rooms in the plugin settings — changes reach Home apps without a restart.
- **Skip detection.** Press Skip in the iRobot app; Apple Home's "currently cleaning" indicator advances to the next room within a second.
- **Self-healing reconnects.** Exponential backoff, TLS cipher rotation, and automatic state refresh after recovery.

## Requirements

- Matterbridge 3.6.1+
- Node.js 18+
- Roomba on the same LAN as your Matterbridge host, reachable on TCP port 8883

Any j-series, s-series, i-series, 900-series, or Braava m-series Roomba that `dorita980` supports should work. Tested on j5+.

## Install

From the Matterbridge frontend: **Plugins → Install → `matterbridge-roomba`**.

Or via CLI:

```bash
matterbridge -add matterbridge-roomba
```

## Quick start (cloud-assisted)

The simplest setup: just your iRobot account email/password + the robot's name.

```jsonc
{
  "name": "matterbridge-roomba",
  "type": "DynamicPlatform",
  "cloud": {
    "email": "you@example.com",
    "password": "your-irobot-account-password"
  },
  "devices": [
    {
      "name": "Rumi"
    }
  ]
}
```

Restart the plugin — BLID, local MQTT password, model, and firmware are fetched from the iRobot cloud automatically, and the **IP address is auto-discovered on the LAN** (UDP broadcast on port 5678, the same protocol the iRobot app uses). Use **Test cloud login** in the frontend to verify credentials before restarting.

You can still set `ipAddress` manually — needed only when Matterbridge and the Roomba are on different subnets, or when you're running Matterbridge in a docker bridge network (which silently drops the discovery probe). If the robot answers discovery, the address it announces is used, so a new address from your router is picked up by itself.

With the account set, your rooms (names, floors and room types from the iRobot app) are synced automatically at startup — see [Rooms](#rooms).

## Manual credentials (no cloud account needed)

If you already have the BLID + local MQTT password:

```jsonc
{
  "devices": [
    {
      "name": "Rumi",
      "blid": "15CC75AC…",
      "password": ":1:1763614303:Jf4C…",
      "ipAddress": "192.168.1.214"
    }
  ]
}
```

To retrieve `blid` / `password` without sharing iRobot credentials, run `npx @karlvr/dorita980 getpassword <robot-ip>` on any machine on the same LAN (hold the robot's **Home** button until it beeps first, then run the command within 2 seconds).

## What appears in your Matter controller

| Matter feature | Controller UX | Backed by |
|---|---|---|
| `RvcRunMode.Cleaning` | "Clean" button | `clean()` (or `cleanRoom()` if rooms selected) |
| `RvcRunMode.Mapping` | "Mapping" run mode | `train()` — training mission, robot explores without cleaning |
| `RvcRunMode.Idle` | "Stop" | returns to the dock and ends the clean (`stop()` if the robot is stuck) |
| `RvcCleanMode.Vacuum` | mode picker | default robot behavior |
| `RvcCleanMode.DeepClean` | mode picker | two-pass + carpet boost |
| `RvcCleanMode.Mop` | mode picker (mop-capable only) | gated on installed tool |
| `RvcCleanMode` Vacuum & Mop | mode picker (Combo models) | Roomba Combo native behavior |
| `RvcOperationalState.Pause` | pause button | `pause()` |
| `RvcOperationalState.Resume` | play button | `resume()` |
| `RvcOperationalState.GoHome` | "Send to Dock" | `pause()`, `dock()`, then ends the mission once docked |
| `Identify.Identify` | "Identify" | `find()` — beep locator |
| `ServiceArea.SelectAreas` | room selector | resolves pmap + region IDs, calls `cleanRoom()` |
| `ServiceArea.Progress` (PROG feature) | per-room Pending / Operating / Completed status during a multi-room mission | sqft-based advance + iRobot-app Skip marks |
| Room skip in iRobot app | Controller's "currently cleaning" advances + area marked `Skipped` | state detection (no local MQTT skip command exists) |
| Battery & charge state | Battery icon | `batPct` + `phase === 'charge'` |
| Bin full / tank empty / stuck / dock failed | Error notification | mapped to Matter RVC error states + `OperationalError` event |

### Dock status and alerts

While docked, the robot reports what the dock is doing: emptying the dust bin, washing the mop pad, or refilling the water tank. Dock problems are reported as Matter errors once no clean is running, and don't stop you starting one:

| Alert | Dock code |
|---|---|
| Dock bag missing | 350 |
| Dock clogged | 351 |
| Dock not sealing | 352 |
| Dock bag full | 353 |
| Dock not responding | 360 |
| No power from dock | robot error 104 |
| Dock needs attention | any other 350–399, except 355 |

A missing or full bag uses Matter's standard dust bin errors, with details saying it is the dock's bag. The rest have no standard equivalent and use the manufacturer-specific range with a text label; Apple Home shows those as "Unknown Error". iRobot doesn't document the codes; the meanings come from other open-source projects.

## Server vs bridged mode

By default each robot is exposed as its **own independent Matter device** (`"serverMode": true`) with a separate QR code shown in the Matterbridge frontend. This is what other vacuum plugins do and what Apple Home / Google Home handle best — both controllers have historically struggled with bridged RVC devices (showing "Matterbridge / Aggregator" for metadata, ghost "unsupported device" cards, etc).

If you prefer a single pairing code for all Matterbridge plugins, set `"serverMode": false` per device. Be aware of the controller quirks above.

## Rooms

See [ONBOARDING.md](./ONBOARDING.md#part-2--rooms) for the full walkthrough. The short version:

- **With an iRobot account** (`cloud.email` / `cloud.password`): rooms, floors and room types are read from the iRobot app at startup. Edits to the map in the iRobot app are picked up automatically (or immediately with **Refresh rooms from iRobot app now**). Rooms you rename here keep your name.
- **Without an account:** clean rooms one at a time from the iRobot app, then hit **Save rooms captured from cleans**. Rooms get placeholders like `Room 3 (cleaned alone Dec 19 14:02)` — rename them in the plugin settings.

Either way, renaming a room, picking its **Room type** (the icon), or unticking **Show in Home apps** takes effect on **Confirm** — no restart.

## Config reference

| Key | Default | Purpose |
|---|---|---|
| `cloud.email` / `cloud.password` | — | iRobot account for auto-discovering robots |
| `cloud.countryCode` | `"US"` | ISO-2 country code (rarely needs changing) |
| `cloudRoomSync` | `true` | With cloud credentials: sync rooms/floors/room types from the iRobot app at startup and when the map changes |
| `refreshCloudRooms` | `false` | One-shot button: re-read rooms from the iRobot cloud now |
| `applyDiscoveredRooms` | `false` | One-shot button: add rooms captured from cleans (no-account setups) |
| `devices[].name` | — | Friendly name shown in the Matter controller |
| `devices[].blid` | — | Robot's MQTT username (auto-filled by cloud onboarding) |
| `devices[].password` | — | Robot's LOCAL MQTT password (not your iRobot password) |
| `devices[].ipAddress` | auto-discovered | Robot's LAN IP. Optional since v1.7 — UDP/5678 broadcast discovery fills it in. Set manually only when auto-discovery can't reach the robot (docker bridge net, VLAN without broadcast forwarding). |
| `devices[].serverMode` | `true` | Standalone Matter server vs bridged endpoint |
| `devices[].vendor` | `"iRobot"` | BasicInformation vendor name |
| `devices[].model` | robot-reported SKU | BasicInformation model name |
| `devices[].robotType` | `"auto"` | Override which clean modes are offered: `auto`, `vacuum`, `swappable`, `combo`, `mop` |
| `devices[].refreshInterval` | `10` | Active polling interval in seconds |
| `devices[].idleRefreshInterval` | `120` | Idle polling interval in seconds |
| `devices[].vacuumPasses` | `"auto"` | Passes in Vacuum mode: `auto` (robot decides), `one`, `two` |
| `devices[].mopWetness` / `.deepMopWetness` | `"robot"` | Braava pad wetness in Mop and Deep Mop mode: `robot` (leave its own setting), `light`, `medium`, `heavy` |
| `devices[].roomCleanDurationMinutes` | automatic | Fixed minutes per room, for robots that don't report when they move between rooms. By default iRobot's estimate for each room is used, or 10 minutes without an iRobot account |
| `devices[].roomCleanSqft` | `75` | Square feet per room, for the few robots that report area cleaned but not movement |
| `devices[].discoverRooms` | `false` | Log each clean's region ids (capture itself is always on) |
| `devices[].verboseState` | `false` | Dump MQTT state deltas for debugging |
| `devices[].pmapId` / `.userPmapvId` | — | Single-map pmap reference (filled in automatically) |
| `devices[].maps[]` | `[]` | Multi-floor map list (filled in automatically; rename freely) |
| `devices[].rooms[]` | `[]` | Room list (filled in automatically). Per room you edit `name`, `type`, `enabled`, `floor`; the rest is generated |
| `devices[].interruptOnMidMissionSelectAreas` | `true` | (reserved for v1.7.1) On mid-mission room-selection changes, stop and restart with the new list (`true`, matches Apple/Google Home's UX expectation) vs reject with InvalidInMode (`false`). |

Full JSON schema in [`matterbridge-roomba.schema.json`](./matterbridge-roomba.schema.json).

## Troubleshooting

- **"Connection failed with cipher TLS_AES_256_GCM_SHA384"** — expected on first attempt; the plugin auto-rotates to `AES128-SHA256` which older Roombas accept.
- **"Roomba … went offline"** — the robot only permits **one** local MQTT connection. Close the iRobot app on your phone, and disable Home Assistant's `roomba` integration if you have it enabled.
- **Firmware shows the Matterbridge version (e.g. "3.7.4") in Apple Home** — Matterbridge older than 3.10.0 stamps its own version and the host kernel on the root node. Update Matterbridge to 3.10.0 or newer, which passes the robot's own firmware/hardware through; then remove + re-pair the accessory, because HomeKit caches these values at pairing.
- **"Could not find a cloud robot matching …"** — the robot's name in your iRobot app doesn't match the `name` in config (case-insensitive). Rename in iRobot or update config.
- **Robot keeps re-undocking, or halts in place, after "Send to Dock"** — fixed in v1.7.3: the plugin pauses, docks, and ends the mission once the robot is on the dock.
- **Room-targeted cleans fall back to whole-home** — means `pmapId` / `userPmapvId` aren't set, or a `regionId` in config is missing. With an iRobot account use **Refresh rooms from iRobot app now**; without, re-capture the room.
- **"The iRobot cloud returned no rooms for this robot"** — no labelled Smart Map yet, or a newer model whose maps the plugin can't read from the cloud yet. Room capture from cleans works on every model.
- **Multi-room clean shows the wrong current room** — robots don't say which room they are in. The plugin follows the planned order and moves on when the robot drives to another place, so rooms that are very close together can be missed, and it is off if the robot changes the order. Robots that don't report driving (some Braavas) use time estimates instead. Whole-home cleans have no room list, so no room is shown.

## Known limitations

- **The current room is worked out, not reported.** See Troubleshooting.
- **SkipArea command not wired end-to-end.** The iRobot local MQTT protocol doesn't publicly document a "skip current room" command — neither dorita980, NickWaterton's Roomba980-Python, roombapy, nor openHAB's iRobot binding ship one, and we're not going to guess at a wire format that might confuse the firmware. Separately, matterbridge's ServiceArea cluster server doesn't route the Matter `SkipArea` command to plugins yet either. Until someone captures the wire format from the iRobot app (mitmproxy/Wireshark) or matterbridge adds a routing hook, SkipArea-from-controller will return `InvalidInMode`. Skip-from-iRobot-app *is* detected and flows through to Matter's `currentArea` + `Progress[]` (Skipped status) correctly.
- **"Matter Accessory" during pairing.** All open-source Matter devices use the CSA test VendorID `0xfff1`, which Apple Home doesn't map to a brand. After pairing, the accessory details correctly show `iRobot` as manufacturer.
- **iOS Home's room picker briefly shows "1 Room" after picking "All Rooms"** — then resolves to "All Rooms" after the subscription update lands (a few seconds). This is an iOS Home UI quirk; Apple sends `selectAreas([])` to mean "unconstrained", and the plugin mirrors the full area list back so the summary renders correctly, but iOS's local picker state lags the subscription briefly. macOS Home handles the empty-list semantic correctly without any lag.
- **HA's "Matter Info > Device type" shows `Unknown`.** Home Assistant's Matter integration walks the endpoint parts tree and looks up a human-readable label for the primary device type — `RoboticVacuumCleaner` (Matter device type `0x0074`) isn't in its label dictionary yet. The plugin correctly advertises the type (Apple Home and Google Home both recognize the accessory as a vacuum). This is an HA core UI gap, not fixable from the plugin. Track https://github.com/home-assistant/core issues for "Matter RVC" if you want to follow it.
- **`BridgedDeviceBasicInformation` StartUp/ShutDown events** aren't fired for users who opt into `serverMode: false`. The default (server mode, one root node per robot) gets `BasicInformation.startUp` auto-fired by the Matter SDK. Bridged-mode users would only miss diagnostic event-log entries — not a functional break. Open an issue if this matters to you.
- **Schedule / do-not-disturb / map geometry** — Matter doesn't define clusters for these. They stay in the iRobot app.

## Credits

- [`@karlvr/dorita980`](https://github.com/karlvr/dorita980) — local MQTT client + cloud auth reference
- [Matterbridge](https://github.com/Luligu/matterbridge) — Matter bridging framework
- [`matterbridge-roborock-vacuum-plugin`](https://github.com/RinDevJunior/matterbridge-roborock-vacuum-plugin) — reference vacuum-plugin architecture
- [`NickWaterton/Roomba980-Python`](https://github.com/NickWaterton/Roomba980-Python) — state field reverse-engineering

## License

Apache-2.0
