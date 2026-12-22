import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_MODE_IDLE } from '../src/stateMapping.js';

type Handler = (arg: { request: { newMode: number } }) => Promise<void>;
const handlers = new Map<string, Handler>();

vi.mock('matterbridge/devices', () => ({
  RoboticVacuumCleaner: class {
    addCommandHandler(name: string, fn: Handler): void {
      handlers.set(name, fn);
    }
    setAttribute(): void {}
  },
  MatterbridgeRvcOperationalStateServer: {},
}));
vi.mock('matterbridge', () => ({ MatterbridgeServiceAreaServer: { with: () => ({}) } }));

const { RoombaDevice } = await import('../src/roombaDevice.js');

class FakeConnection extends EventEmitter {
  calls: string[] = [];
  status = { running: false, charging: false, docked: false, docking: false, paused: false, stuck: false, missionInProgress: false };
  getStatus = () => this.status;
  getDeviceName = () => 'Test';
  stop = async () => void this.calls.push('stop');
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
