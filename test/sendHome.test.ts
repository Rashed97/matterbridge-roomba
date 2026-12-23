import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RvcOperationalState, ServiceArea } from 'matterbridge/matter/clusters';
import { RUN_MODE_CLEANING, RUN_MODE_IDLE } from '../src/stateMapping.js';

type Handler = (arg: { request: { newMode: number } }) => Promise<void>;
const handlers = new Map<string, Handler>();
const attributes: Record<string, unknown> = {};

vi.mock('matterbridge/devices', () => ({
  RoboticVacuumCleaner: class {
    addCommandHandler(name: string, fn: Handler): void {
      handlers.set(name, fn);
    }
    setAttribute(_cluster: string, name: string, value: unknown): void {
      attributes[name] = value;
    }
    stateOf(): object {
      return {};
    }
    async triggerEvent(): Promise<void> {}
  },
  MatterbridgeRvcOperationalStateServer: {},
  MatterbridgeRvcRunModeServer: class {},
}));
vi.mock('matterbridge', () => ({ MatterbridgeServiceAreaServer: { with: () => ({}) } }));

const { RoombaDevice } = await import('../src/roombaDevice.js');

class FakeConnection extends EventEmitter {
  calls: string[] = [];
  status = { running: false, charging: false, docked: false, docking: false, paused: false, stuck: false, missionInProgress: false };
  getStatus = () => this.status;
  getDeviceName = () => 'Test';
  lastCommand: object | undefined;
  getLastCommand = () => this.lastCommand;
  stop = async () => void this.calls.push('stop');
  cleanRoom = async () => void this.calls.push('cleanRoom');
  dock = async () => void this.calls.push('dock');
  pause = async () => {
    this.calls.push('pause');
    this.status = { ...this.status, running: false, paused: true };
  };
}

const log = { debug() {}, info() {}, warn() {}, error() {} };
let connection: FakeConnection;

beforeEach(() => {
  handlers.clear();
  connection = new FakeConnection();
  new RoombaDevice(connection as never, log as never, 'SERIAL', [], true);
});

const goHome = () => handlers.get('goHome')!({ request: { newMode: 0 } });
const endClean = () => handlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_IDLE } });

describe.each([
  ['goHome', goHome],
  ['RunMode Idle', endClean],
])('%s', (_name, send) => {
  it('pauses then docks a running robot, never stop() (which strands it)', async () => {
    connection.status = { ...connection.status, running: true, missionInProgress: true };
    await send();
    expect(connection.calls).toEqual(['pause', 'dock']);
  });

  it('docks a paused robot directly', async () => {
    connection.status = { ...connection.status, paused: true, missionInProgress: true };
    await send();
    expect(connection.calls).toEqual(['dock']);
  });

  it('does nothing when already on the dock', async () => {
    connection.status = { ...connection.status, charging: true, docked: true };
    await send();
    expect(connection.calls).toEqual([]);
  });
});

it('RunMode Idle ends the mission of a stuck robot instead of docking it', async () => {
  connection.status = { ...connection.status, stuck: true, missionInProgress: true };
  await endClean();
  expect(connection.calls).toEqual(['stop']);
});

it('replays a two-room clean sent home from the first room (j8 log, 2026-12-22)', async () => {
  const { Running, SeekingCharger, EmptyingDustBin, Charging } = RvcOperationalState.OperationalState;
  const { Skipped } = ServiceArea.OperationalStatus;
  const rooms = [
    { areaId: 3, regionId: '3', name: 'Lounge' },
    { areaId: 1, regionId: '1', name: 'Kitchen' },
  ];
  const device = new RoombaDevice(connection as never, log as never, 'SERIAL', rooms, true, 'PMAP', 'V1');
  device.markActive();
  const robot = (phase: string, cycle = 'clean', batteryLevel = 90): void => {
    const charging = phase === 'charge';
    connection.status = {
      running: phase === 'run', charging, docked: charging || phase === 'evac', docking: phase === 'hmUsrDock',
      paused: phase === 'stop' && cycle !== 'none', stuck: false, missionInProgress: cycle !== 'none',
      phase, cycle, batteryLevel, errorCode: 0, binFull: phase === 'evac', tankLevel: 0,
      missionSqft: 0, missionElapsedMin: 0, avgMissionMin: 0,
    } as never;
    device.updateMatterState(connection.status as never);
  };
  robot('charge', 'none');
  await handlers.get('selectAreas')!({ request: { newAreas: [3, 1] } } as never);
  await handlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } });
  robot('run');
  expect(attributes).toMatchObject({ currentMode: RUN_MODE_CLEANING, operationalState: Running });

  await goHome();
  robot('hmUsrDock');
  expect(attributes.operationalState).toBe(SeekingCharger);

  // On the dock the robot still reports cycle=clean; Home must not see that.
  robot('evac');
  expect(attributes).toMatchObject({ currentMode: RUN_MODE_IDLE, operationalState: EmptyingDustBin });
  robot('charge');
  expect(attributes).toMatchObject({ currentMode: RUN_MODE_IDLE, operationalState: Charging });
  expect(connection.calls.at(-1)).toBe('stop');

  robot('charge', 'none');
  expect((attributes.progress as Array<{ status: number }>).map((p) => p.status)).toEqual([Skipped, Skipped]);
});

describe('recharging mid-clean', () => {
  const { Charging, Running } = RvcOperationalState.OperationalState;

  function start() {
    const device = new RoombaDevice(connection as never, log as never, 'SERIAL', [], true);
    device.markActive();
    return (phase: string, cycle = 'clean', batteryLevel = 15): void => {
      const charging = phase === 'charge' || phase === 'recharge';
      connection.status = {
        running: phase === 'run', charging, docked: charging || phase === 'evac',
        docking: phase === 'hmUsrDock' || phase === 'hmMidMsn', paused: phase === 'stop' && cycle !== 'none',
        stuck: false, missionInProgress: cycle !== 'none', phase, cycle, batteryLevel, errorCode: 0,
        binFull: false, tankLevel: 0, missionSqft: 0, missionElapsedMin: 0, avgMissionMin: 0,
      } as never;
      device.updateMatterState(connection.status as never);
    };
  }

  it('stays an open clean and is never stopped', () => {
    const robot = start();
    robot('run');
    robot('hmMidMsn');
    robot('recharge');
    expect(attributes).toMatchObject({ currentMode: RUN_MODE_CLEANING, operationalState: Charging });
    robot('run', 'clean', 90);
    expect(attributes).toMatchObject({ currentMode: RUN_MODE_CLEANING, operationalState: Running });
    expect(connection.calls).toEqual([]);
  });

  it('is not cut short by an earlier Send to Dock the user undid on the robot', async () => {
    const robot = start();
    robot('run');
    await goHome();
    robot('hmUsrDock');
    robot('run'); // resumed with the robot's button or the iRobot app
    robot('hmMidMsn');
    robot('recharge');
    expect(attributes).toMatchObject({ currentMode: RUN_MODE_CLEANING, operationalState: Charging });
    expect(connection.calls).not.toContain('stop');
  });
});

describe('cleans started outside Matter', () => {
  const { Operating, Pending } = ServiceArea.OperationalStatus;
  // Poomba's schedule, 2026-12-23: room 0 and zone 0 are different places.
  const rooms = [
    { areaId: 3, regionId: '3', regionType: 'rid', name: 'Lounge' },
    { areaId: 1, regionId: '1', regionType: 'rid', name: 'Kitchen' },
    { areaId: 0, regionId: '0', regionType: 'rid', name: 'Dining Room' },
    { areaId: 1727997955, regionId: '0', regionType: 'zid', name: 'Pantry' },
  ];
  const region = (region_id: string, type = 'rid') => ({ region_id, type });
  const command = (over: object = {}) => ({
    command: 'start', initiator: 'schedule', time: Math.floor(Date.now() / 1000), pmap_id: 'PMAP',
    regions: [region('3'), region('1'), region('0'), region('0', 'zid')], ...over,
  });
  const progress = () => (attributes.progress as Array<{ areaId: number; status: number }>).map((p) => [p.areaId, p.status]);

  function start(maps: object[] = []) {
    for (const k of Object.keys(attributes)) delete attributes[k];
    const device = new RoombaDevice(connection as never, log as never, 'SERIAL', rooms, true, 'PMAP', 'V1');
    device.markActive();
    device.setRoomEstimates(maps as never);
    return (cycle: string, over: object = {}): void => {
      const active = cycle !== 'none';
      connection.status = {
        running: active, charging: !active, docked: !active, docking: false, paused: false, stuck: false,
        missionInProgress: active, phase: active ? 'run' : 'charge', cycle, batteryLevel: 90, errorCode: 0, binFull: false,
        tankLevel: 0, missionSqft: 0, missionElapsedMin: 0, avgMissionMin: 0, ...over,
      } as never;
      device.updateMatterState(connection.status as never);
    };
  }
  const allRooms = [[3, Operating], [1, Pending], [0, Pending], [1727997955, Pending]];

  it('shows the rooms of a scheduled clean', () => {
    const robot = start();
    robot('none');
    connection.lastCommand = command();
    robot('clean');
    expect(attributes).toMatchObject({ currentArea: 3, selectedAreas: [3, 1, 0, 1727997955] });
    expect(progress()).toEqual(allRooms);
  });

  it('shows no current room while driving to the first one', () => {
    const robot = start();
    robot('none');
    connection.lastCommand = command();
    robot('clean', { operatingMode: 1 });
    expect(attributes.currentArea).toBeNull();
    expect(progress().every(([, status]) => status === Pending)).toBe(true);
    robot('clean', { operatingMode: 2 });
    expect(attributes.currentArea).toBe(3);
    expect(progress()).toEqual(allRooms);
  });

  it('uses the time estimates from the iRobot cloud', () => {
    const robot = start([{ pmapId: 'PMAP', regions: [{ id: '3', name: '', kind: 'rid', estimate: { onePass: 1200 } }] }]);
    connection.lastCommand = command({ time: Math.floor(Date.now() / 1000) - 15 * 60 });
    robot('clean');
    expect(attributes.currentArea).toBe(3); // 15 min in, but this room takes 20
  });

  it('waits for a room list that arrives after the clean has started', () => {
    const robot = start();
    robot('none');
    connection.lastCommand = command({ time: Math.floor(Date.now() / 1000) - 86_400, regions: [region('1')] });
    robot('clean');
    expect(attributes.selectedAreas).toBeUndefined(); // yesterday's command
    connection.lastCommand = command();
    robot('clean');
    expect(progress()).toEqual(allRooms);
  });

  it('picks up a clean already under way when the plugin starts', () => {
    const robot = start();
    connection.lastCommand = command({ time: Math.floor(Date.now() / 1000) - 15 * 60 });
    robot('clean');
    expect(attributes.selectedAreas).toEqual([3, 1, 0, 1727997955]);
    expect(attributes.currentArea).toBe(1); // 15 min in, at 10 min per room
  });

  it('shows no rooms for a whole-home clean or another map', () => {
    for (const over of [{ regions: undefined }, { select_all: true }, { pmap_id: 'OTHER' }]) {
      const robot = start();
      robot('none');
      connection.lastCommand = command(over);
      robot('clean');
      expect(attributes.selectedAreas).toBeUndefined();
    }
  });
});
