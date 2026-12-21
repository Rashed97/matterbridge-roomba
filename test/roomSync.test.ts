import { describe, expect, it } from 'vitest';
import { mergeCloudMaps, mergeLocalCaptures, placeholderName, type CloudMap } from '../src/roomSync.js';
import { buildSupportedAreas, canonicalAreaType, inferAreaType, resolveAreaTypeId } from '../src/serviceAreaBuilder.js';

const oneFloor = (regions: CloudMap['regions'], version = 'v1'): CloudMap[] => [
  { pmapId: 'P1', userPmapvId: version, name: 'Home', regions },
];
const rid = (id: string, name: string, regionType?: string) => ({ id, name, kind: 'rid' as const, regionType });

describe('mergeCloudMaps', () => {
  it('builds rooms from scratch with cloud names and room types', () => {
    const r = mergeCloudMaps({}, oneFloor([rid('1', 'Kitchen', 'kitchen'), rid('2', 'Den', 'living_room'), rid('3', '', undefined)]));
    expect(r.pmapId).toBe('P1');
    expect(r.userPmapvId).toBe('v1');
    expect(r.maps).toEqual([]);
    expect(r.rooms).toEqual([
      { areaId: 1, regionId: '1', regionType: 'rid', name: 'Kitchen', type: 'Kitchen', cloudName: 'Kitchen', source: 'cloud' },
      { areaId: 2, regionId: '2', regionType: 'rid', name: 'Den', type: 'LivingRoom', cloudName: 'Den', source: 'cloud' },
      { areaId: 3, regionId: '3', regionType: 'rid', name: 'Room 3', cloudName: 'Room 3', source: 'cloud' },
    ]);
    expect(r.areasChanged).toBe(true);
    expect(r.changes).toHaveLength(4);
    expect(r.changes[3]).toBe('using map "Home" (P1)');
  });

  it('keeps a name the user changed, but follows a rename made in the iRobot app', () => {
    const device = {
      pmapId: 'P1',
      userPmapvId: 'v1',
      rooms: [
        { areaId: 1, regionId: '1', regionType: 'rid', name: 'Cucina', cloudName: 'Kitchen', type: 'Kitchen' },
        { areaId: 2, regionId: '2', regionType: 'rid', name: 'Den', cloudName: 'Den' },
      ],
    };
    const r = mergeCloudMaps(device, oneFloor([rid('1', 'Kitchen'), rid('2', 'Family Room')]));
    expect(r.rooms!.map((x) => x.name)).toEqual(['Cucina', 'Family Room']);
    expect(r.rooms![1].cloudName).toBe('Family Room');
    expect(r.changes).toEqual(['renamed "Den" → "Family Room" (renamed in the iRobot app)']);
  });

  it('upgrades pre-1.8 placeholder names but keeps names users typed', () => {
    const device = {
      pmapId: 'P1',
      rooms: [
        { areaId: 1, regionId: '1', regionType: 'rid', name: 'Room 1 (rename me)' },
        { areaId: 2, regionId: '2', regionType: 'rid', name: 'Grandma room' },
      ],
    };
    const r = mergeCloudMaps(device, oneFloor([rid('1', 'Kitchen'), rid('2', 'Guest Bedroom')]));
    expect(r.rooms!.map((x) => x.name)).toEqual(['Kitchen', 'Grandma room']);
  });

  it('preserves user type, floor, enabled=false and areaId', () => {
    const device = {
      pmapId: 'P1',
      rooms: [{ areaId: 42, regionId: '5', regionType: 'rid', name: 'Office', cloudName: 'Office', type: 'Study', floor: 1, enabled: false }],
    };
    const r = mergeCloudMaps(device, oneFloor([rid('5', 'Office', 'office')]));
    expect(r.rooms![0]).toMatchObject({ areaId: 42, type: 'Study', floor: 1, enabled: false });
    expect(r.areasChanged).toBe(false);
  });

  it('drops rooms deleted in the iRobot app and keeps hand-made rooms without a regionId', () => {
    const device = {
      pmapId: 'P1',
      rooms: [
        { areaId: 1, regionId: '1', regionType: 'rid', name: 'Kitchen', cloudName: 'Kitchen' },
        { areaId: 9, regionId: '9', regionType: 'rid', name: 'Old closet', cloudName: 'Old closet' },
        { areaId: 100, name: 'Manual' },
      ],
    };
    const r = mergeCloudMaps(device, oneFloor([rid('1', 'Kitchen')]));
    expect(r.rooms!.map((x) => x.areaId)).toEqual([1, 100]);
    expect(r.changes.some((c) => c.startsWith('removed "Old closet"'))).toBe(true);
  });

  it('gives zones their own areaIds even when their ids clash with rooms', () => {
    const r = mergeCloudMaps({}, oneFloor([rid('1', 'Kitchen'), { id: '1', name: 'Rug', kind: 'zid' }]));
    const [room, zone] = r.rooms!;
    expect(room.areaId).toBe(1);
    expect(zone.regionType).toBe('zid');
    expect(zone.areaId).not.toBe(1);
    expect(new Set(r.rooms!.map((x) => x.areaId)).size).toBe(2);
  });

  it('handles two floors whose region ids overlap', () => {
    const r = mergeCloudMaps({}, [
      { pmapId: 'UP', userPmapvId: 'a', name: 'Upstairs', regions: [rid('1', 'Bedroom')] },
      { pmapId: 'DOWN', userPmapvId: 'b', name: 'Downstairs', regions: [rid('1', 'Kitchen')] },
    ]);
    expect(r.pmapId).toBeUndefined();
    expect(r.maps).toEqual([
      { mapId: 1, name: 'Upstairs', pmapId: 'UP', userPmapvId: 'a', cloudName: 'Upstairs' },
      { mapId: 2, name: 'Downstairs', pmapId: 'DOWN', userPmapvId: 'b', cloudName: 'Downstairs' },
    ]);
    const ids = r.rooms!.map((x) => x.areaId);
    expect(new Set(ids).size).toBe(2);
    expect(r.rooms!.map((x) => x.mapId)).toEqual([1, 2]);
    // Re-running is stable: same ids, no changes.
    const again = mergeCloudMaps(r, [
      { pmapId: 'UP', userPmapvId: 'a', name: 'Upstairs', regions: [rid('1', 'Bedroom')] },
      { pmapId: 'DOWN', userPmapvId: 'b', name: 'Downstairs', regions: [rid('1', 'Kitchen')] },
    ]);
    expect(again.rooms!.map((x) => x.areaId)).toEqual(ids);
    expect(again.changes).toEqual([]);
    expect(again.areasChanged).toBe(false);
  });

  it('keeps user edits and area ids when the map is re-created with new ids', () => {
    const device = {
      pmapId: 'OLD',
      userPmapvId: 'v1',
      rooms: [
        { areaId: 1, regionId: '1', regionType: 'rid', name: 'Cucina', cloudName: 'Kitchen', type: 'Kitchen' },
        { areaId: 2, regionId: '2', regionType: 'rid', name: 'Hall', cloudName: 'Hall', enabled: false },
      ],
    };
    const r = mergeCloudMaps(device, [{ pmapId: 'NEW', userPmapvId: 'v9', regions: [rid('11', 'Kitchen'), rid('12', 'Hall'), rid('13', 'Office')] }]);
    expect(r.pmapId).toBe('NEW');
    expect(r.rooms!.map((x) => [x.areaId, x.regionId, x.name, x.enabled])).toEqual([
      [1, '11', 'Cucina', undefined],
      [2, '12', 'Hall', false],
      [13, '13', 'Office', undefined],
    ]);
    expect(r.changes.some((c) => c.includes('removed'))).toBe(false);
  });

  it('records a new map version without touching rooms', () => {
    const first = mergeCloudMaps({}, oneFloor([rid('1', 'Kitchen')], 'v1'));
    const second = mergeCloudMaps(first, oneFloor([rid('1', 'Kitchen')], 'v2'));
    expect(second.userPmapvId).toBe('v2');
    expect(second.changes).toEqual(['map updated to version v2']);
    expect(second.areasChanged).toBe(false);
  });

  it('skips maps never saved in the iRobot app (no user_pmapv_id)', () => {
    const r = mergeCloudMaps({}, [
      { pmapId: 'MAIN', userPmapvId: 'v1', name: 'Main Floor', regions: [rid('1', 'Kitchen')] },
      { pmapId: 'JUNK', name: '', regions: [rid('0', ''), rid('1', '')] },
    ]);
    expect(r.pmapId).toBe('MAIN');
    expect(r.maps).toEqual([]);
    expect(r.rooms!.map((x) => x.name)).toEqual(['Kitchen']);
    expect(r.skippedMaps.map((m) => m.pmapId)).toEqual(['JUNK']);
  });

  it('drops rooms of a map that turned out to be unsaved, keeping the saved map\'s ids', () => {
    const first = mergeCloudMaps({}, [
      { pmapId: 'MAIN', userPmapvId: 'v1', name: 'Main Floor', regions: [rid('1', 'Kitchen'), rid('2', 'Den')] },
      { pmapId: 'JUNK', userPmapvId: 'x', regions: [rid('0', '')] },
    ]);
    const kitchenId = first.rooms!.find((x) => x.name === 'Kitchen')!.areaId;
    const second = mergeCloudMaps(first, [
      { pmapId: 'MAIN', userPmapvId: 'v1', name: 'Main Floor', regions: [rid('1', 'Kitchen'), rid('2', 'Den')] },
      { pmapId: 'JUNK', regions: [rid('0', '')] },
    ]);
    expect(second.maps).toEqual([]);
    expect(second.rooms!.map((x) => x.name)).toEqual(['Kitchen', 'Den']);
    expect(second.rooms!.find((x) => x.name === 'Kitchen')!.areaId).toBe(kitchenId);
    expect(second.rooms!.every((x) => x.mapId === undefined)).toBe(true);
  });

  it('ignores an empty cloud answer', () => {
    const device = { pmapId: 'P1', rooms: [{ areaId: 1, regionId: '1', name: 'Kitchen' }] };
    const r = mergeCloudMaps(device, [{ pmapId: 'P1', regions: [] }]);
    expect(r.rooms).toBe(device.rooms);
    expect(r.changes).toEqual([]);
  });
});

describe('mergeLocalCaptures', () => {
  const at = Date.UTC(2026, 11, 19, 14, 2);
  it('names captured rooms with an identification hint and keeps user names', () => {
    const device = { pmapId: 'P1', rooms: [{ areaId: 1, regionId: '1', regionType: 'rid', name: 'Kitchen' }] };
    const r = mergeLocalCaptures(device, [
      {
        pmapId: 'P1',
        userPmapvId: 'v1',
        regions: [
          { regionId: '1', type: 'rid', firstSeen: at },
          { regionId: '3', type: 'rid', firstSeen: at, seenAloneAt: at },
          { regionId: '4', type: 'rid', firstSeen: at },
        ],
      },
    ]);
    const names = r.rooms!.map((x) => x.name);
    expect(names[0]).toBe('Kitchen');
    expect(names[1]).toMatch(/^Room 3 \(cleaned alone .+\)$/);
    expect(names[2]).toMatch(/^Room 4 \(first seen .+, with other rooms\)$/);
    expect(r.rooms![1].source).toBe('local');
    expect(r.rooms![1].cloudName).toBeUndefined();
  });

  it('never removes configured rooms that were not captured', () => {
    const device = {
      pmapId: 'P1',
      rooms: [
        { areaId: 1, regionId: '1', regionType: 'rid', name: 'Kitchen' },
        { areaId: 2, regionId: '2', regionType: 'rid', name: 'Hall' },
      ],
    };
    const r = mergeLocalCaptures(device, [{ pmapId: 'P1', regions: [{ regionId: '3', type: 'rid', firstSeen: at }] }]);
    expect(r.rooms!.map((x) => x.regionId).sort()).toEqual(['1', '2', '3']);
  });

  it('refreshes a placeholder when a later solo clean identifies the room', () => {
    const device = { pmapId: 'P1', rooms: [{ areaId: 4, regionId: '4', regionType: 'rid', name: placeholderName({ regionId: '4', type: 'rid', firstSeen: at }) }] };
    const r = mergeLocalCaptures(device, [{ pmapId: 'P1', regions: [{ regionId: '4', type: 'rid', firstSeen: at, seenAloneAt: at + 60_000 }] }]);
    expect(r.rooms![0].name).toMatch(/cleaned alone/);
  });
});

describe('room types', () => {
  it('maps iRobot region_type values and aliases to Matter area tags', () => {
    expect(canonicalAreaType('living_room')).toBe('LivingRoom');
    expect(canonicalAreaType('dining_room')).toBe('Dining');
    expect(canonicalAreaType('master_bedroom')).toBe('PrimaryBedroom');
    expect(canonicalAreaType('Living')).toBe('LivingRoom'); // pre-1.8 config spelling
    expect(canonicalAreaType('RecRoom')).toBe('RecreationRoom');
    expect(canonicalAreaType('spaceship')).toBeUndefined();
    expect(resolveAreaTypeId('kitchen')).toBe(0x2f);
    expect(resolveAreaTypeId('laundry_room')).toBe(0x31);
  });

  it('infers types from room names', () => {
    expect(inferAreaType(undefined, "Kids' Bedroom")).toBe('Kidsroom');
    expect(inferAreaType(undefined, 'Downstairs Bath')).toBe('Bathroom');
    expect(inferAreaType(undefined, 'Master Bedroom')).toBe('PrimaryBedroom');
    expect(inferAreaType(undefined, 'Room 3')).toBeUndefined();
    expect(inferAreaType('office', 'Kitchen')).toBe('Office');
  });
});

describe('buildSupportedAreas', () => {
  it('hides disabled rooms and falls back to Everywhere when all are hidden', () => {
    const rooms = [
      { areaId: 1, name: 'Kitchen' },
      { areaId: 2, name: 'Hall', enabled: false },
    ];
    expect(buildSupportedAreas(rooms, []).map((a) => a.areaId)).toEqual([1]);
    expect(buildSupportedAreas([{ areaId: 2, name: 'Hall', enabled: false }], []).map((a) => a.areaId)).toEqual([1]);
    expect(buildSupportedAreas([{ areaId: 2, name: 'Hall', enabled: false }], [])[0].areaInfo.locationInfo?.locationName).toBe('Everywhere');
  });

  it('de-duplicates identical room names on the same map', () => {
    const names = buildSupportedAreas(
      [
        { areaId: 1, name: 'Bedroom' },
        { areaId: 2, name: 'Bedroom' },
      ],
      [],
    ).map((a) => a.areaInfo.locationInfo?.locationName);
    expect(names).toEqual(['Bedroom', 'Bedroom (2)']);
  });
});
