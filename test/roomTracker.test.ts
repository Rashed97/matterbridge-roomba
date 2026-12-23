import { describe, expect, it } from 'vitest';
import { RoomTracker } from '../src/roomTracker.js';

/** T = travelling, C = cleaning, P = paused/docked (not running); then seconds. */
type Step = [kind: 'T' | 'C' | 'P' | 'idle', seconds: number];

/** Replay a clean, polling every 10 s like the plugin, and list the room during each cleaning step. */
function replay(tracker: RoomTracker, steps: Step[], mode: (k: Step[0]) => number | undefined = (k) => ({ T: 1, C: 2, P: 0, idle: 0 })[k]) {
  let now = 1_000_000;
  const rooms: number[] = [];
  for (const [kind, seconds] of steps) {
    const at = (ms: number) => tracker.update({ nowMs: ms, running: kind !== 'P', mode: mode(kind) });
    let p = at(now);
    for (let t = 10; t < seconds; t += 10) p = at(now + t * 1000);
    if (kind === 'C') rooms.push(p.index);
    now += seconds * 1000;
  }
  return rooms;
}
const estimates = (...seconds: number[]) => new RoomTracker(seconds.map((s) => s * 1000), seconds.map(() => true));
// Poomba: Lounge, Kitchen, Behind the couch, Dining Room, Living Room, Pantry.
const poomba = () => estimates(1564, 1340, 592, 1151, 560, 109);

describe('recorded cleans', () => {
  it('j7, four rooms on a schedule, repositioning within rooms', () => {
    const t = estimates(313, 293, 116, 1451);
    const rooms = replay(t, [
      ['idle', 16], ['T', 73], ['C', 91], ['T', 3], ['C', 62], ['T', 14], ['C', 57], ['T', 6], ['C', 119],
      ['T', 23], ['C', 27], ['T', 1], ['C', 48], ['T', 20], ['C', 873], ['T', 4], ['P', 63],
    ]);
    expect(rooms).toEqual([0, 0, 1, 1, 2, 2, 3]);
  });

  it('j7, two rooms', () => {
    const t = estimates(328, 863);
    expect(replay(t, [['T', 55], ['C', 134], ['T', 2], ['C', 319], ['T', 5], ['C', 150], ['T', 19], ['C', 425], ['T', 1], ['C', 401], ['P', 57]]))
      .toEqual([0, 0, 0, 1, 1]);
  });

  it('j8, six areas on a schedule (2026-12-22)', () => {
    expect(replay(poomba(), [
      ['T', 18], ['C', 1635], ['T', 36], ['C', 2119], ['T', 38], ['C', 571], ['T', 37], ['C', 2142], ['T', 17], ['C', 522], ['T', 35], ['C', 49], ['P', 53],
    ])).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe('what does not count as a new room', () => {
  it('a trip to the dock mid-room, however long the drive', () => {
    const t = poomba();
    expect(replay(t, [['T', 18], ['C', 1600], ['T', 30], ['C', 540], ['T', 265], ['P', 1800], ['T', 40], ['C', 800], ['T', 38], ['C', 500]]))
      .toEqual([0, 1, 1, 2]);
  });

  it('drives to rooms it cannot reach (j8 shut in the Lounge, 2026-12-23)', () => {
    const t = poomba();
    expect(replay(t, [['T', 54], ['C', 1889], ['T', 560], ['P', 60]])).toEqual([0]);
    expect(t.update({ nowMs: 5_000_000, running: false, mode: 0 })).toMatchObject({ index: 0, driving: false });
  });

  it('a pause', () => {
    expect(replay(poomba(), [['T', 18], ['C', 900], ['P', 60], ['T', 15], ['C', 600], ['T', 36], ['C', 100]])).toEqual([0, 0, 1]);
  });

  it('a long drive before the room can have been cleaned', () => {
    expect(replay(poomba(), [['T', 18], ['C', 40], ['T', 25], ['C', 1500]])).toEqual([0, 0]);
  });

  it('driving after the last room', () => {
    expect(replay(estimates(300, 300), [['T', 18], ['C', 300], ['T', 20], ['C', 300], ['T', 60], ['C', 20]])).toEqual([0, 1, 1]);
  });
});

it('reports the drive to the first room and between rooms, but not short repositioning', () => {
  const t = estimates(300, 300);
  const at = (s: number, mode: number, running = true) => t.update({ nowMs: s * 1000, running, mode });
  expect(at(0, 0, false)).toEqual({ index: 0, driving: true, reached: false }); // on the dock, about to go
  expect(at(5, 1)).toEqual({ index: 0, driving: true, reached: false });
  expect(at(20, 2)).toEqual({ index: 0, driving: false, reached: true });
  expect(at(300, 1).driving).toBe(false);
  expect(at(305, 1).driving).toBe(false);
  expect(at(311, 1)).toEqual({ index: 0, driving: true, reached: true });
  expect(at(320, 2)).toEqual({ index: 1, driving: false, reached: true });
});

it('counts a skipped room once', () => {
  const t = poomba();
  replay(t, [['T', 18], ['C', 900]]);
  t.skipTo(1);
  expect(t.update({ nowMs: 2_000_000, running: true, mode: 1 }).index).toBe(1);
  expect(t.update({ nowMs: 2_030_000, running: true, mode: 2 }).index).toBe(1);
});

describe('without travel reports', () => {
  it('uses the room estimates, not counting time on the dock', () => {
    const t = estimates(600, 300, 300);
    const mopping = (k: Step[0]) => (k === 'P' ? 0 : 4);
    expect(replay(t, [['C', 590], ['P', 3600], ['C', 100], ['C', 250]], mopping)).toEqual([0, 1, 2]);
  });

  it('works when the mode is not reported at all', () => {
    expect(replay(estimates(600, 600), [['C', 590], ['C', 60]], () => undefined)).toEqual([0, 1]);
  });

  it('finds its place in a clean already under way, then follows movement', () => {
    const t = new RoomTracker([1564, 1340, 592].map((s) => s * 1000), [true, true, true], 2_000_000);
    expect(replay(t, [['C', 600], ['T', 38], ['C', 100]])).toEqual([1, 2]);
  });
});
