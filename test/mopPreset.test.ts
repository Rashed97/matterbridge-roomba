import { describe, expect, it } from 'vitest';
import { RoombaConnection } from '../src/roombaConnection.js';

function connectionWith(rankOverlap: number | undefined) {
  const sent: unknown[] = [];
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const connection = new RoombaConnection({ blid: 'B', password: 'p', ipAddress: '127.0.0.1' } as never, log as never);
  Object.assign(connection as object, {
    robot: { setPreferences: async (p: unknown) => void sent.push(p) },
    latestState: { rankOverlap },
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
