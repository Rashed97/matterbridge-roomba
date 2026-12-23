/**
 * Works out which room of a multi-room clean the robot is in.
 *
 * Robots don't say which room they are in, but most report live whether they
 * are travelling or cleaning (`cleanMissionStatus.operatingMode`, bit 0 =
 * travelling). They clean rooms in the order given, so a real drive followed
 * by cleaning means the next room. Within a room they also reposition, for a
 * few seconds at a time; drives between rooms took 14-86 s in recorded j7 and
 * j8 cleans.
 *
 * Until a robot has been seen travelling (some Braavas never report it), rooms
 * advance by time instead, using per-room estimates where known.
 *
 * Pure, so recorded cleans can be replayed in tests.
 */

/** Shorter drives are repositioning within a room. */
const ROOM_CHANGE_DRIVE_MS = 10_000;
/** Don't leave a room before this share of its estimate, or this long without one. */
const MIN_ROOM_SHARE = 0.25;
const MIN_ROOM_MS = 30_000;

const TRAVELLING = 1;

export interface RobotActivity {
  nowMs: number;
  /** `phase=run`: on the job, as opposed to paused, stuck, docking or docked. */
  running: boolean;
  /** `cleanMissionStatus.operatingMode`. */
  mode?: number;
}

export interface RoomPosition {
  /** Index into the clean's rooms: the one being cleaned, or last cleaned while driving. */
  index: number;
  /** Driving to the first or next room. */
  driving: boolean;
  /** The room at `index` has been reached (false only while heading to the first). */
  reached: boolean;
}

export class RoomTracker {
  /** Advance by time while no travel is reported. Off when something better is available. */
  byTime = true;
  private index = 0;
  /** The first room has been reached. */
  private begun = false;
  private seenTravel = false;
  /** Paused, stuck or docked since it last cleaned: it goes back to the same room. */
  private interrupted = false;
  private driveStartMs: number | undefined;
  private cleanedMs = 0;
  private runningMs: number;
  private last: RobotActivity | undefined;

  /**
   * @param estimatesMs Expected time per room, in cleaning order.
   * @param known Whether each estimate is specific to the room, not a default.
   * @param elapsedMs How long the clean had been running when we joined it.
   */
  constructor(
    private readonly estimatesMs: readonly number[],
    private readonly known: readonly boolean[] = [],
    elapsedMs = 0,
  ) {
    this.runningMs = elapsedMs;
    this.begun = elapsedMs > 0;
  }

  /** Travel is being reported, so rooms follow real movement. */
  get followsMovement(): boolean {
    return this.seenTravel;
  }

  /** The user skipped ahead in the iRobot app. */
  skipTo(index: number): void {
    if (index <= this.index) return;
    this.index = Math.min(index, this.estimatesMs.length - 1);
    this.cleanedMs = 0;
  }

  update(now: RobotActivity): RoomPosition {
    const elapsed = this.last ? now.nowMs - this.last.nowMs : 0;
    if (this.last?.running) {
      this.runningMs += elapsed;
      if (isCleaning(this.last.mode)) this.cleanedMs += elapsed;
    }
    this.last = now;

    if (!now.running) {
      this.interrupted = true;
      this.driveStartMs = undefined;
      return this.position(!this.begun && now.mode !== undefined);
    }
    if (isTravelling(now.mode)) {
      this.seenTravel = true;
      this.driveStartMs ??= now.nowMs;
      return this.position(!this.begun || this.isRoomChange(now.nowMs));
    }
    if (isCleaning(now.mode)) {
      if (this.begun && this.isRoomChange(now.nowMs)) {
        this.index++;
        this.cleanedMs = 0;
      }
      this.begun = true;
      this.interrupted = false;
      this.driveStartMs = undefined;
    }
    if (!this.seenTravel && this.byTime) this.advanceByTime();
    // Not cleaning yet and nothing else to go on: still setting off.
    return this.position(!this.begun && now.mode !== undefined && this.runningMs < 60_000);
  }

  private position(driving: boolean): RoomPosition {
    return { index: this.index, driving, reached: this.begun || !driving };
  }

  private isRoomChange(nowMs: number): boolean {
    if (this.driveStartMs === undefined || this.interrupted || this.index >= this.estimatesMs.length - 1) return false;
    const minimumMs = this.known[this.index] ? this.estimatesMs[this.index] * MIN_ROOM_SHARE : MIN_ROOM_MS;
    return nowMs - this.driveStartMs >= ROOM_CHANGE_DRIVE_MS && this.cleanedMs >= minimumMs;
  }

  private advanceByTime(): void {
    let leavesAtMs = 0;
    for (let i = 0; i < this.estimatesMs.length - 1; i++) {
      leavesAtMs += this.estimatesMs[i];
      if (this.runningMs < leavesAtMs) return;
      if (i + 1 > this.index) {
        this.index = i + 1;
        this.cleanedMs = 0;
      }
    }
  }
}

function isTravelling(mode: number | undefined): boolean {
  return mode !== undefined && (mode & TRAVELLING) !== 0;
}

function isCleaning(mode: number | undefined): boolean {
  return mode !== undefined && mode > 0 && !isTravelling(mode);
}
