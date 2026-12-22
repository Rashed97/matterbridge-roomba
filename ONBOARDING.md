# Onboarding Guide

End-to-end walkthrough from install to a fully-configured Roomba in your Matter controller. Skim the headings and jump to whichever part you need.

- [Part 1 — Pairing the robot](#part-1--pairing-the-robot)
- [Part 2 — Rooms](#part-2--rooms)
- [Part 3 — Multi-floor homes](#part-3--multi-floor-homes)
- [Part 4 — Mopping (swappable & combo models)](#part-4--mopping-swappable--combo-models)
- [Troubleshooting](#troubleshooting)

---

## Part 1 — Pairing the robot

### 1a. Install & configure

Follow the **Install** and **Quick start** sections in [README.md](./README.md). The simplest path is cloud-assisted onboarding: paste your iRobot account email / password + the robot's LAN IP, and the plugin auto-fetches BLID + local MQTT password.

### 1b. Server mode vs bridged mode

By default every robot is exposed as its **own independent Matter device** (`"serverMode": true`) with a separate QR code shown in the Matterbridge frontend. This is what other vacuum plugins do and what Apple Home / Google Home handle best.

If you prefer a single pairing code for all your Matterbridge plugins and accept that the robot's metadata will show as "Matterbridge" in some controllers, set `"serverMode": false` per device.

### 1c. Commission in your Matter controller

1. Wait for `Registered Roomba device: <name>` in the Matterbridge log.
2. Open the Matterbridge frontend (`http://<matterbridge-host>:8283`).
3. You'll see a new device tile per robot (e.g. `Rumi`) with a QR-code icon. Click it.
4. In Apple Home / Google Home / etc., add a new accessory and scan the QR.
5. After commissioning, the accessory detail panel should show vendor `iRobot`, model (e.g. `j517020`), and firmware (e.g. `amethyst+24.29.3+…`). If it shows a Matterbridge version (e.g. `3.7.4`) instead, update Matterbridge to 3.10.0 or newer, then remove the accessory and re-pair — HomeKit caches metadata at pairing time.

> **During commissioning** Apple Home labels the device "Matter Accessory" because we use the CSA test VendorID (`0xfff1`). This is a CSA-certification thing, not a bug. After commissioning, the accessory shows `iRobot` correctly.

---

## Part 2 — Rooms

There are two ways to get your rooms into Matter. With an iRobot account it is fully automatic; without one, you capture rooms from a few cleans.

| | With iRobot account (recommended) | Without |
|---|---|---|
| Room list | Read from the iRobot cloud at startup | Captured from cleans you run |
| Room names | The names from the iRobot app | Placeholders you rename |
| Room types / icons | From the iRobot app's room type | From the name, or set by hand |
| Map edits in the iRobot app | Picked up automatically | Capture again |

Either way, **room edits never need a restart**: renaming, retyping or hiding a room in the plugin's config UI reaches Apple Home / Google Home as soon as you click **Confirm** (ignore the "restart required" banner). If a clean is running, the change applies when it finishes.

### 2a. With an iRobot account

1. Make sure the robot has a Smart Map with rooms in the iRobot app (run a mapping run and label the rooms there if you haven't).
2. In the plugin config, fill in `cloud.email` / `cloud.password` (your iRobot account) and leave **Sync rooms from the iRobot app** on (the default).
3. Restart the plugin once. The log shows what it found:
   ```
   [Rumi] Cloud room sync: 6 room(s); 7 change(s):
     - added room "Kitchen" (region 1)
     - added room "Living Room" (region 2)
     …
   ```

That's it — the rooms appear in your Matter controller with the iRobot app's names and matching icons.

**Keeping in sync:**
- **Rename in the iRobot app** → picked up on the next sync, unless you renamed that room in the plugin (your name wins; the iRobot name is shown read-only as *Name in iRobot app*).
- **Edit the map in the iRobot app** (split/merge/add rooms) → detected the next time the robot runs a clean from the iRobot app with the new map, or when the robot rejects a room clean because its map changed (error 224). New rooms are added, deleted rooms removed, and your edits kept.
- **Right away:** flip **Refresh rooms from iRobot app now** and Confirm.

### 2b. Without an iRobot account

Roomba keeps room names in the cloud, not on the robot, so without an account the plugin learns room *ids* from the cleans it sees and you supply the names.

1. From the iRobot app (or the robot), clean **one room at a time**. Every room-targeted clean is captured automatically — no setting to turn on — and captures are kept across restarts.
2. In the plugin config, flip **Save rooms captured from cleans** and Confirm. Each room is added with a placeholder that tells you when it was cleaned:
   ```
   Room 3 (cleaned alone Dec 19 14:02)
   Room 4 (first seen Dec 19 14:20, with other rooms)
   ```
   "Cleaned alone" means that room was the only one in the clean, so you know exactly which room it is. A room only ever seen together with others ("with other rooms") needs one solo clean to identify.
3. Rename the rooms (and pick a **Room type** for the icon) under Devices → rooms, then Confirm. Done — no restart.

> Optional: turn on **`discoverRooms`** on the device to log each clean's region ids as it happens.

### 2c. The room fields

| Field | You edit? | Meaning |
|---|---|---|
| **Name** | yes | Name shown in Home apps (max 64 characters). |
| **Room type** | yes | Picks the room's icon in Home apps. |
| **Show in Home apps** | yes | Untick to hide a room (closets, rooms you never clean) without deleting it. If every room is hidden, Home apps show a single "Everywhere" area. |
| **Floor** | yes | Optional floor number. |
| *Name in iRobot app*, *Matter area id*, *Robot region id*, *Region kind*, *Source* | no | Generated. Don't change *Matter area id* — Home apps use it to track the room. |

After this: "Hey Siri, tell Rumi to clean the kitchen" works.

---

## Part 3 — Multi-floor homes

Robots with several Smart Maps (j7+, j9+, s9+ across floors) get one Matter map per floor, and each room is tagged with its floor's map, so controllers can group rooms by floor.

- **With an iRobot account:** every floor and its rooms are synced automatically, using the map names from the iRobot app.
- **Without:** capture rooms on each floor (on some firmware you need to pick the map in the iRobot app first), then use **Save rooms captured from cleans**. Floors are named `Map 1`, `Map 2`, … — rename them under Devices → maps.

The config then looks like:

```jsonc
"maps": [
  { "mapId": 1, "name": "Main Floor", "pmapId": "…", "userPmapvId": "…" },
  { "mapId": 2, "name": "Upstairs",   "pmapId": "…", "userPmapvId": "…" }
],
"rooms": [
  { "areaId": 1, "mapId": 1, "regionId": "1", "name": "Kitchen", … },
  { "areaId": 1830194425, "mapId": 2, "regionId": "1", "name": "Bedroom", … }
]
```

Room ids can repeat across floors (both floors have a region `1`); the plugin gives them different Matter area ids, so they never collide.

---

## Part 4 — Mopping (swappable & combo models)

The plugin exposes clean modes based on your robot's family:

| Family | Example SKUs | Modes exposed |
|---|---|---|
| Vacuum-only | 900-series, i1–i4, s9, and j7/j8/j9 without a mop | `Vacuum`, `Deep Clean` |
| Swappable | j5, j6, i5, i6 | `Vacuum`, `Deep Clean`, `Mop` |
| Combo | j7 Combo, j9 Combo, s9+ Combo | `Vacuum`, `Deep Clean`, `Mop`, `Vacuum & Mop` |
| Mop-only | Braava m6, m8 | `Mop`, `Deep Mop` |

Vacuum modes also include `Quick` and `Max Power` where the robot supports them. Vacuum-only robots without pass or suction settings show `Vacuum` and `Quick`, which clean the same way, because Matter requires at least two modes.

Family is detected at startup from the robot's SKU. The j7, j8, j9 and s9 were sold with and without a mop, so those count as Combo only if the robot reports a water tank or mop pad. If detection gets it wrong, set **Robot type** on the device and restart. Check the startup log:

```
[Rumi] Classified as family "swappable" (sku=j517020)
```

### 4a. Swappable models (j5 / j6)

The bin and mop reservoir are **mutually exclusive**: you physically swap one for the other.

- When the bin is installed → `Mop` mode is **currently unavailable**. If you pick it anyway, the plugin blocks the clean with a log message: *"Swap in the mop reservoir first — the bin is currently installed."*
- When the mop reservoir is installed → `Vacuum` / `Deep Clean` modes are blocked with a similar message.

Matterbridge's cluster server doesn't let plugins reject the Matter `changeToMode` command with an `InvalidInMode` response directly, so Matter still shows the mode as selected. The gating happens at **start-of-clean** time instead — the user sees the helpful message in the log and the robot doesn't start a no-op clean.

### 4b. Combo models (j7/j9 Combo)

Bin and tank are integrated. The robot auto-picks the right tool per surface (vacuum on carpet, mop on hard floor). All clean modes are always available.

When `Mop` or `Vacuum & Mop` is selected but the robot reports `detectedPad: invalid` (pad misseated), the plugin blocks the clean with *"Mop pad is missing or not detected. Reseat the pad."*

### 4c. Mop-only models (Braava)

`Mop` and `Deep Mop` are offered. `Deep Mop` overlaps the passes more, like Deep in the iRobot app; picking `Mop` again restores your previous setting.

---

## Troubleshooting

**"The iRobot cloud returned no rooms for this robot."**
Either the robot has no Smart Map with labelled rooms yet (run a mapping run in the iRobot app and name the rooms), or it's a newer model whose maps live behind a different cloud API the plugin can't read yet. Use **Save rooms captured from cleans** instead — it works on every model.

**"Could not read rooms from the iRobot cloud (…)."**
The existing room config is kept, so nothing breaks. `gigya_invalid_credentials`: check `cloud.email` / `cloud.password` (the plugin tries a wrong password only once per start, so your account won't get locked). `rate_limited`: iRobot is throttling the account; it retries on the next trigger. Anything else: try **Refresh rooms from iRobot app now** later.

**A room edit didn't show up in Apple Home.**
Check the log for `Room changes (config edit) pushed to Matter controllers`. If a clean was running it says the change will apply when the clean finishes. If it says to restart, the live update was refused — restart the plugin. Apple Home can take a few seconds to redraw the room list.

**No discovery log after starting a clean.**
Confirm the plugin is connected (`Connected to Roomba <BLID>` in the log). If yes but still no log, try the iRobot app's "Clean My Home" button — some firmware versions only populate `lastCommand.regions` on multi-room missions.

**My region IDs are UUIDs (`abc-123-…`), not integers.**
Fine — the plugin hashes non-numeric IDs into stable uint32 areaIds. The hash is deterministic so the same region always gets the same areaId across restarts.

**Cleaning a specific room from Apple Home doesn't actually clean that room.**
With an iRobot account, flip **Refresh rooms from iRobot app now** — the map may have changed. Without one, re-capture the room — its `regionId` or the device's `pmapId` is probably missing. You'll see a warning at clean time: *"selectAreas referenced Matter areaId(s) [X] that have no regionId in config — falling back to whole-home clean."*

**Multi-room clean shows the wrong "currently cleaning" room in Apple Home.**
Roomba doesn't report per-region progress during a mission on j-series firmware — the plugin falls back to a sqft-based (and time-based) heuristic. Tune `roomCleanSqft` (default 75) if rooms flip too early or too late. Pressing **Skip** in the iRobot app advances `currentArea` instantly and correctly.

**Apple Home's "Send to Dock" loops the robot, or halts it in place.**
Fixed in v1.7.3: the plugin pauses the mission, docks, and ends the mission once the robot is on the dock so it can't resume.

**Battery and charge state frozen at 80% / "Not Charging" after a restart.**
Fixed in v1.1.1. The reconnect path now calls `markActive()` alongside `initializeState()`, so state updates propagate after recovery.

**"The plugin disconnected and can't reconnect."**
Roomba only allows **one** local MQTT connection at a time. If the iRobot app is open, or Home Assistant's `roomba` integration is enabled, or any other tool is connected, ours gets refused. Close the iRobot app and disable competing integrations.
