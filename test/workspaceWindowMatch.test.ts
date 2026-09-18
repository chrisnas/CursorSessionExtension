import { describe, expect, it } from 'vitest';
import { workspaceFromRoots } from '../src/workspace';
import {
  pickCursorWindowsForWorkspace,
  titleMatchesWorkspace
} from '../src/workspaceWindowMatch';

describe('workspace window title matching', () => {
  it('matches titles ending with workspace label and " - Cursor"', () => {
    const workspace = workspaceFromRoots([String.raw`C:\dev\SessionExtension`]);
    expect(
      titleMatchesWorkspace('plan.md - SessionExtension - Cursor', workspace)
    ).toBe(true);
    expect(
      titleMatchesWorkspace('SessionExtension - Cursor', workspace)
    ).toBe(true);
    expect(titleMatchesWorkspace('Other - Cursor', workspace)).toBe(false);
  });

  it('returns a single listed window for an unambiguous workspace', () => {
    const workspace = workspaceFromRoots([String.raw`C:\dev\Repo`]);
    const matches = pickCursorWindowsForWorkspace(
      [
        { handle: '1', title: 'Repo - Cursor' },
        { handle: '2', title: 'Other - Cursor' }
      ],
      workspace
    );
    expect(matches).toEqual([{ handle: '1', title: 'Repo - Cursor' }]);
  });
});
