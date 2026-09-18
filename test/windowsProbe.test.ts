import { describe, expect, it } from 'vitest';
import {
  explainWindowTitleLookupFailure,
  findWindowTitleForPid,
  parseCursorStatus
} from '../src/windowsProbe';

const statusTree = [
  'CPU %\tMem MB\tPID\tProcess',
  '    0\t   255\t 34500\tcursor main',
  '    0\t   129\t  8088\textensionHost [1]',
  '    0\t   200\t  9424\textensionHost [2]',
  '    3\t   672\t 15952\textensionHost [8]',
  '    0\t   280\t 16768\twindow [1] (chrisnas.github.io - Cursor)',
  '    0\t   489\t 33576\twindow [4] (ref_chain - Cursor)',
  '    3\t   672\t 57864\twindow [8] (plan.md - SessionExtension - Cursor)'
].join('\n');

describe('cursor --status parser', () => {
  it('counts only process-tree window rows and extracts the version', () => {
    const output = `
Version:          Cursor 3.19.7 (commit)
CPU % Mem MB PID Process
  0  100  100 window [1] (Repo one - Cursor)
  0  100  200 window [2] (Repo two - Cursor)
Workspace Stats:
|  Window (Repo one - Cursor)
|  Window (Repo two - Cursor)
`;

    expect(parseCursorStatus(output)).toEqual({
      windowCount: 2,
      version: '3.19.7'
    });
  });

  it('returns zero for localized or unsupported output', () => {
    expect(parseCursorStatus('unknown format')).toEqual({
      windowCount: 0,
      version: undefined
    });
  });
});

describe('window title lookup by extension-host pid', () => {
  it('maps an extension-host pid to its window title', () => {
    expect(findWindowTitleForPid(statusTree, 15952)).toBe(
      'plan.md - SessionExtension - Cursor'
    );
  });

  it('returns undefined when the pid is not an extension host', () => {
    expect(findWindowTitleForPid(statusTree, 34500)).toBeUndefined();
    expect(findWindowTitleForPid(statusTree, 999999)).toBeUndefined();
  });

  it('returns undefined when no window row matches the ordinal', () => {
    const withoutWindow = statusTree
      .split('\n')
      .filter(line => !line.includes('window [8]'))
      .join('\n');
    expect(findWindowTitleForPid(withoutWindow, 15952)).toBeUndefined();
    expect(explainWindowTitleLookupFailure(withoutWindow, 15952)).toContain(
      'window [8]'
    );
  });
});
