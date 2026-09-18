import { describe, expect, it, vi } from 'vitest';
import { workspaceFromRoots } from '../src/workspace';
import {
  formatHelperMessage,
  parseHelperOutput,
  WindowsNativeFocus,
  type NativeWindowAction
} from '../src/windowsNativeFocus';

const repoWorkspace = workspaceFromRoots([String.raw`C:\dev\SessionExtension`]);

describe('Windows native window focus', () => {
  it('captures this instance while focused and reuses its exact HWND', async () => {
    let focused = true;
    const execute = vi.fn(
      async (action: NativeWindowAction, handle?: string) => {
        if (action === 'capture') {
          return {
            ok: true,
            handle: '123456',
            processId: 42,
            title: 'Repository - Cursor'
          };
        }
        expect(handle).toBe('123456');
        focused = true;
        return { ok: true, valid: true, focused: true };
      }
    );
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => focused,
      undefined,
      execute
    );

    await expect(focus.captureForegroundWindow()).resolves.toBe(true);
    expect(focus.captured).toBe(true);
    focused = false;

    await expect(focus.focusCapturedWindow()).resolves.toEqual({
      kind: 'focused'
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('discards a capture when this instance loses focus during probing', async () => {
    let focused = true;
    const execute = vi.fn(async (action: NativeWindowAction) => {
      if (action === 'capture') {
        focused = false;
        return { ok: true, handle: '123456' };
      }
      if (action === 'list') {
        return { ok: true, windows: [] };
      }
      return { ok: false, message: 'unexpected' };
    });
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => focused,
      undefined,
      execute,
      () => repoWorkspace
    );

    await expect(focus.captureForegroundWindow()).resolves.toBe(false);
    expect(focus.captured).toBe(false);
    await expect(focus.focusCapturedWindow()).resolves.toMatchObject({
      kind: 'unsupported',
      message: expect.stringMatching(/Native focus failed at 2\. Match workspace/)
    });
  });

  it('forgets a stale HWND reported by Windows', async () => {
    let focused = true;
    const execute = vi.fn(async (action: NativeWindowAction) =>
      action === 'capture'
        ? { ok: true, handle: '123456' }
        : {
            ok: true,
            valid: false,
            focused: false,
            message: 'stale'
          }
    );
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => focused,
      undefined,
      execute
    );

    await focus.captureForegroundWindow();
    focused = false;
    await expect(focus.focusCapturedWindow()).resolves.toEqual({
      kind: 'failed',
      message: 'Native focus failed at 3. SetForegroundWindow: stale'
    });
    expect(focus.captured).toBe(false);
  });

  it('resolves and focuses via workspace title when never focused', async () => {
    let focused = false;
    const execute = vi.fn(async (action: NativeWindowAction, argument?: string) => {
      if (action === 'list') {
        return {
          ok: true,
          windows: [
            {
              handle: '99',
              title: 'Repo - SessionExtension - Cursor'
            }
          ]
        };
      }
      if (action === 'focus') {
        expect(argument).toBe('99');
        focused = true;
        return { ok: true, valid: true, focused: true };
      }
      return { ok: false, message: 'unexpected capture' };
    });
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => focused,
      undefined,
      execute,
      () => repoWorkspace
    );

    await expect(focus.focusCapturedWindow()).resolves.toEqual({
      kind: 'focused'
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(focus.captured).toBe(true);
  });

  it('does not switch when several windows match the workspace', async () => {
    const execute = vi.fn(async (action: NativeWindowAction) =>
      action === 'list'
        ? {
            ok: true,
            windows: [
              { handle: '1', title: 'SessionExtension - Cursor' },
              { handle: '2', title: 'plan - SessionExtension - Cursor' }
            ]
          }
        : { ok: false, message: 'unexpected' }
    );
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => false,
      undefined,
      execute,
      () => repoWorkspace
    );

    await expect(focus.focusCapturedWindow()).resolves.toMatchObject({
      kind: 'unsupported',
      message: expect.stringMatching(/Native focus failed at 2\. Match workspace/)
    });
    expect(focus.captured).toBe(false);
    expect(
      execute.mock.calls.some(call => call[0] === 'focus')
    ).toBe(false);
  });

  it('focuses another workspace from the requester via list and title match', async () => {
    const execute = vi.fn(async (action: NativeWindowAction, argument?: string) => {
      if (action === 'list') {
        return {
          ok: true,
          windows: [{ handle: '77', title: 'Other - Cursor' }]
        };
      }
      if (action === 'focus') {
        expect(argument).toBe('77');
        return { ok: true, valid: true, focused: true };
      }
      return { ok: false, message: 'unexpected' };
    });
    const otherWorkspace = workspaceFromRoots([String.raw`C:\dev\Other`]);
    const focus = new WindowsNativeFocus(
      String.raw`C:\storage`,
      () => true,
      undefined,
      execute
    );

    await expect(focus.focusExternalWorkspace(otherWorkspace)).resolves.toEqual({
      kind: 'focused'
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('includes Win32 error details in helper messages', () => {
    expect(
      formatHelperMessage('SetForegroundWindow returned false.', {
        win32ErrorCode: 5,
        win32ErrorMessage: 'Access is denied.'
      })
    ).toBe(
      'SetForegroundWindow returned false. (Win32 5: Access is denied.)'
    );
    expect(
      parseHelperOutput(
        '{"ok":false,"message":"EnumWindows returned false.","win32ErrorCode":87,"win32ErrorMessage":"The parameter is incorrect."}'
      )
    ).toMatchObject({
      ok: false,
      win32ErrorCode: 87,
      win32ErrorMessage: 'The parameter is incorrect.'
    });
  });

  it('parses listed Cursor windows from the helper response', () => {
    expect(
      parseHelperOutput(
        '{"ok":true,"windows":[{"handle":"123","title":"Repo - Cursor"}]}'
      )
    ).toMatchObject({
      ok: true,
      windows: [{ handle: '123', title: 'Repo - Cursor' }]
    });
  });
});
