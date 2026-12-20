/**
 * Pure builders for Matter ServiceArea cluster shapes. Kept free of matterbridge
 * runtime imports so they're directly unit-testable — the only things we need
 * from Matter here are the TLV value shapes, which we redeclare as structural
 * types below.
 */

import type { RoombaRoomConfig, RoombaMapConfig } from './roombaConnection.js';

/** Minimal structural shape of ServiceArea.Area — matches matter.js's TlvArea. */
export interface ServiceAreaArea {
  areaId: number;
  mapId: number | null;
  areaInfo: {
    locationInfo: {
      locationName: string;
      floorNumber: number;
      areaType: number | null;
    } | null;
    landmarkInfo: null;
  };
}

/** Minimal structural shape of ServiceArea.Map — matches matter.js's TlvMap. */
export interface ServiceAreaMap {
  mapId: number;
  name: string;
}

/**
 * Matter Area namespace tag values (spec §7.19.12.4.15), keyed by the canonical
 * room-type name the plugin writes into config (`rooms[].type`). The schema's
 * dropdown is generated from the same list, so keep the two in step.
 */
export const AREA_TYPES: ReadonlyArray<readonly [name: string, tag: number]> = [
  ['Bathroom', 0x06],
  ['Bedroom', 0x07],
  ['BreakfastRoom', 0x0a],
  ['Cellar', 0x0c],
  ['Closet', 0x0e],
  ['Dining', 0x15],
  ['FamilyRoom', 0x1d],
  ['Foyer', 0x1e],
  ['GameRoom', 0x21],
  ['Garage', 0x22],
  ['GuestBathroom', 0x26],
  ['GuestBedroom', 0x27],
  ['GuestRoom', 0x29],
  ['Gym', 0x2a],
  ['Hallway', 0x2b],
  ['Kidsroom', 0x2d],
  ['Kitchen', 0x2f],
  ['Laundry', 0x31],
  ['Library', 0x33],
  ['LivingRoom', 0x34],
  ['Lounge', 0x35],
  ['Mudroom', 0x36],
  ['Office', 0x38],
  ['Pantry', 0x3b],
  ['Patio', 0x3e],
  ['Playroom', 0x3f],
  ['PrimaryBathroom', 0x42],
  ['PrimaryBedroom', 0x43],
  ['RecreationRoom', 0x46],
  ['Staircase', 0x52],
  ['StorageRoom', 0x54],
  ['Study', 0x56],
  ['SunRoom', 0x57],
];

const TAG_BY_CANONICAL = new Map(AREA_TYPES.map(([name, tag]) => [name, tag]));

/**
 * Extra spellings that resolve to a canonical type: older config values
 * (`Living`, `RecRoom`), iRobot cloud `region_type` values (`living_room`,
 * `dining_room`, `master_bedroom`, …) and common synonyms. Keys are normalized
 * (lowercase, no spaces/underscores/dashes).
 */
const AREA_TYPE_ALIASES: Record<string, string> = {
  bath: 'Bathroom',
  restroom: 'Bathroom',
  washroom: 'Bathroom',
  powderroom: 'Bathroom',
  toilet: 'Bathroom',
  wc: 'Bathroom',
  basement: 'Cellar',
  diningroom: 'Dining',
  den: 'FamilyRoom',
  entry: 'Foyer',
  entryway: 'Foyer',
  entrance: 'Foyer',
  hall: 'Hallway',
  corridor: 'Hallway',
  kidsroom: 'Kidsroom',
  kidroom: 'Kidsroom',
  childrensroom: 'Kidsroom',
  nursery: 'Kidsroom',
  laundryroom: 'Laundry',
  utilityroom: 'Laundry',
  utility: 'Laundry',
  living: 'LivingRoom',
  sittingroom: 'LivingRoom',
  mainbedroom: 'PrimaryBedroom',
  masterbedroom: 'PrimaryBedroom',
  primarybath: 'PrimaryBathroom',
  masterbath: 'PrimaryBathroom',
  masterbathroom: 'PrimaryBathroom',
  ensuite: 'PrimaryBathroom',
  guestbath: 'GuestBathroom',
  recroom: 'RecreationRoom',
  stairs: 'Staircase',
  stairway: 'Staircase',
  storage: 'StorageRoom',
  sunporch: 'SunRoom',
  workroom: 'Office',
  homeoffice: 'Office',
};

const normalize = (s: string): string => s.toLowerCase().replace(/[\s_\-'’]/g, '');

const CANONICAL_BY_NORMALIZED = new Map<string, string>([
  ...AREA_TYPES.map(([name]) => [normalize(name), name] as [string, string]),
  ...Object.entries(AREA_TYPE_ALIASES),
]);

/**
 * Resolve any accepted spelling of a room type (config value, cloud
 * `region_type`, alias) to its canonical name, or undefined if unknown.
 */
export function canonicalAreaType(type: string | undefined | null): string | undefined {
  if (!type) return undefined;
  return CANONICAL_BY_NORMALIZED.get(normalize(type));
}

/**
 * Keyword fallbacks for guessing a room type from a free-text room NAME
 * ("Kids Bedroom 2", "Downstairs Bath"). Ordered most-specific first, since
 * the first keyword contained in the name wins.
 */
const NAME_KEYWORDS: ReadonlyArray<readonly [keyword: string, type: string]> = [
  ['primarybed', 'PrimaryBedroom'],
  ['masterbed', 'PrimaryBedroom'],
  ['primarybath', 'PrimaryBathroom'],
  ['masterbath', 'PrimaryBathroom'],
  ['guestbed', 'GuestBedroom'],
  ['guestbath', 'GuestBathroom'],
  ['breakfast', 'BreakfastRoom'],
  ['kitchen', 'Kitchen'],
  ['nursery', 'Kidsroom'],
  ['kid', 'Kidsroom'],
  ['playroom', 'Playroom'],
  ['bath', 'Bathroom'],
  ['powder', 'Bathroom'],
  ['bed', 'Bedroom'],
  ['living', 'LivingRoom'],
  ['family', 'FamilyRoom'],
  ['dining', 'Dining'],
  ['office', 'Office'],
  ['study', 'Study'],
  ['library', 'Library'],
  ['laundry', 'Laundry'],
  ['mudroom', 'Mudroom'],
  ['foyer', 'Foyer'],
  ['entry', 'Foyer'],
  ['hall', 'Hallway'],
  ['stair', 'Staircase'],
  ['garage', 'Garage'],
  ['closet', 'Closet'],
  ['pantry', 'Pantry'],
  ['basement', 'Cellar'],
  ['cellar', 'Cellar'],
  ['gym', 'Gym'],
  ['sunroom', 'SunRoom'],
  ['lounge', 'Lounge'],
  ['patio', 'Patio'],
];

/**
 * Best-effort room type for a room: an explicit type wins, then an exact
 * match of the name ("Kitchen"), then the first keyword found in the name.
 */
export function inferAreaType(explicitType: string | undefined | null, name: string | undefined): string | undefined {
  const explicit = canonicalAreaType(explicitType);
  if (explicit) return explicit;
  if (!name) return undefined;
  const exact = canonicalAreaType(name);
  if (exact) return exact;
  const n = normalize(name);
  for (const [keyword, type] of NAME_KEYWORDS) {
    if (n.includes(keyword)) return type;
  }
  return undefined;
}

export function resolveAreaTypeId(type: string | undefined): number | null {
  const canonical = canonicalAreaType(type);
  return canonical ? (TAG_BY_CANONICAL.get(canonical) ?? null) : null;
}

/** A room is exposed to Matter unless the user switched it off. */
export function isRoomEnabled(room: Pick<RoombaRoomConfig, 'enabled'>): boolean {
  return room.enabled !== false;
}

/**
 * Matter's ServiceArea cluster requires `CurrentArea` to reference a valid id
 * in `SupportedAreas`. To keep conformance happy when the user hasn't
 * configured any rooms, we expose a single "Everywhere" catch-all area with
 * id 1. This mirrors how the iRobot app treats a whole-home clean.
 */
export const EVERYWHERE_AREA: ServiceAreaArea = {
  areaId: 1,
  mapId: null,
  areaInfo: {
    locationInfo: {
      locationName: 'Everywhere',
      floorNumber: 0,
      areaType: null,
    },
    landmarkInfo: null,
  },
};

/**
 * Build the list of areas for the ServiceArea cluster's `SupportedAreas`.
 *
 * Matter spec §1.17.5.4.2: if `SupportedMaps` is non-empty, every area's
 * `mapId` must reference an entry in it. If empty, every area's `mapId` must
 * be null. We route accordingly and fall back to the first configured map
 * when a room doesn't specify one.
 */
export function buildSupportedAreas(
  rooms: RoombaRoomConfig[] | undefined,
  maps: RoombaMapConfig[] | undefined,
): ServiceAreaArea[] {
  const exposed = (rooms ?? []).filter(isRoomEnabled);
  if (exposed.length === 0) return [EVERYWHERE_AREA];
  const hasMaps = maps && maps.length > 0;
  const defaultMapId = hasMaps ? maps![0].mapId : null;
  const validMapIds = new Set(maps?.map((m) => m.mapId));
  // matter.js rejects two areas on the same map with identical AreaInfo, which
  // two rooms with the same name, type and floor would produce. Suffix
  // duplicates so a naming clash can't take the whole device down.
  const namesSeen = new Map<string, number>();
  return exposed.map((room) => {
    let mapId: number | null;
    if (!hasMaps) {
      mapId = null;
    } else if (room.mapId !== undefined && validMapIds.has(room.mapId)) {
      mapId = room.mapId;
    } else {
      mapId = defaultMapId;
    }
    const baseName = (room.name || `Room ${room.regionId ?? room.areaId}`).slice(0, 64);
    const key = `${mapId}|${baseName.toLowerCase()}`;
    const seen = namesSeen.get(key) ?? 0;
    namesSeen.set(key, seen + 1);
    const locationName = seen === 0 ? baseName : `${baseName.slice(0, 58)} (${seen + 1})`;
    return {
      areaId: room.areaId,
      mapId,
      areaInfo: {
        locationInfo: {
          locationName,
          floorNumber: room.floor ?? 0,
          areaType: resolveAreaTypeId(room.type),
        },
        landmarkInfo: null,
      },
    };
  });
}

/**
 * Convert the plugin's `maps` config into the Matter `SupportedMaps` struct
 * array. Empty / unset → empty list (single-map mode).
 */
export function buildSupportedMaps(maps: RoombaMapConfig[] | undefined): ServiceAreaMap[] {
  if (!maps || maps.length === 0) return [];
  // Map names must be unique too (matter.js validates it).
  const seen = new Map<string, number>();
  return maps.map((m) => {
    const base = (m.name || `Map ${m.mapId}`).slice(0, 64);
    const n = seen.get(base.toLowerCase()) ?? 0;
    seen.set(base.toLowerCase(), n + 1);
    return { mapId: m.mapId, name: n === 0 ? base : `${base.slice(0, 58)} (${n + 1})` };
  });
}
