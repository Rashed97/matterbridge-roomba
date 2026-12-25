import { describe, expect, it } from 'vitest';
import { applyDiscoveredAddresses, type DiscoveredRobot } from '../src/discovery.js';

const robot = (blid: string, robotname: string, ipAddress: string): DiscoveredRobot => ({ blid, robotname, ipAddress, sku: 'j517020' });
const found = (...robots: DiscoveredRobot[]) => ({
  byBlid: new Map(robots.map((r) => [r.blid, r])),
  byName: new Map(robots.map((r) => [r.robotname, r])),
});

describe('applyDiscoveredAddresses', () => {
  it('follows a robot whose address changed', () => {
    const device = { blid: 'A', name: 'Rumi', ipAddress: '192.168.21.214' };
    const changes = applyDiscoveredAddresses([device], found(robot('A', 'Rumi', '192.168.21.212')));
    expect(device.ipAddress).toBe('192.168.21.212');
    expect(changes).toMatchObject([{ previous: '192.168.21.214' }]);
  });

  it('fills in a missing address, by BLID or by name', () => {
    const devices = [{ blid: 'A', ipAddress: '' }, { name: 'Poomba', ipAddress: '' }];
    applyDiscoveredAddresses(devices, found(robot('A', 'Rumi', '10.0.0.1'), robot('B', 'Poomba', '10.0.0.2')));
    expect(devices.map((d) => d.ipAddress)).toEqual(['10.0.0.1', '10.0.0.2']);
  });

  it("never moves a robot onto another one's address because the names match", () => {
    const device = { blid: 'A', name: 'Roomba', ipAddress: '10.0.0.1' };
    expect(applyDiscoveredAddresses([device], found(robot('B', 'Roomba', '10.0.0.2')))).toEqual([]);
    expect(device.ipAddress).toBe('10.0.0.1');
  });

  it('keeps a configured address when the robot does not answer (other subnet)', () => {
    const device = { blid: 'A', ipAddress: '10.9.0.5' };
    expect(applyDiscoveredAddresses([device], found())).toEqual([]);
    expect(device.ipAddress).toBe('10.9.0.5');
  });
});
