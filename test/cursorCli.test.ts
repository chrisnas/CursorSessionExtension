import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cursorStatusExecutableCandidates } from '../src/cursorCli';

describe('Cursor CLI resolution', () => {
  it('orders bundled CLI candidates before PATH cursor', () => {
    const appRoot = String.raw`C:\Apps\Cursor\resources\app`;
    const candidates = cursorStatusExecutableCandidates({
      VSCODE_APP_ROOT: appRoot,
      LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local`
    });
    expect(candidates[0]).toBe(path.join(appRoot, 'bin', 'cursor.cmd'));
    expect(candidates[1]).toBe(path.join(appRoot, 'bin', 'cursor'));
    expect(candidates[2]).toBe(
      path.join(
        String.raw`C:\Users\me\AppData\Local`,
        'Programs',
        'cursor',
        'resources',
        'app',
        'bin',
        'cursor.cmd'
      )
    );
    expect(candidates.at(-1)).toBe('cursor');
  });
});
