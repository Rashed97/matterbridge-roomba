import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RoombaFamily } from '../src/roombaConnection.js';

/**
 * Builds the real endpoint on a real matter.js node, so spec violations that
 * would stop the robot from loading (issue #3: a single clean mode) fail here.
 *
 * Skipped on Node 18, where current matter.js can't load its Node.js platform
 * package. The imports are dynamic for the same reason.
 */
const supported = Number(process.versions.node.split('.')[0]) >= 20;

const dir = mkdtempSync(join(tmpdir(), 'roomba-matter-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const noop = (): void => {};
interface Node {
  stateOf(cluster: string): unknown;
  eventsOf(cluster: string): Record<string, { on(fn: (e: unknown) => void): void }>;
  commandsOf(cluster: string): Record<string, (request: object) => Promise<unknown>>;
}
const log = new Proxy({}, { get: () => noop });

class FakeConnection extends EventEmitter {
  getDeviceName = (): string => 'Test';
  status = { running: false, paused: false, installedTool: {} };
  getStatus = (): unknown => this.status;
  clean = async (): Promise<void> => {
    throw new Error('Not connected');
  };
}

async function onNode(id: string, family: RoombaFamily, caps: boolean, check: (roomba: any, connection: FakeConnection) => Promise<void>): Promise<void> {
  const { Environment, ServerNode } = await import('matterbridge/matter');
  const { RoombaDevice } = await import('../src/roombaDevice.js');
  const environment = new Environment(id, Environment.default);
  environment.vars.set('storage.path', join(dir, id));
  const node = await ServerNode.create({ id, environment });
  try {
    const connection = new FakeConnection();
    const roomba = new RoombaDevice(
      connection as never, log as never, `SN-${id}`, [], true,
      undefined, undefined, undefined, undefined, family, undefined,
      { multiPass: caps, carpetBoost: caps },
    );
    await node.add(roomba.device);
    roomba.markActive();
    await check(roomba as never, connection);
  } finally {
    await node.close();
  }
}

describe.skipIf(!supported)('registers on a real Matter node', () => {
  it.each<[RoombaFamily, boolean]>([
    ['mop', false],
    ['vacuum', false],
    ['vacuum', true],
    ['unknown', false],
    ['swappable', true],
    ['combo', true],
  ])('%s (pass/boost settings: %s)', async (family, caps) => {
    await onNode(`${family}-${caps}`, family, caps, async (roomba: { device: Node }) => {
      expect((roomba.device.stateOf('rvcCleanMode') as { supportedModes: unknown[] }).supportedModes.length).toBeGreaterThanOrEqual(2);
    });
  }, 20_000);

  it('accepts a dock error, emits its event, and clears it when a clean starts', async () => {
    await onNode('dock-error', 'vacuum', true, async (roomba: { device: Node; updateMatterState(s: unknown): void }) => {
      const events: unknown[] = [];
      roomba.device.eventsOf('rvcOperationalState').operationalError.on((e) => void events.push(e));
      const at = (over: object) => ({
        running: false, charging: true, docked: true, docking: false, paused: false, stuck: false, missionInProgress: false,
        selfEmptying: true, dockState: 353, batteryLevel: 100, binFull: false, tankLevel: 0, phase: 'charge', cycle: 'none', errorCode: 0, ...over,
      });
      const state = () => roomba.device.stateOf('rvcOperationalState') as { operationalState: number; operationalError: object };
      const settle = () => new Promise((r) => setTimeout(r, 50));

      roomba.updateMatterState(at({}));
      await settle();
      expect(state()).toMatchObject({ operationalState: 3, operationalError: { errorStateId: 67, errorStateDetails: 'Dock bag full: replace it (code 353)' } });
      expect(events).toHaveLength(1);

      roomba.updateMatterState(at({ running: true, charging: false, docked: false, missionInProgress: true, phase: 'run', cycle: 'clean' }));
      await settle();
      expect(state()).toMatchObject({ operationalState: 1, operationalError: { errorStateId: 0 } });

      roomba.updateMatterState(at({ charging: false, missionInProgress: true, phase: 'evac', cycle: 'clean' }));
      await settle();
      expect(state().operationalState).toBe(67);
    });
  }, 20_000);

  it('applies the clean mode the controller shows, even if nobody picked it since startup (#3)', async () => {
    await onNode('initial-mode', 'vacuum', true, async (roomba: { device: Node }, connection) => {
      const presets: string[] = [];
      Object.assign(connection, { applyCleaningPreset: async (p: string) => void presets.push(p), clean: async () => {} });
      expect(roomba.device.stateOf('rvcCleanMode')).toMatchObject({ currentMode: 1 });
      await roomba.device.commandsOf('rvcRunMode').changeToMode({ newMode: 2 });
      expect(presets).toEqual(['auto']);
    });
  }, 20_000);

  it('still cleans after a restart when the default mode does not fit the fitted tool', async () => {
    await onNode('mop-fitted', 'swappable', true, async (roomba: { device: Node }, connection) => {
      const calls: string[] = [];
      connection.status = { running: false, paused: false, installedTool: { binInstalled: false, mopInstalled: true } };
      Object.assign(connection, { applyCleaningPreset: async (p: string) => void calls.push(p), clean: async () => void calls.push('clean') });
      expect(await roomba.device.commandsOf('rvcRunMode').changeToMode({ newMode: 2 })).toMatchObject({ status: 0 });
      expect(calls).toEqual(['clean']);
    });
    await onNode('mop-fitted-picked', 'swappable', true, async (roomba: { device: Node }, connection) => {
      connection.status = { running: false, paused: false, installedTool: { binInstalled: false, mopInstalled: true } };
      await roomba.device.commandsOf('rvcCleanMode').changeToMode({ newMode: 6 });
      const response = await roomba.device.commandsOf('rvcRunMode').changeToMode({ newMode: 2 });
      expect(response).toMatchObject({ status: 2, statusText: expect.stringContaining('dust bin') });
    });
  }, 20_000);

  it('shows why a mop clean cannot start', async () => {
    await onNode('no-pad', 'mop', false, async (roomba: { device: Node }, connection) => {
      connection.status = { running: false, paused: false, installedTool: { padFaulted: true, mopInstalled: true } };
      await roomba.device.commandsOf('rvcCleanMode').changeToMode({ newMode: 7 });
      await roomba.device.commandsOf('rvcRunMode').changeToMode({ newMode: 2 });
      await new Promise((r) => setTimeout(r, 50));
      expect(roomba.device.stateOf('rvcOperationalState')).toMatchObject({
        operationalState: 3,
        operationalError: { errorStateId: 71, errorStateDetails: expect.stringContaining('pad is missing') },
      });
    });
  }, 20_000);

  it("says a clean failed when the robot can't be reached, and stays Idle", async () => {
    await onNode('offline', 'vacuum', true, async (roomba: { device: Node }) => {
      const response = await roomba.device.commandsOf('rvcRunMode').changeToMode({ newMode: 2 });
      expect(response).toMatchObject({ status: 2, statusText: 'Not connected' });
      expect(roomba.device.stateOf('rvcRunMode')).toMatchObject({ currentMode: 1 });
    });
  }, 20_000);
});
