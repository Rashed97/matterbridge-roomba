/**
 * Maps Roomba states to Matter cluster values for RvcRunMode,
 * RvcOperationalState, and PowerSource.
 */

import { dockErrorFor, DockError, isOnDockState } from './dockState.js';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import type { RoombaStatus } from './roombaConnection.js';

// --- Run Mode IDs ---
export const RUN_MODE_IDLE = 1;
export const RUN_MODE_CLEANING = 2;
export const RUN_MODE_MAPPING = 3;

// --- Clean Mode IDs ---
// Matter spec: mode IDs are arbitrary uint8; what matters for controller UX is the
// `modeTags` carried on each entry. We pick stable IDs so config references stay
// valid across plugin restarts. Each vacuum-capable mode has a "cleaning preset"
// the plugin applies to the robot via `applyCleaningPreset` before starting a clean.
export const CLEAN_MODE_VACUUM = 1; // default behavior: Auto boost + Auto passes
export const CLEAN_MODE_MOP = 2;
export const CLEAN_MODE_VACUUM_AND_MOP = 3;
export const CLEAN_MODE_DEEP_CLEAN = 4; // Performance boost + Two passes
export const CLEAN_MODE_MAX = 5; // Performance boost + Auto passes
export const CLEAN_MODE_QUICK = 6; // Eco boost + One pass
export const CLEAN_MODE_DEEP_MOP = 7; // Braava: more overlap between passes

/**
 * Map Roomba status to a Matter RvcRunMode mode ID. Roomba reports a training
 * mission via `cleanMissionStatus.cycle === 'train'` — distinguish from normal
 * cleaning so controllers show the right run-mode pill.
 */
export function statusToRunMode(status: RoombaStatus): number {
  if (status.cycle === 'train') return RUN_MODE_MAPPING;
  // RunMode reflects what the user asked for and stays Cleaning for the whole
  // mission — through pauses, mid-mission trips home to recharge or after a
  // Skip (`hmMidMsn`), and the final return to the dock (`hmPostMsn`).
  // OperationalState carries the moment-to-moment phase. Keying this on
  // `running` instead used to flip the controller's "Cleaning" affordance
  // off every time the robot paused or headed home mid-mission.
  if (status.missionInProgress) return RUN_MODE_CLEANING;
  return RUN_MODE_IDLE;
}

/**
 * After "Send to Dock" the robot keeps its mission open (paused) until the
 * plugin ends it on the dock and the robot confirms, 20-35 s in all. Reporting
 * that as a mission that is charging makes Apple Home say "Charging, resume
 * cleaning later". The user asked for the end, so once it is on the dock,
 * report the mission as over.
 */
export function hideEndedMission(status: RoombaStatus, endRequested: boolean): RoombaStatus {
  if (!endRequested || !status.docked) return status;
  return { ...status, missionInProgress: false, cycle: 'none' };
}

/**
 * Map Roomba status to a Matter RvcOperationalState. Error exactly when
 * `statusToError` has something to report; otherwise what the robot is doing.
 */
export function statusToOperationalState(status: RoombaStatus, error = statusToError(status)): number {
  const State = RvcOperationalState.OperationalState;
  if (error.errorStateId !== RvcOperationalState.ErrorState.NoError) return State.Error;
  if (status.running) {
    if (status.missionInProgress) return State.Running;
    // `run` without a mission isn't cleaning: a dock rinsing its basin, or a
    // robot that was just picked up or woken.
    return isOnDockState(status.dockState) ? State.Docked : State.Stopped;
  }
  if (status.paused) return State.Paused;
  if (status.docking) return State.SeekingCharger;
  switch (status.phase) {
    case 'evac':
      return State.EmptyingDustBin;
    case 'padWash':
      return State.CleaningMop;
    case 'refill':
      return State.FillingWaterTank;
  }
  if (status.charging) {
    // Mid-mission recharges are Charging even at 100%: the robot isn't done.
    return status.missionInProgress || status.batteryLevel < 100 ? State.Charging : State.Docked;
  }
  if (status.docked) return State.Docked;
  // Idle ON THE FLOOR (`phase=stop` with no mission), e.g. a cancelled mission
  // left it where it was. Not Docked: that would say it's home when it isn't.
  return State.Stopped;
}

/**
 * The Matter error to report for a robot status, most urgent first. Matter
 * requires OperationalState to be Error whenever an error is raised (matter.js
 * forces it), so anything that doesn't stop the robot waits until it is idle.
 */
export function statusToError(
  status: RoombaStatus,
  opts: { hasTank?: boolean } = {},
): RvcOperationalState.ErrorStateStruct {
  if (status.errorCode !== 0) return errorCodeToMatterError(status.errorCode);
  if (status.stuck) return errorCodeToMatterError(1);
  if (status.running || status.docking) return errorCodeToMatterError(0);
  // On the dock mid-clean, or anywhere mid-clean with a self-emptying dock, a
  // full bin may be about to be emptied, and the flag flickers on for a few
  // seconds as it is. Wait until the clean is over.
  const mayStillEmpty = status.phase === 'evac' || (status.missionInProgress && (status.docked || status.selfEmptying));
  const binFull = status.binFull && !mayStillEmpty;
  const tankEmpty = opts.hasTank === true && status.tankLevel === 0 && status.phase !== 'refill';
  if (!status.missionInProgress) {
    const dockError = dockErrorFor(status.dockState);
    if (dockError) return dockError;
  }
  return errorCodeToMatterError(0, { binFull, tankEmpty });
}

/**
 * Map Roomba error code to a Matter ErrorState.
 */
/**
 * Map a Roomba error code (plus an optional bin-full / tank signals) to a Matter
 * RVC error state. Roomba emits dozens of internal error codes; Matter's RVC cluster
 * has a much smaller enum, so many codes collapse onto `Stuck` /
 * `UnableToCompleteOperation`. The specific RVC codes (DustBinFull, WaterTankEmpty,
 * FailedToFindChargedDock, MopCleaningPadMissing) light up dedicated UI in Apple
 * Home / Google Home / Home Assistant — worth mapping accurately.
 *
 * NOTE: `errorStateLabel` / `errorStateDetails` are only permitted for manufacturer-
 * specific error IDs (>= 128) per the Matter spec. For the standard RVC IDs used
 * below we omit those fields.
 *
 * Roomba error code reference:
 *   https://homesupport.irobot.com/s/article/9149
 */
export function errorCodeToMatterError(
  errorCode: number,
  opts: { binFull?: boolean; tankEmpty?: boolean } = {},
): RvcOperationalState.ErrorStateStruct {
  // matter.js PATCHES struct-valued attributes rather than replacing them, so
  // writing `{ errorStateId: 67 }` keeps whatever `errorStateDetails` was
  // there before. matterbridge seeds the cluster with 'Fully operational',
  // which then rode along inside a DustBinFull OperationalError event
  // ("Dust bin full / Fully operational"). In a matter.js patch an explicit
  // `undefined` deletes the optional field, so always clear both — they're
  // only permitted for manufacturer-specific ids (>= 128) anyway.
  return {
    errorStateLabel: undefined,
    errorStateDetails: undefined,
    ...mapErrorCode(errorCode, opts),
  };
}

function mapErrorCode(
  errorCode: number,
  opts: { binFull?: boolean; tankEmpty?: boolean },
): RvcOperationalState.ErrorStateStruct {
  // "No Matter error code" → fall through to the augmentation below so we can
  // surface bin/tank signals that Roomba reports orthogonally to `error`.
  if (errorCode === 0) {
    if (opts.binFull) return { errorStateId: RvcOperationalState.ErrorState.DustBinFull };
    if (opts.tankEmpty) return { errorStateId: RvcOperationalState.ErrorState.WaterTankEmpty };
    return { errorStateId: RvcOperationalState.ErrorState.NoError };
  }

  switch (errorCode) {
    // Wheel / drive stalls → WheelsJammed (dedicated Matter 1.4 state).
    case 7: // Left wheel stall
    case 8: // Right wheel stall
      return { errorStateId: RvcOperationalState.ErrorState.WheelsJammed };

    // Brush stalls → BrushJammed (dedicated Matter 1.4 state).
    case 10: // Side brush stall
    case 11: // Main brush stall
    case 12: // Side brush stall (alt)
    case 34: // Brush stall (j-series variant)
      return { errorStateId: RvcOperationalState.ErrorState.BrushJammed };

    // Navigation / sensors — occluded or confused.
    case 17: // Navigation problem
    case 22: // Sensor dirty
    case 54: // Navigation hardware
      return { errorStateId: RvcOperationalState.ErrorState.NavigationSensorObscured };

    // Room-target-specific routing failures (happens on zone cleans only).
    case 73: // Cannot reach target area (some firmware)
      return { errorStateId: RvcOperationalState.ErrorState.CannotReachTargetArea };

    // General stuck (wheels hanging, bumper, cliff, uneven surface).
    case 1: // Left wheel hanging
    case 2: // Right wheel hanging
    case 3: // Left bump stuck
    case 4: // Right bump stuck
    case 6: // Cliff sensor
    case 9: // Bumper stuck
    case 13: // Uneven surface
    case 31: // Stuck / cliff
    case 43: // "Stuck and needs assistance. Please move to a new area" (near the dock)
    case 52: // Stuck pico
      return { errorStateId: RvcOperationalState.ErrorState.Stuck };

    // Bin
    case 15: // Bin full
      return { errorStateId: RvcOperationalState.ErrorState.DustBinFull };
    case 16: // Bin not detected (evac station sometimes)
    case 25: // Bin removed mid-mission
      return { errorStateId: RvcOperationalState.ErrorState.DustBinMissing };

    // Water tank (m-series / combo models). Roomba's internal codes line up
    // numerically with Matter's enum here by coincidence.
    case 68: // Water tank empty
      return { errorStateId: RvcOperationalState.ErrorState.WaterTankEmpty };
    case 69: // Water tank missing
      return { errorStateId: RvcOperationalState.ErrorState.WaterTankMissing };
    case 70: // Water tank lid open
      return { errorStateId: RvcOperationalState.ErrorState.WaterTankLidOpen };
    case 71: // Mop cleaning pad missing
      return { errorStateId: RvcOperationalState.ErrorState.MopCleaningPadMissing };

    case 36: // Bin still full after emptying into the dock
      return {
        errorStateId: DockError.BinNotEmptied,
        errorStateLabel: "Bin didn't empty into dock",
        errorStateDetails: 'Clear the bin and the suction ports (code 36)',
      };

    case 104: // On the dock but getting no current: dock unplugged, or dirty contacts
      return {
        errorStateId: DockError.NoPower,
        errorStateLabel: 'No power from dock',
        errorStateDetails: 'Check the dock plug and the contacts (code 104)',
      };

    // Battery / docking
    case 14: // Battery too low
    case 46: // Low battery near dock
      return { errorStateId: RvcOperationalState.ErrorState.LowBattery };
    case 19: // Undocking failed
    case 20: // Robot can't get back to the dock
    case 21: // Dock not found
    case 1010: // j-series: can no longer detect or reach the dock during a mission
      return { errorStateId: RvcOperationalState.ErrorState.FailedToFindChargingDock };

    // Catch-all for internal / hardware / cancellation errors.
    case 5: // Internal error
    case 18: // Hardware problem
    case 38: // Communication error
    case 41: // Mission cancelled
    case 42: // Short mission
    default:
      return { errorStateId: RvcOperationalState.ErrorState.UnableToCompleteOperation };
  }
}

/**
 * Map battery level to PowerSource charge level.
 */
export function batteryToChargeLevel(batteryPct: number): number {
  // 0 = Ok, 1 = Warning, 2 = Critical (from PowerSource.BatChargeLevel)
  if (batteryPct >= 60) return 0;
  if (batteryPct >= 20) return 1;
  return 2;
}
