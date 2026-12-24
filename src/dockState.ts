/**
 * Problems reported by the dock itself (`dock.state`), as Matter errors.
 *
 * A full or missing bag is reported as Matter's standard DustBinFull or
 * DustBinMissing, with `errorStateDetails` saying it is the dock's bag: Apple
 * Home only names errors it knows and shows "Unknown Error" for the rest.
 * Faults with no standard equivalent use the range reserved for manufacturers,
 * 0x80-0xBF, with the required `errorStateLabel`.
 *
 * iRobot doesn't document the codes. The ones named here are read the same way
 * by several independent projects; other 350-399 codes are reported by number.
 */

import { RvcOperationalState } from 'matterbridge/matter/clusters';

export const DockError = {
  Clogged: 0x82,
  NotSealing: 0x83,
  CannotCommunicate: 0x84,
  /** The robot's own error 36: its bin was still full after emptying. */
  BinNotEmptied: 0x85,
  /** The robot's own error 104: on the dock, but no current. */
  NoPower: 0x86,
  Other: 0x8f,
} as const;

const { DustBinMissing, DustBinFull } = RvcOperationalState.ErrorState;

/** Matter only allows a label on manufacturer-specific errors. */
const DOCK_ERRORS: Record<number, [id: number, label: string | undefined, details: string]> = {
  350: [DustBinMissing, undefined, 'Dock bag missing: put one in and close the lid'],
  351: [DockError.Clogged, 'Dock clogged', 'Clear the dock and robot suction ports'],
  352: [DockError.NotSealing, 'Dock not sealing', 'Check the dock lid and the robot position'],
  353: [DustBinFull, undefined, 'Dock bag full: replace it'],
  360: [DockError.CannotCommunicate, 'Dock not responding', 'Clean the contacts and re-dock the robot'],
};

/** `dock.state` values seen only while the robot is on the dock. */
export function isOnDockState(code: number | undefined): boolean {
  return code !== undefined && code >= 301 && code <= 304;
}

const DOCK_CHECK_MS = 15 * 60_000;
const DOCK_RECHECK_MS = 60_000;

/**
 * Whether to ask the dock how it is doing. It never reports on its own that a
 * bag was taken out or put back (confirmed on a j8), and otherwise only
 * notices when it next empties the robot. Asking doesn't run the dock's motor.
 */
export function shouldQueryDock(
  status: { selfEmptying: boolean; charging: boolean; missionInProgress: boolean; dockState?: number },
  sinceLastMs: number,
): boolean {
  if (!status.selfEmptying || !status.charging || status.missionInProgress) return false;
  return sinceLastMs >= (dockErrorFor(status.dockState) ? DOCK_RECHECK_MS : DOCK_CHECK_MS);
}

/** The Matter error for a `dock.state` code, or undefined if it isn't a fault. */
export function dockErrorFor(code: number | undefined): RvcOperationalState.ErrorStateStruct | undefined {
  // 355 is read as "bag almost full": a hint, not something that's wrong yet.
  if (code === undefined || code < 350 || code > 399 || code === 355) return undefined;
  const [errorStateId, errorStateLabel, details] = DOCK_ERRORS[code] ?? [
    DockError.Other,
    'Dock needs attention',
    'Check the iRobot app',
  ];
  return { errorStateId, errorStateLabel, errorStateDetails: `${details} (code ${code})` };
}
