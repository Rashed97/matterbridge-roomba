import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RobotState } from 'dorita980';
import type { AnsiLogger } from 'matterbridge/logger';
import {
  robotStateToStatus,
  type RoombaConnection,
  type RoombaFamily,
  type RoombaStatus,
} from '../src/roombaConnection.js';
import { RUN_MODE_IDLE } from '../src/stateMapping.js';

type CommandHandler = (data: { request: Record<string, unknown> }) => Promise<void> | void;

const registeredHandlers = new Map<string, CommandHandler>();

vi.mock('matterbridge/devices', () => {
  class MockRoboticVacuumCleaner {
    behaviors = { require: vi.fn() };
    addCommandHandler(command: string, handler: CommandHandler) {
      registeredHandlers.set(command, handler);
    }
    setAttribute = vi.fn();
    getAttribute = vi.fn();
    triggerEvent = vi.fn().mockResolvedValue(undefined);
    createDefaultBasicInformationClusterServer = vi.fn();
    createDefaultBridgedDeviceBasicInformationClusterServer = vi.fn();
  }
  return {
    RoboticVacuumCleaner: MockRoboticVacuumCleaner,
    MatterbridgeRvcOperationalStateServer: {},
  };
});

vi.mock('matterbridge', () => ({
  MatterbridgeServiceAreaServer: { with: () => ({}) },
}));

const { RoombaDevice } = await import('../src/roombaDevice.js');

function status(phase: string, cycle: string): RoombaStatus {
  return robotStateToStatus({ cleanMissionStatus: { phase, cycle }, batPct: 80 } as RobotState, 'Combo');
}

class MockRoombaConnection extends EventEmitter {
  pause = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  resume = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  stop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  dock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

  constructor(public status: RoombaStatus) {
    super();
  }

  getStatus(): RoombaStatus {
    return this.status;
  }

  getDeviceName(): string {
    return 'Combo';
  }
}

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as AnsiLogger;

function setup(initial: RoombaStatus, family: RoombaFamily = 'combo'): MockRoombaConnection {
  const conn = new MockRoombaConnection(initial);
  new RoombaDevice(
    conn as unknown as RoombaConnection,
    silentLogger,
    'serial-1',
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    family,
  );
  return conn;
}

async function flushMicrotasks(ticks = 10): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

describe('RoombaDevice goHome (combo)', () => {
  afterEach(() => {
    registeredHandlers.clear();
    vi.useRealTimers();
  });

  it('calls dock() without stop() when paused', async () => {
    const conn = setup(status('stop', 'clean'));
    await registeredHandlers.get('goHome')!({ request: {} });
    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.pause).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });

  it('calls dock() when stopped off-dock', async () => {
    const conn = setup(status('stop', 'none'));
    await registeredHandlers.get('goHome')!({ request: {} });
    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });

  it('does nothing when already docked or docking', async () => {
    for (const s of [status('charge', 'none'), status('hmUsrDock', 'dock')]) {
      const conn = setup(s);
      await registeredHandlers.get('goHome')!({ request: {} });
      expect(conn.dock).not.toHaveBeenCalled();
    }
  });

  it('pauses a running robot and docks once it leaves the run phase', async () => {
    const conn = setup(status('run', 'clean'));
    const baseListeners = conn.listenerCount('stateUpdate');
    const done = registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();
    expect(conn.pause).toHaveBeenCalledTimes(1);
    expect(conn.dock).not.toHaveBeenCalled();

    conn.status = status('stop', 'clean');
    conn.emit('stateUpdate', conn.status);
    await done;

    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
    expect(conn.listenerCount('stateUpdate')).toBe(baseListeners);
    expect(conn.listenerCount('disconnected')).toBe(0);
  });

  it('does not dock blindly if the robot never leaves the run phase', async () => {
    vi.useFakeTimers();
    const conn = setup(status('run', 'clean'));
    const baseListeners = conn.listenerCount('stateUpdate');
    const done = registeredHandlers.get('goHome')!({ request: {} });
    await vi.advanceTimersByTimeAsync(10_500);
    await done;
    expect(conn.pause).toHaveBeenCalledTimes(1);
    expect(conn.dock).not.toHaveBeenCalled();
    expect(conn.listenerCount('stateUpdate')).toBe(baseListeners);
  });

  it('does not dock if the connection drops while waiting for pause', async () => {
    const conn = setup(status('run', 'clean'));
    const done = registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();
    conn.emit('disconnected');
    await done;
    expect(conn.dock).not.toHaveBeenCalled();
  });
});

describe('RoombaDevice RvcRunMode.changeToMode(Idle)', () => {
  afterEach(() => registeredHandlers.clear());

  it('sends a combo robot home instead of stranding it with stop()', async () => {
    const conn = setup(status('stop', 'clean'));
    await registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_IDLE } });
    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });

  it('sends stop() on other families', async () => {
    for (const family of ['swappable', 'vacuum', 'mop', 'unknown'] as const) {
      const conn = setup(status('stop', 'clean'), family);
      await registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_IDLE } });
      expect(conn.stop).toHaveBeenCalledTimes(1);
      expect(conn.dock).not.toHaveBeenCalled();
    }
  });
});

describe('RoombaDevice goHome (non-combo)', () => {
  afterEach(() => {
    registeredHandlers.clear();
    vi.useRealTimers();
  });

  it.each(['swappable', 'vacuum', 'mop', 'unknown'] as const)(
    '%s: stops an active mission before docking so it does not resume on the dock',
    async (family) => {
      vi.useFakeTimers();
      for (const s of [status('run', 'clean'), status('stop', 'clean')]) {
        const conn = setup(s, family);
        const done = registeredHandlers.get('goHome')!({ request: {} });
        await flushMicrotasks();
        expect(conn.stop).toHaveBeenCalledTimes(1);
        expect(conn.dock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1500);
        await done;
        expect(conn.pause).not.toHaveBeenCalled();
        expect(conn.dock).toHaveBeenCalledTimes(1);
        expect(conn.stop.mock.invocationCallOrder[0]).toBeLessThan(conn.dock.mock.invocationCallOrder[0]);
      }
    },
  );

  it('docks directly without stop() when no mission is active', async () => {
    const conn = setup(status('stop', 'none'), 'swappable');
    await registeredHandlers.get('goHome')!({ request: {} });
    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });
});
