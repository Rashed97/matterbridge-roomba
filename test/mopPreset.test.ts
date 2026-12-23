import { describe, expect, it } from 'vitest';
import { RoombaConnection } from '../src/roombaConnection.js';

function connectionWith(rankOverlap: number | undefined, state: object = {}) {
  const sent: unknown[] = [];
  const record = (name: string) => async () => void sent.push(name);
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const connection = new RoombaConnection({ blid: 'B', password: 'p', ipAddress: '127.0.0.1' } as never, log as never);
  Object.assign(connection as object, {
    robot: {
      setPreferences: async (p: unknown) => void sent.push(p),
      setCarpetBoostAuto: record('boost auto'),
      setCarpetBoostEco: record('boost eco'),
      setCleaningPassesAuto: record('auto'),
      setCleaningPassesOne: record('one'),
      setCleaningPassesTwo: record('two'),
    },
    latestState: { rankOverlap, ...state },
  });
  return { connection, sent };
}

describe('applyMopPreset', () => {
  it('sets deep overlap, then restores what the user had', async () => {
    const { connection, sent } = connectionWith(25);
    await connection.applyMopPreset('deep');
    await connection.applyMopPreset('deep');
    await connection.applyMopPreset('standard');
    expect(sent).toEqual([{ rankOverlap: 85 }, { rankOverlap: 25 }]);
  });

  it("leaves the user's own setting alone for a normal mop", async () => {
    const { connection, sent } = connectionWith(25);
    await connection.applyMopPreset('standard');
    expect(sent).toEqual([]);
  });
});

describe('pad wetness', () => {
  const own = { disposable: 3, reusable: 2 };
  const level = (n: number) => ({ padWetness: { disposable: n, reusable: n } });

  it("leaves the robot's setting alone by default", async () => {
    const { connection, sent } = connectionWith(85, { padWetness: own });
    await connection.applyMopPreset('deep');
    expect(sent).toEqual([]);
  });

  it('sets a wetness per mode', async () => {
    const { connection, sent } = connectionWith(85, { padWetness: own });
    await connection.applyMopPreset('deep', 'medium');
    await connection.applyMopPreset('deep', 'medium');
    await connection.applyMopPreset('standard', 'light');
    expect(sent).toEqual([level(2), level(1), { rankOverlap: 67 }]);
  });

  it("restores the robot's setting for a mode that doesn't set one", async () => {
    const { connection, sent } = connectionWith(85, { padWetness: own });
    await connection.applyMopPreset('deep', 'heavy');
    await connection.applyMopPreset('standard');
    expect(sent).toEqual([level(3), { padWetness: own }, { rankOverlap: 67 }]);
  });
});

it('uses the chosen number of passes in Vacuum mode only', async () => {
  const { connection, sent } = connectionWith(undefined);
  await connection.applyCleaningPreset('auto');
  await connection.applyCleaningPreset('auto', 'two');
  expect(connection.getStatus().twoPass).toBe(true);
  await connection.applyCleaningPreset('auto', 'one');
  await connection.applyCleaningPreset('quick', 'two');
  expect(sent).toEqual(['boost auto', 'auto', 'boost auto', 'two', 'boost auto', 'one', 'boost eco', 'one']);
  expect(connection.getStatus().twoPass).toBe(false);
});
