import type { MachineStatus } from './model';
import { errorMessage } from './util';
import type { ListedCursorWindow } from './workspaceWindowMatch';

export type CursorWindowLister = () => Promise<
  readonly ListedCursorWindow[] | undefined
>;

// Counts the Cursor editor windows currently open on the machine by enumerating
// native top-level windows (via the packaged helper's `list` action) instead of
// shelling out to `cursor --status`. The count lets the catalog tell a genuinely
// closed session apart from one living in a Cursor window this extension has not
// tracked yet.
export async function probeCursorWindows(
  listWindows: CursorWindowLister
): Promise<MachineStatus> {
  const observedAt = Date.now();
  let windows: readonly ListedCursorWindow[] | undefined;
  try {
    windows = await listWindows();
  } catch (error) {
    return {
      schemaVersion: 1,
      observedAt,
      cursorRunning: false,
      probe: 'unavailable',
      warning: errorMessage(error)
    };
  }

  if (windows === undefined) {
    return {
      schemaVersion: 1,
      observedAt,
      cursorRunning: false,
      probe: 'unavailable'
    };
  }

  return {
    schemaVersion: 1,
    observedAt,
    cursorRunning: windows.length > 0,
    reportedWindowCount: windows.length,
    probe: 'native-window-list'
  };
}
