import { describe, expect, it, vi } from 'vitest';
import { RvcCleanMode } from 'matterbridge/matter/clusters';
import { CLEAN_MODE_DEEP_MOP, CLEAN_MODE_MOP, CLEAN_MODE_VACUUM_AND_MOP } from '../src/stateMapping.js';

vi.mock('matterbridge/devices', () => ({
  RoboticVacuumCleaner: class {},
  MatterbridgeRvcOperationalStateServer: {},
  MatterbridgeRvcRunModeServer: class {},
}));
vi.mock('matterbridge', () => ({
  MatterbridgeServiceAreaServer: { with: () => ({}) },
}));

const { buildSupportedCleanModes } = await import('../src/roombaDevice.js');
const { Vacuum, Mop, VacuumThenMop } = RvcCleanMode.ModeTag;
const allCaps = { multiPass: true, carpetBoost: true };

describe('buildSupportedCleanModes', () => {
  it('exposes combo Vacuum & Mop tagged only [Vacuum, Mop]', () => {
    const mode = buildSupportedCleanModes('combo', allCaps).find((m) => m.mode === CLEAN_MODE_VACUUM_AND_MOP);
    expect(mode).toEqual({
      label: 'Vacuum & Mop',
      mode: CLEAN_MODE_VACUUM_AND_MOP,
      modeTags: [{ value: Vacuum }, { value: Mop }],
    });
  });

  it('never advertises the sequential VacuumThenMop tag (which would break Apple HomeKit automatically recognizing simultaneous vacuum-and-mop)', () => {
    for (const family of ['combo', 'swappable', 'mop', 'vacuum', 'unknown'] as const) {
      const tags = buildSupportedCleanModes(family, allCaps).flatMap((m) => m.modeTags.map((t) => t.value));
      expect(tags).not.toContain(VacuumThenMop);
    }
  });

  it('gives every mode a distinct tag set so tag-grouping controllers keep them apart', () => {
    for (const family of ['combo', 'swappable', 'mop', 'vacuum', 'unknown'] as const) {
      const keys = buildSupportedCleanModes(family, allCaps).map((m) =>
        m.modeTags
          .map((t) => t.value)
          .sort()
          .join(','),
      );
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('only offers Vacuum & Mop on combo robots', () => {
    for (const family of ['swappable', 'mop', 'vacuum', 'unknown'] as const) {
      const ids = buildSupportedCleanModes(family, allCaps).map((m) => m.mode);
      expect(ids).not.toContain(CLEAN_MODE_VACUUM_AND_MOP);
    }
    expect(buildSupportedCleanModes('mop', allCaps).map((m) => m.mode)).toEqual([CLEAN_MODE_MOP, CLEAN_MODE_DEEP_MOP]);
  });

  it('always offers at least two modes, which Matter requires', () => {
    for (const family of ['combo', 'swappable', 'mop', 'vacuum', 'unknown'] as const) {
      for (const multiPass of [true, false]) {
        for (const carpetBoost of [true, false]) {
          expect(buildSupportedCleanModes(family, { multiPass, carpetBoost }).length).toBeGreaterThanOrEqual(2);
        }
      }
    }
  });
});
