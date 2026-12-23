/**
 * Merge the iRobot cloud's maps and rooms into a device's config.
 *
 * Pure (no matterbridge imports) so it is directly unit-testable. The cloud is
 * the source of truth for WHICH rooms exist and their ids; the config keeps
 * the user's choices: renamed rooms, room types, floors and hidden rooms.
 */

import type { RoombaMapConfig, RoombaRoomConfig } from './roombaConnection.js';
import { inferAreaType } from './serviceAreaBuilder.js';
import { toAreaId } from './utils.js';

export interface CloudRegion {
  /** Region id as the robot accepts it in a local `cleanRoom` command. */
  id: string;
  /** Room/zone name typed in the iRobot app. May be empty. */
  name: string;
  /** `rid` for rooms, `zid` for zones. Numbered independently. */
  kind: 'rid' | 'zid';
  /** iRobot room type, e.g. `kitchen`, `dining_room`. Rooms only. */
  regionType?: string;
  /** iRobot's estimate of the time to clean it, in seconds. */
  estimate?: { onePass?: number; twoPass?: number };
}

export interface CloudMap {
  pmapId: string;
  /**
   * The map version to send with room cleans. MUST be the cloud's top-level
   * `user_pmapv_id` — the robot rejects other versions with error 224.
   */
  userPmapvId?: string;
  /** Floor/map name from the iRobot app. */
  name?: string;
  regions: CloudRegion[];
  /**
   * The robot's own latest map version. When it differs from `userPmapvId`
   * the robot has updated the map (e.g. found a new area) and the user hasn't
   * reviewed/saved that update in the iRobot app yet.
   */
  robotPmapvId?: string;
  /**
   * Regions that exist only in the robot's unsaved update. Not cleanable —
   * room cleans are sent with the saved version — so they're left out.
   */
  unsavedRegions?: CloudRegion[];
}

/** The room-related slice of a device config that a sync reads and rewrites. */
export interface DeviceRoomConfig {
  rooms?: RoombaRoomConfig[];
  maps?: RoombaMapConfig[];
  pmapId?: string;
  userPmapvId?: string;
}

export interface RoomSyncResult extends DeviceRoomConfig {
  /** Human-readable changes, for the log. Empty when nothing changed. */
  changes: string[];
  /** True if anything Matter controllers see (rooms, names, types, maps) changed. */
  areasChanged: boolean;
  /**
   * Maps the cloud returned that were left out because the user never saved
   * them in the iRobot app (no `user_pmapv_id`): robot-started maps from
   * partial or abandoned mapping runs. Rooms on them can't be cleaned by id.
   */
  skippedMaps: CloudMap[];
}

/** Names the plugin generates before a user (or the cloud) names a room. */
const PLACEHOLDER_ROOM = /^(Room|Zone) \S+( \(.*\))?$/;
const PLACEHOLDER_MAP = /^Map \d+$/;

function roomKey(pmapId: string | undefined, kind: string | undefined, regionId: string): string {
  return `${pmapId ?? ''}|${kind ?? 'rid'}|${regionId}`;
}

/**
 * Keep the user's name if they changed it; otherwise follow the cloud.
 * - With `cloudName` recorded: renamed iff `name !== cloudName`.
 * - Legacy entries (no `cloudName`): a generated placeholder counts as unnamed,
 *   anything else is a name the user typed.
 */
function chooseName(
  existing: { name?: string; cloudName?: string } | undefined,
  cloudName: string,
  fallback: string,
  placeholder: RegExp,
): string {
  const fromCloud = cloudName.trim() || fallback;
  if (!existing?.name) return fromCloud;
  const userRenamed =
    existing.cloudName !== undefined ? existing.name !== existing.cloudName : !placeholder.test(existing.name);
  return userRenamed ? existing.name : fromCloud;
}

/**
 * Pick an areaId for a room that doesn't have one yet. Rooms keep their
 * numeric region id where possible (matches configs from earlier versions and
 * is recognisable in logs). Zones, and rooms whose id is already taken by a
 * room on another floor, get a stable hash of map + kind + id.
 */
function allocateAreaId(pmapId: string, region: CloudRegion, used: Set<number>): number {
  const candidates = region.kind === 'rid' ? [toAreaId(region.id)] : [];
  candidates.push(toAreaId(`${pmapId}:${region.kind}:${region.id}`));
  for (const c of candidates) {
    if (!used.has(c)) return c;
  }
  for (let salt = 1; ; salt++) {
    const c = toAreaId(`${pmapId}:${region.kind}:${region.id}:${salt}`);
    if (!used.has(c)) return c;
  }
}

/** Fields controllers see; used to decide whether a live update is needed. */
function visibleSignature(cfg: DeviceRoomConfig): string {
  const rooms = (cfg.rooms ?? []).map((r) => [r.areaId, r.name, r.type ?? '', r.floor ?? 0, r.mapId ?? 0, r.enabled !== false]);
  const maps = (cfg.maps ?? []).map((m) => [m.mapId, m.name]);
  return JSON.stringify({ rooms, maps });
}

export function mergeCloudMaps(
  device: DeviceRoomConfig,
  cloudMaps: CloudMap[],
  opts: { requireSavedMap?: boolean } = {},
): RoomSyncResult {
  const requireSaved = opts.requireSavedMap ?? true;
  const withRooms = cloudMaps.filter((m) => m.pmapId && m.regions.length > 0);
  const maps = requireSaved ? withRooms.filter((m) => m.userPmapvId) : withRooms;
  const skippedMaps = requireSaved ? withRooms.filter((m) => !m.userPmapvId) : [];
  const changes: string[] = [];
  if (maps.length === 0) {
    return { ...device, changes, areasChanged: false, skippedMaps };
  }
  const multi = maps.length > 1;

  // --- Maps ------------------------------------------------------------------
  const existingMaps = device.maps ?? [];
  const existingMapByPmap = new Map(existingMaps.map((m) => [m.pmapId, m]));
  const usedMapIds = new Set(existingMaps.filter((m) => maps.some((c) => c.pmapId === m.pmapId)).map((m) => m.mapId));
  const nextMapId = (): number => {
    let id = 1;
    while (usedMapIds.has(id)) id++;
    usedMapIds.add(id);
    return id;
  };
  const newMaps: RoombaMapConfig[] = maps.map((cm, idx) => {
    const existing = existingMapByPmap.get(cm.pmapId);
    const mapId = existing?.mapId ?? nextMapId();
    const cloudName = cm.name?.trim() ?? '';
    return {
      mapId,
      name: chooseName(existing, cloudName, `Map ${idx + 1}`, PLACEHOLDER_MAP),
      pmapId: cm.pmapId,
      userPmapvId: cm.userPmapvId,
      cloudName,
    };
  });
  const matterMapIdByPmap = new Map(newMaps.map((m) => [m.pmapId, m.mapId]));

  // --- Index existing rooms by (pmap, kind, regionId) --------------------------
  // A room's pmap is its map entry's pmap (multi-floor configs) or the
  // device-level pmapId (single-floor configs).
  const pmapForMapId = new Map(existingMaps.map((m) => [m.mapId, m.pmapId]));
  const singlePmap = device.pmapId ?? (maps.length === 1 ? maps[0].pmapId : undefined);
  const existingRooms = device.rooms ?? [];
  const existingByKey = new Map<string, RoombaRoomConfig>();
  for (const r of existingRooms) {
    if (!r.regionId) continue;
    const pmap = r.mapId !== undefined ? (pmapForMapId.get(r.mapId) ?? singlePmap) : singlePmap;
    existingByKey.set(roomKey(pmap, r.regionType, r.regionId), r);
  }

  // Pass 1: match by (map, kind, region id).
  const matchFor = new Map<string, RoombaRoomConfig>();
  const claimed = new Set<RoombaRoomConfig>();
  for (const cm of maps) {
    for (const region of cm.regions) {
      const key = roomKey(cm.pmapId, region.kind, region.id);
      const existing = existingByKey.get(key);
      if (existing) {
        matchFor.set(key, existing);
        claimed.add(existing);
      }
    }
  }
  // Pass 2: a map re-created in the iRobot app gets a new pmap_id and new
  // region ids, so nothing matched above. Pair leftover rooms by the name the
  // iRobot app used (unique names only) so user edits and area ids survive.
  const nameKey = (n: string | undefined): string => (n ?? '').trim().toLowerCase();
  const leftovers = existingRooms.filter((r) => r.regionId && !claimed.has(r));
  const leftoverByName = new Map<string, RoombaRoomConfig | null>();
  for (const r of leftovers) {
    const k = nameKey(r.cloudName ?? r.name);
    if (k) leftoverByName.set(k, leftoverByName.has(k) ? null : r);
  }
  const cloudNameCounts = new Map<string, number>();
  for (const cm of maps) for (const region of cm.regions) cloudNameCounts.set(nameKey(region.name), (cloudNameCounts.get(nameKey(region.name)) ?? 0) + 1);
  for (const cm of maps) {
    for (const region of cm.regions) {
      const key = roomKey(cm.pmapId, region.kind, region.id);
      const k = nameKey(region.name);
      if (matchFor.has(key) || !k || cloudNameCounts.get(k) !== 1) continue;
      const candidate = leftoverByName.get(k);
      if (candidate && !claimed.has(candidate) && (candidate.regionType ?? 'rid') === region.kind) {
        matchFor.set(key, candidate);
        claimed.add(candidate);
      }
    }
  }

  // Reserve the areaIds of rooms we keep, so new rooms can't collide with them.
  const usedAreaIds = new Set<number>();
  for (const r of claimed) usedAreaIds.add(r.areaId);
  // Rooms without a regionId are hand-made entries; keep them and their ids.
  const manualRooms = existingRooms.filter((r) => !r.regionId);
  for (const r of manualRooms) usedAreaIds.add(r.areaId);

  // --- Rooms -----------------------------------------------------------------
  const newRooms: RoombaRoomConfig[] = [];
  for (const cm of maps) {
    for (const region of cm.regions) {
      const key = roomKey(cm.pmapId, region.kind, region.id);
      const existing = matchFor.get(key);
      const fallback = `${region.kind === 'zid' ? 'Zone' : 'Room'} ${region.id}`;
      const name = chooseName(existing, region.name, fallback, PLACEHOLDER_ROOM);
      const areaId = existing?.areaId ?? allocateAreaId(cm.pmapId, region, usedAreaIds);
      usedAreaIds.add(areaId);

      const room: RoombaRoomConfig = {
        areaId,
        regionId: region.id,
        regionType: region.kind,
        name,
        type: existing?.type ? (inferAreaType(existing.type, undefined) ?? existing.type) : inferAreaType(region.regionType, region.name || name),
        cloudName: region.name.trim() || fallback,
        source: 'cloud',
      };
      if (existing?.floor !== undefined) room.floor = existing.floor;
      if (existing?.enabled === false) room.enabled = false;
      if (multi) room.mapId = matterMapIdByPmap.get(cm.pmapId);
      if (room.type === undefined) delete room.type;

      if (!existing) {
        changes.push(`added ${region.kind === 'zid' ? 'zone' : 'room'} "${room.name}" (region ${region.id})`);
      } else {
        if (existing.regionId !== region.id) changes.push(`"${room.name}" moved to region ${region.id} (map re-created; matched by name)`);
        if (existing.name !== room.name) changes.push(`renamed "${existing.name}" → "${room.name}" (renamed in the iRobot app)`);
      }
      newRooms.push(room);
    }
  }

  for (const r of existingRooms) {
    if (r.regionId && !claimed.has(r)) {
      changes.push(`removed "${r.name}" (region ${r.regionId} is no longer on the robot's map)`);
    }
  }
  newRooms.push(...manualRooms);

  // --- Map/version bookkeeping ------------------------------------------------
  const result: RoomSyncResult = { ...device, rooms: newRooms, changes, areasChanged: false, skippedMaps };
  if (multi) {
    result.maps = newMaps;
    delete result.pmapId;
    delete result.userPmapvId;
    for (const m of newMaps) {
      const before = existingMapByPmap.get(m.pmapId);
      if (!before) changes.push(`added map "${m.name}"`);
      else if (before.userPmapvId !== m.userPmapvId) changes.push(`map "${m.name}" updated to version ${m.userPmapvId}`);
    }
  } else {
    const only = maps[0];
    result.maps = [];
    result.pmapId = only.pmapId;
    result.userPmapvId = only.userPmapvId;
    if (!device.pmapId) changes.push(`using map "${only.name || only.pmapId}" (${only.pmapId})`);
    else if (device.pmapId !== only.pmapId) changes.push(`map changed from ${device.pmapId} to ${only.pmapId}`);
    else if (device.userPmapvId !== only.userPmapvId) changes.push(`map updated to version ${only.userPmapvId}`);
  }

  result.areasChanged = visibleSignature(device) !== visibleSignature(result);
  return result;
}

// --- Local capture (no cloud login) -------------------------------------------

/** Region ids captured from the robot's own `lastCommand` reports. */
export interface LocalMap {
  pmapId: string;
  userPmapvId?: string;
  regions: Array<{ regionId: string; type: string; firstSeen: number; seenAloneAt?: number }>;
}

const shortTime = (ms: number): string =>
  new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * Placeholder name for a locally captured room. Includes WHEN it was cleaned
 * so the user can work out which physical room it is: a solo clean pins it
 * exactly ("cleaned alone Dec 19 14:02"); otherwise all we know is the first
 * mission it appeared in.
 */
export function placeholderName(region: LocalMap['regions'][number]): string {
  const label = `${region.type === 'zid' ? 'Zone' : 'Room'} ${region.regionId}`;
  if (region.seenAloneAt) return `${label} (cleaned alone ${shortTime(region.seenAloneAt)})`;
  return `${label} (first seen ${shortTime(region.firstSeen)}, with other rooms)`;
}

/**
 * Merge locally captured regions into a device config. Unlike the cloud
 * merge this never removes rooms — local capture only knows about rooms that
 * have been cleaned since it started — and never renames a room the user (or
 * the cloud) already named. Placeholder names are refreshed so they always
 * carry the most useful identification hint.
 */
export function mergeLocalCaptures(device: DeviceRoomConfig, captured: LocalMap[]): RoomSyncResult {
  const maps = captured.filter((m) => m.pmapId && m.regions.length > 0);
  // Captured maps are ones the robot actually cleaned by room, so they're
  // real even when no version was reported.
  const asCloud: CloudMap[] = maps.map((m) => ({
    pmapId: m.pmapId,
    userPmapvId: m.userPmapvId,
    regions: m.regions.map((r) => ({ id: r.regionId, kind: r.type === 'zid' ? 'zid' : 'rid', name: '' })),
  }));
  // Keep map entries the capture hasn't seen (e.g. other floors) so their
  // rooms aren't orphaned; and keep their rooms too.
  const capturedPmaps = new Set(maps.map((m) => m.pmapId));
  for (const m of device.maps ?? []) {
    if (!capturedPmaps.has(m.pmapId)) asCloud.push({ pmapId: m.pmapId, userPmapvId: m.userPmapvId, name: m.name, regions: [] });
  }
  if (device.pmapId && !capturedPmaps.has(device.pmapId) && (device.maps ?? []).length === 0) {
    asCloud.push({ pmapId: device.pmapId, userPmapvId: device.userPmapvId, regions: [] });
  }
  // Fold in rooms that are already configured but weren't captured this time.
  const pmapForMapId = new Map((device.maps ?? []).map((m) => [m.mapId, m.pmapId]));
  for (const r of device.rooms ?? []) {
    if (!r.regionId) continue;
    const pmap = r.mapId !== undefined ? pmapForMapId.get(r.mapId) : device.pmapId;
    const target = asCloud.find((m) => m.pmapId === (pmap ?? asCloud[0]?.pmapId));
    if (!target) continue;
    const kind = r.regionType === 'zid' ? 'zid' : 'rid';
    if (!target.regions.some((x) => x.id === r.regionId && x.kind === kind)) {
      target.regions.push({ id: r.regionId, kind, name: '' });
    }
  }

  // Run the cloud merge with "no names known", then fix up names: anything
  // still a placeholder gets the descriptive capture hint; everything else
  // keeps exactly what the config had.
  const existingByRegion = new Map((device.rooms ?? []).filter((r) => r.regionId).map((r) => [`${r.regionType ?? 'rid'}|${r.regionId}`, r]));
  const hintByRegion = new Map<string, string>(
    maps.flatMap((m) => m.regions.map((r): [string, string] => [`${r.type === 'zid' ? 'zid' : 'rid'}|${r.regionId}`, placeholderName(r)])),
  );
  const merged = mergeCloudMaps(device, asCloud, { requireSavedMap: false });
  const changes: string[] = [];
  merged.rooms = (merged.rooms ?? []).map((room) => {
    if (!room.regionId) return room;
    const key = `${room.regionType ?? 'rid'}|${room.regionId}`;
    const before = existingByRegion.get(key);
    const out: RoombaRoomConfig = { ...room };
    delete out.cloudName;
    if (before?.cloudName !== undefined) out.cloudName = before.cloudName;
    out.source = before?.source ?? 'local';
    const keepName = before?.name && !PLACEHOLDER_ROOM.test(before.name);
    out.name = keepName ? before!.name : (hintByRegion.get(key) ?? before?.name ?? room.name);
    if (!before) changes.push(`captured ${out.name}`);
    return out;
  });
  merged.maps = (merged.maps ?? []).map((m) => {
    const before = (device.maps ?? []).find((x) => x.pmapId === m.pmapId);
    const out = { ...m, name: before?.name ?? m.name };
    delete out.cloudName;
    if (before?.cloudName !== undefined) out.cloudName = before.cloudName;
    return out;
  });
  merged.changes = changes;
  merged.areasChanged = visibleSignature(device) !== visibleSignature(merged);
  return merged;
}
