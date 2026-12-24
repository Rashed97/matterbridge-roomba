import { describe, expect, it } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import { RoombaConnection } from '../src/roombaConnection.js';
import { DockError, dockErrorFor, shouldQueryDock } from '../src/dockState.js';
import { statusToError, statusToOperationalState, statusToRunMode, RUN_MODE_CLEANING, RUN_MODE_IDLE } from '../src/stateMapping.js';

const OS = RvcOperationalState.OperationalState;
const ES = RvcOperationalState.ErrorState;

/** Run raw robot state through the real getStatus(). */
function status(cycle: string, phase: string, extra: Record<string, unknown> = {}, error = 0) {
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const connection = new RoombaConnection({ blid: 'B', password: 'p', ipAddress: '127.0.0.1' } as never, log as never);
  Object.assign(connection as object, { latestState: { batPct: 90, cleanMissionStatus: { cycle, phase, error }, ...extra } });
  return connection.getStatus();
}
const dock = (state: number) => ({ dock: { known: true, state, cap: { evac: 1 } } });

describe('dock activity', () => {
  it.each([
    ['clean', 'evac', OS.EmptyingDustBin],
    ['evac', 'evac', OS.EmptyingDustBin],
    ['none', 'padWash', OS.CleaningMop],
    ['none', 'refill', OS.FillingWaterTank],
    ['none', 'padDry', OS.Docked],
  ])('cycle=%s phase=%s', (cycle, phase, expected) => {
    expect(statusToOperationalState(status(cycle, phase))).toBe(expected);
  });

  it('emptying mid-clean keeps the clean open; emptying on request is not a clean', () => {
    expect(statusToRunMode(status('clean', 'evac'))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(status('evac', 'charge'))).toBe(RUN_MODE_IDLE);
  });

  it('`run` without a mission is not cleaning', () => {
    expect(statusToOperationalState(status('none', 'run', dock(301)))).toBe(OS.Docked);
    expect(statusToOperationalState(status('none', 'run'))).toBe(OS.Stopped); // j5 dying on the floor, 2026-12-18
  });
});

describe('dock faults', () => {
  it.each([
    [350, ES.DustBinMissing, undefined],
    [351, DockError.Clogged, 'Dock clogged'],
    [352, DockError.NotSealing, 'Dock not sealing'],
    [353, ES.DustBinFull, undefined],
    [360, DockError.CannotCommunicate, 'Dock not responding'],
    [365, DockError.Other, 'Dock needs attention'],
  ])('dock.state %i', (code, errorStateId, errorStateLabel) => {
    const s = status('none', 'charge', dock(code));
    expect(statusToError(s)).toMatchObject({ errorStateId, errorStateLabel });
    expect(statusToOperationalState(s)).toBe(OS.Error);
  });

  it('uses a label only for manufacturer errors, within the length limits', () => {
    for (let code = 350; code < 400; code++) {
      const error = dockErrorFor(code);
      if (!error) continue;
      const custom = error.errorStateId >= 0x80 && error.errorStateId <= 0xbf;
      expect(custom || [ES.DustBinFull, ES.DustBinMissing].includes(error.errorStateId)).toBe(true);
      expect(error.errorStateLabel !== undefined).toBe(custom);
      expect(error.errorStateLabel?.length ?? 0).toBeLessThanOrEqual(64);
      expect(error.errorStateDetails!.length).toBeLessThanOrEqual(64);
    }
  });

  it.each([0, 300, 301, 302, 303, 304, 355, undefined])('%s is not a fault', (code) => {
    expect(dockErrorFor(code)).toBeUndefined();
  });

  it('waits until the clean is over', () => {
    expect(statusToError(status('clean', 'run', dock(353))).errorStateId).toBe(ES.NoError);
    expect(statusToOperationalState(status('clean', 'run', dock(353)))).toBe(OS.Running);
    expect(statusToError(status('none', 'charge', dock(353))).errorStateId).toBe(ES.DustBinFull);
  });

  it("a robot fault outranks the dock's", () => {
    expect(statusToError(status('none', 'stuck', dock(353), 6)).errorStateId).toBe(ES.Stuck);
  });

  it('ignores a dock the robot does not know', () => {
    expect(statusToError(status('none', 'charge', { dock: { known: false, state: 350 } })).errorStateId).toBe(ES.NoError);
  });
});

describe('bin full', () => {
  const full = { bin: { present: true, full: true } };
  it('ignores the flicker while a self-emptying dock empties the bin (j5+, 2026-12-14)', () => {
    expect(statusToError(status('clean', 'charge', { ...full, ...dock(301) })).errorStateId).toBe(ES.NoError);
  });
  it('reports a bin still full after the clean', () => {
    expect(statusToError(status('none', 'charge', { ...full, ...dock(301) })).errorStateId).toBe(ES.DustBinFull);
  });
  it('reports it mid-clean only once a robot without such a dock stops', () => {
    expect(statusToError(status('clean', 'run', full)).errorStateId).toBe(ES.NoError);
    expect(statusToError(status('clean', 'stop', full)).errorStateId).toBe(ES.DustBinFull);
  });
});

it('reports a dock without power (j8, 2026-12-22)', () => {
  const s = status('none', 'chargingerror', { dock: { known: false, state: 300 } }, 104);
  expect(statusToError(s)).toMatchObject({ errorStateId: DockError.NoPower, errorStateLabel: 'No power from dock' });
  expect(statusToOperationalState(s)).toBe(OS.Error);
});

it('maps robot errors 36 and 43', () => {
  expect(statusToError(status('none', 'charge', {}, 36)).errorStateId).toBe(DockError.BinNotEmptied);
  expect(statusToError(status('clean', 'stuck', {}, 43)).errorStateId).toBe(ES.Stuck);
});

it('Error state and error always agree, as Matter requires', () => {
  for (const cycle of ['none', 'clean', 'evac', 'dock'])
    for (const phase of ['run', 'stop', 'charge', 'recharge', 'evac', 'hmUsrDock', 'hmMidMsn', 'stuck', 'padWash'])
      for (const code of [301, 353])
        for (const isFull of [true, false])
          for (const error of [0, 6, 224]) {
            const s = status(cycle, phase, { ...dock(code), bin: { full: isFull } }, error);
            expect(statusToOperationalState(s) === OS.Error).toBe(statusToError(s).errorStateId !== ES.NoError);
          }
});

describe('asking the dock', () => {
  const MIN = 60_000;
  it('asks on connecting, then every 15 minutes, or every minute while something is wrong', () => {
    const fine = status('none', 'charge', dock(301));
    expect(shouldQueryDock(fine, Date.now())).toBe(true);
    expect(shouldQueryDock(fine, 14 * MIN)).toBe(false);
    expect(shouldQueryDock(fine, 15 * MIN)).toBe(true);
    const noBag = status('none', 'charge', dock(350));
    expect(shouldQueryDock(noBag, 59_000)).toBe(false);
    expect(shouldQueryDock(noBag, MIN)).toBe(true);
  });

  it('never asks during a clean, off the dock, or a dock that does not empty the robot', () => {
    for (const s of [
      status('clean', 'run', dock(300)),
      status('clean', 'charge', dock(301)),
      status('none', 'stop', dock(300)),
      status('none', 'charge', { dock: { known: true, state: 301 } }),
    ]) expect(shouldQueryDock(s, Date.now())).toBe(false);
  });
});
