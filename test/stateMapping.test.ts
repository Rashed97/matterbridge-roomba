import { describe, it, expect } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import type { RoombaStatus } from '../src/roombaConnection.js';
import {
  statusToOperationalState,
  statusToRunMode,
  RUN_MODE_IDLE,
  RUN_MODE_CLEANING,
  RUN_MODE_MAPPING,
  errorCodeToMatterError,
} from '../src/stateMapping.js';

const OS = RvcOperationalState.OperationalState;

/**
 * Build a RoombaStatus the same way RoombaConnection.getStatus() derives it
 * from `cleanMissionStatus.{cycle,phase}`, so the tests exercise the real
 * phase/cycle combinations the j-series firmware emits.
 */
function fromRobot(
  cycle: string,
  phase: string,
  extra: Partial<RoombaStatus> = {},
): RoombaStatus {
  const running = phase === 'run';
  const missionInProgress = cycle !== 'none' && cycle !== 'evac';
  return {
    running,
    charging: phase === 'charge' || phase === 'recharge',
    docked: phase === 'charge' || phase === 'recharge' || phase === 'evac',
    docking: phase === 'hmUsrDock' || phase === 'hmMidMsn' || phase === 'hmPostMsn',
    paused: !running && missionInProgress && phase === 'stop',
    stuck: phase === 'stuck',
    missionInProgress,
    batteryLevel: 80,
    binFull: false,
    tankLevel: 0,
    phase,
    errorCode: 0,
    cycle,
    name: 'Rumi',
    missionSqft: 0,
    missionElapsedMin: 0,
    avgMissionMin: 0,
    installedTool: { binInstalled: true, mopInstalled: false, padFaulted: false },
    ...extra,
  };
}

describe('statusToOperationalState', () => {
  it('cleaning', () => {
    expect(statusToOperationalState(fromRobot('clean', 'run'))).toBe(OS.Running);
  });

  it('paused mid-mission', () => {
    expect(statusToOperationalState(fromRobot('clean', 'stop'))).toBe(OS.Paused);
  });

  it('heading home mid-mission (after a Skip / to recharge) is SeekingCharger, not the end', () => {
    expect(statusToOperationalState(fromRobot('clean', 'hmMidMsn'))).toBe(OS.SeekingCharger);
  });

  it('returning after finishing is SeekingCharger', () => {
    expect(statusToOperationalState(fromRobot('clean', 'hmPostMsn'))).toBe(OS.SeekingCharger);
  });

  it('user-requested dock is SeekingCharger', () => {
    expect(statusToOperationalState(fromRobot('clean', 'hmUsrDock'))).toBe(OS.SeekingCharger);
  });

  it('idle ON THE FLOOR (cancelled mission, no cycle) is Stopped — not Docked', () => {
    // Regression: this combination used to fall through to Docked while the
    // robot sat in the middle of the room after a "send to dock" that halted.
    expect(statusToOperationalState(fromRobot('none', 'stop'))).toBe(OS.Stopped);
  });

  it('mission started from the dock is Charging while the mission is in progress', () => {
    expect(statusToOperationalState(fromRobot('clean', 'charge'))).toBe(OS.Charging);
  });

  it('mid-mission recharge is Charging', () => {
    expect(statusToOperationalState(fromRobot('clean', 'recharge'))).toBe(OS.Charging);
  });

  it('docked and charging after a mission', () => {
    expect(statusToOperationalState(fromRobot('none', 'charge', { batteryLevel: 60 }))).toBe(OS.Charging);
  });

  it('docked and full', () => {
    expect(statusToOperationalState(fromRobot('none', 'charge', { batteryLevel: 100 }))).toBe(OS.Docked);
  });

  it('bin full only becomes an Error once the robot has settled on the dock', () => {
    expect(statusToOperationalState(fromRobot('clean', 'run', { binFull: true }))).toBe(OS.Running);
    expect(statusToOperationalState(fromRobot('clean', 'charge', { binFull: true }))).toBe(OS.Charging);
    expect(statusToOperationalState(fromRobot('none', 'charge', { binFull: true }))).toBe(OS.Error);
  });

  it('robot error code wins over everything', () => {
    expect(statusToOperationalState(fromRobot('clean', 'run', { errorCode: 15 }))).toBe(OS.Error);
    expect(statusToOperationalState(fromRobot('none', 'stuck', { errorCode: 6 }))).toBe(OS.Error);
  });
});

describe('statusToRunMode', () => {
  it('is Cleaning for the whole mission, including pauses and trips home', () => {
    expect(statusToRunMode(fromRobot('clean', 'run'))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(fromRobot('clean', 'stop'))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(fromRobot('clean', 'hmMidMsn'))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(fromRobot('clean', 'hmPostMsn'))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(fromRobot('clean', 'charge'))).toBe(RUN_MODE_CLEANING);
  });

  it('is Idle once the mission is over, wherever the robot is', () => {
    expect(statusToRunMode(fromRobot('none', 'charge'))).toBe(RUN_MODE_IDLE);
    expect(statusToRunMode(fromRobot('none', 'stop'))).toBe(RUN_MODE_IDLE);
  });

  it('is Mapping for a training run', () => {
    expect(statusToRunMode(fromRobot('train', 'run'))).toBe(RUN_MODE_MAPPING);
  });

  it('shows EmptyingDustBin while the dock empties the bin', () => {
    expect(statusToOperationalState(fromRobot('evac', 'evac'))).toBe(OS.EmptyingDustBin);
    expect(statusToOperationalState(fromRobot('none', 'evac'))).toBe(OS.EmptyingDustBin);
  });

  it('bin evac at the dock is not a mission', () => {
    expect(statusToRunMode(fromRobot('evac', 'charge'))).toBe(RUN_MODE_IDLE);
  });
});

describe('errorCodeToMatterError', () => {
  const ES = RvcOperationalState.ErrorState;

  it('bin full with no robot error code → DustBinFull', () => {
    expect(errorCodeToMatterError(0, { binFull: true }).errorStateId).toBe(ES.DustBinFull);
  });

  it('clear', () => {
    expect(errorCodeToMatterError(0).errorStateId).toBe(ES.NoError);
    expect(errorCodeToMatterError(1010).errorStateId).toBe(ES.FailedToFindChargingDock);
  });

  it('always carries the optional text fields as explicit undefined so a matter.js struct patch clears stale text', () => {
    // Regression: matterbridge seeds operationalError with
    // errorStateDetails 'Fully operational'; without explicit undefineds the
    // patch kept it and the DustBinFull event read "Fully operational".
    for (const result of [errorCodeToMatterError(0, { binFull: true }), errorCodeToMatterError(15), errorCodeToMatterError(0)]) {
      expect(Object.prototype.hasOwnProperty.call(result, 'errorStateLabel')).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(result, 'errorStateDetails')).toBe(true);
      expect(result.errorStateLabel).toBeUndefined();
      expect(result.errorStateDetails).toBeUndefined();
    }
  });

  it('maps representative robot codes', () => {
    expect(errorCodeToMatterError(15).errorStateId).toBe(ES.DustBinFull);
    expect(errorCodeToMatterError(7).errorStateId).toBe(ES.WheelsJammed);
    expect(errorCodeToMatterError(11).errorStateId).toBe(ES.BrushJammed);
    expect(errorCodeToMatterError(6).errorStateId).toBe(ES.Stuck);
    expect(errorCodeToMatterError(20).errorStateId).toBe(ES.FailedToFindChargingDock);
    expect(errorCodeToMatterError(999).errorStateId).toBe(ES.UnableToCompleteOperation);
  });
});
