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
const log = new Proxy({}, { get: () => noop });

class FakeConnection extends EventEmitter {
  getDeviceName = (): string => 'Test';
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
    const { Environment, ServerNode } = await import('matterbridge/matter');
    const { RoombaDevice } = await import('../src/roombaDevice.js');
    const id = `${family}-${caps}`;
    const environment = new Environment(id, Environment.default);
    environment.vars.set('storage.path', join(dir, id));
    const node = await ServerNode.create({ id, environment });
    try {
      const roomba = new RoombaDevice(
        new FakeConnection() as never, log as never, `SN-${id}`, [], true,
        undefined, undefined, undefined, undefined, family, undefined,
        { multiPass: caps, carpetBoost: caps },
      );
      await node.add(roomba.device);
      const state = roomba.device.stateOf('rvcCleanMode' as never) as { supportedModes: unknown[] };
      expect(state.supportedModes.length).toBeGreaterThanOrEqual(2);
    } finally {
      await node.close();
    }
  }, 20_000);
});
