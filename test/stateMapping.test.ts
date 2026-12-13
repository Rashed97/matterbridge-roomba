import { describe, expect, it } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import type { RobotState } from 'dorita980';
import { robotStateToStatus, type RoombaStatus } from '../src/roombaConnection.js';
import {
  RUN_MODE_CLEANING,
  RUN_MODE_IDLE,
  RUN_MODE_MAPPING,
  statusToOperationalState,
  statusToRunMode,
} from '../src/stateMapping.js';

function status(cleanMissionStatus: Record<string, unknown>, batPct = 100): RoombaStatus {
  return robotStateToStatus({ cleanMissionStatus, batPct } as RobotState, 'Combo');
}

describe('robotStateToStatus', () => {
  it('marks charge, recharge, and evac phases as docked', () => {
    expect(status({ phase: 'charge', cycle: 'none' }, 80)).toMatchObject({ charging: true, docked: true, paused: false });
    expect(status({ phase: 'recharge', cycle: 'clean' }, 45)).toMatchObject({
      charging: true,
      docked: true,
      paused: false,
    });
    expect(status({ phase: 'evac', cycle: 'dock' })).toMatchObject({ charging: false, docked: true, paused: false });
  });

  it('distinguishes paused mid-mission from off-dock stopped', () => {
    expect(status({ phase: 'stop', cycle: 'clean' })).toMatchObject({ paused: true, docked: false, running: false });
    expect(status({ phase: 'stop', cycle: 'quick' })).toMatchObject({ paused: true, docked: false, running: false });
    expect(status({ phase: 'stop', cycle: 'none' })).toMatchObject({ paused: false, docked: false, running: false });
  });
});

describe('statusToRunMode', () => {
  it('keeps RunMode in Cleaning/Mapping while paused so Matter exposes goHome and resume', () => {
    expect(statusToRunMode(status({ phase: 'stop', cycle: 'clean' }))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(status({ phase: 'stop', cycle: 'train' }))).toBe(RUN_MODE_MAPPING);
  });

  it('maps running and idle states', () => {
    expect(statusToRunMode(status({ phase: 'run', cycle: 'clean' }))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(status({ phase: 'run', cycle: 'train' }))).toBe(RUN_MODE_MAPPING);
    expect(statusToRunMode(status({ phase: 'hmUsrDock', cycle: 'dock' }))).toBe(RUN_MODE_IDLE);
    expect(statusToRunMode(status({ phase: 'charge', cycle: 'none' }))).toBe(RUN_MODE_IDLE);
    expect(statusToRunMode(status({ phase: 'stop', cycle: 'none' }))).toBe(RUN_MODE_IDLE);
  });
});

describe('statusToOperationalState', () => {
  const { OperationalState } = RvcOperationalState;

  it('maps off-dock stop (phase=stop, cycle=none) to Stopped rather than Docked', () => {
    expect(statusToOperationalState(status({ phase: 'stop', cycle: 'none' }, 75))).toBe(OperationalState.Stopped);
  });

  it('maps docked states according to charging and battery level', () => {
    expect(statusToOperationalState(status({ phase: 'charge', cycle: 'none' }, 85))).toBe(OperationalState.Charging);
    expect(statusToOperationalState(status({ phase: 'charge', cycle: 'none' }, 100))).toBe(OperationalState.Docked);
    expect(statusToOperationalState(status({ phase: 'evac', cycle: 'dock' }, 100))).toBe(OperationalState.Docked);
  });

  it('maps paused, seeking charger, and error states', () => {
    expect(statusToOperationalState(status({ phase: 'stop', cycle: 'clean' }))).toBe(OperationalState.Paused);
    expect(statusToOperationalState(status({ phase: 'hmUsrDock', cycle: 'dock' }))).toBe(
      OperationalState.SeekingCharger,
    );
    expect(statusToOperationalState(status({ phase: 'stuck', cycle: 'clean' }))).toBe(OperationalState.Error);
  });
});
