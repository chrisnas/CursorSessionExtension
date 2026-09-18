import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { WindowFocusOutcome } from './model';
import {
  asString,
  delay,
  errorMessage,
  isRecord
} from './util';
import type { WorkspaceInfo } from './model';
import {
  describeWorkspaceMatchFailure,
  pickCursorWindowsForWorkspace,
  type ListedCursorWindow
} from './workspaceWindowMatch';

export const NATIVE_FOCUS_STEPS = {
  enumWindows: '1. EnumWindows (list Cursor windows)',
  matchWorkspace: '2. Match workspace window title',
  setForeground: '3. SetForegroundWindow'
} as const;

export type NativeFocusHandleLookup =
  | { ok: true; handle: string; title: string }
  | { ok: false; step: string; detail: string };

interface ResolvedNativeWindow {
  handle: string;
  title: string;
}

export function formatNativeFocusStepFailure(
  step: string,
  detail: string
): string {
  return `Native focus failed at ${step}: ${detail}`;
}

export type NativeWindowAction = 'capture' | 'focus' | 'find' | 'list';

export interface NativeWindowHelperResponse {
  ok: boolean;
  handle?: string;
  processId?: number;
  title?: string;
  valid?: boolean;
  focused?: boolean;
  matchCount?: number;
  windows?: ListedCursorWindow[];
  message?: string;
  win32ErrorCode?: number;
  win32ErrorMessage?: string;
}

export type NativeWindowExecutor = (
  action: NativeWindowAction,
  argument?: string
) => Promise<NativeWindowHelperResponse>;

export type WorkspaceResolver = () => WorkspaceInfo | undefined;

export class WindowsNativeFocus {
  private readonly helperPath: string;
  private readonly execute: NativeWindowExecutor;
  private readonly usesPackagedHelper: boolean;
  private captureInFlight: Promise<boolean> | undefined;
  private resolveInFlight: Promise<boolean> | undefined;
  private ensureInFlight: Promise<boolean> | undefined;
  private windowHandle: string | undefined;

  public constructor(
    extensionPath: string,
    private readonly isFocused: () => boolean,
    private readonly log: (message: string) => void = () => undefined,
    execute?: NativeWindowExecutor,
    private readonly getWorkspace: WorkspaceResolver = () => undefined
  ) {
    this.helperPath = path.join(
      extensionPath,
      'resources',
      'cursor-session-window-focus.exe'
    );
    this.usesPackagedHelper = execute === undefined;
    this.execute =
      execute ??
      ((action, argument) => this.executeHelper(action, argument));
  }

  public get captured(): boolean {
    return this.windowHandle !== undefined;
  }

  // Populates the cached handle without requiring focus, so switching
  // works even for a window this user has never activated in this
  // session. The fast path is an instant foreground capture; the slow
  // path lists Cursor window titles and matches this workspace.
  public ensureHandle(): Promise<boolean> {
    if (this.windowHandle !== undefined) {
      return Promise.resolve(true);
    }
    if (this.ensureInFlight !== undefined) {
      return this.ensureInFlight;
    }
    const operation = (async (): Promise<boolean> => {
      if (await this.captureForegroundWindow()) {
        return true;
      }
      return this.resolveHandleByWorkspace();
    })();
    this.ensureInFlight = operation;
    void operation.finally(() => {
      if (this.ensureInFlight === operation) {
        this.ensureInFlight = undefined;
      }
    });
    return operation;
  }

  public captureForegroundWindow(): Promise<boolean> {
    if (this.windowHandle !== undefined) {
      return Promise.resolve(true);
    }
    if (!this.isFocused()) {
      return Promise.resolve(false);
    }
    if (this.captureInFlight !== undefined) {
      return this.captureInFlight;
    }

    const operation = this.capture();
    this.captureInFlight = operation;
    void operation.finally(() => {
      if (this.captureInFlight === operation) {
        this.captureInFlight = undefined;
      }
    });
    return operation;
  }

  public resolveHandleByWorkspace(): Promise<boolean> {
    if (this.windowHandle !== undefined) {
      return Promise.resolve(true);
    }
    if (this.resolveInFlight !== undefined) {
      return this.resolveInFlight;
    }
    const operation = this.resolveByWorkspace();
    this.resolveInFlight = operation;
    void operation.finally(() => {
      if (this.resolveInFlight === operation) {
        this.resolveInFlight = undefined;
      }
    });
    return operation;
  }

  // Lists Cursor main windows and matches the workspace title suffix
  // "<workspace> - Cursor", then SetForegroundWindow from this process.
  public async focusExternalWorkspace(
    workspace: WorkspaceInfo
  ): Promise<WindowFocusOutcome> {
    const lookup = await this.lookupHandleViaWorkspace(workspace);
    if (!lookup.ok) {
      return {
        kind: 'unsupported',
        message: formatNativeFocusStepFailure(
          lookup.step,
          lookup.detail
        )
      };
    }
    return this.focusResolvedHandle(
      { handle: lookup.handle, title: lookup.title },
      false
    );
  }

  public async focusCapturedWindow(): Promise<WindowFocusOutcome> {
    if (this.isFocused()) {
      return { kind: 'focused' };
    }
    if (this.captureInFlight !== undefined) {
      await this.captureInFlight;
    }
    if (this.resolveInFlight !== undefined) {
      await this.resolveInFlight;
    }
    if (this.windowHandle === undefined) {
      const workspace = this.getWorkspace();
      if (workspace === undefined) {
        return {
          kind: 'unsupported',
          message: formatNativeFocusStepFailure(
            NATIVE_FOCUS_STEPS.matchWorkspace,
            'This Cursor window has no folder workspace to match against native window titles.'
          )
        };
      }
      const lookup = await this.lookupHandleViaWorkspace(workspace);
      if (lookup.ok) {
        this.windowHandle = lookup.handle;
      } else {
        return {
          kind: 'unsupported',
          message: formatNativeFocusStepFailure(
            lookup.step,
            lookup.detail
          )
        };
      }
    }

    return this.focusResolvedHandle(
      {
        handle: this.windowHandle!,
        title: '(cached handle)'
      },
      true
    );
  }

  // Enumerates every visible Cursor.exe main window on the machine (titles
  // ending in " - Cursor"). Used to count untracked Cursor windows without
  // shelling out to `cursor --status`. Returns undefined when the native helper
  // is unavailable so callers can report an inconclusive probe.
  public async listCursorWindows(): Promise<
    readonly ListedCursorWindow[] | undefined
  > {
    if (this.usesPackagedHelper) {
      try {
        await access(this.helperPath);
      } catch {
        return undefined;
      }
    }
    let response: NativeWindowHelperResponse;
    try {
      response = await this.execute('list');
    } catch {
      return undefined;
    }
    return response.ok ? response.windows ?? [] : undefined;
  }

  private async focusResolvedHandle(
    resolved: ResolvedNativeWindow,
    verifyLocalFocus: boolean
  ): Promise<WindowFocusOutcome> {
    const failFocus = (detail: string): WindowFocusOutcome => ({
      kind: 'failed',
      message: formatNativeFocusStepFailure(
        NATIVE_FOCUS_STEPS.setForeground,
        detail
      )
    });

    let response: NativeWindowHelperResponse;
    try {
      response = await this.execute('focus', resolved.handle);
    } catch (error) {
      return failFocus(
        `The native focus helper could not run: ${errorMessage(error)}`
      );
    }
    if (!response.ok) {
      return failFocus(
        formatHelperMessage(
          response.message ?? 'The native focus helper rejected the request.',
          response
        )
      );
    }
    if (response.valid === false) {
      if (verifyLocalFocus) {
        this.windowHandle = undefined;
      }
      return failFocus(
        formatHelperMessage(
          response.message ??
            `HWND ${resolved.handle} is no longer a valid window.`,
          response
        )
      );
    }
    if (response.focused === true) {
      return { kind: 'focused' };
    }

    if (!verifyLocalFocus) {
      return failFocus(
        formatHelperMessage(
          response.message ??
            `HWND ${resolved.handle} ("${resolved.title}") was not activated.`,
          response
        )
      );
    }

    for (let attempt = 0; attempt < 20; attempt++) {
      if (this.isFocused()) {
        return { kind: 'focused' };
      }
      await delay(100);
    }
    return failFocus(
      formatHelperMessage(
        response.message ??
          `HWND ${resolved.handle} was not reported as focused by this extension host.`,
        response
      )
    );
  }

  private async capture(): Promise<boolean> {
    try {
      const response = await this.execute('capture');
      if (
        !response.ok ||
        !validHandle(response.handle) ||
        !this.isFocused()
      ) {
        if (!response.ok && response.message !== undefined) {
          this.log(
            `Could not capture this Cursor window handle: ${response.message}`
          );
        }
        return false;
      }
      this.windowHandle = response.handle;
      this.log(
        `Captured native Cursor window ${response.handle}${
          response.title === undefined ? '' : ` (${response.title})`
        }.`
      );
      return true;
    } catch (error) {
      this.log(
        `Could not capture this Cursor window handle: ${errorMessage(error)}`
      );
      return false;
    }
  }

  private async resolveByWorkspace(): Promise<boolean> {
    const workspace = this.getWorkspace();
    if (workspace === undefined) {
      return false;
    }
    const lookup = await this.lookupHandleViaWorkspace(workspace);
    if (!lookup.ok) {
      this.log(
        formatNativeFocusStepFailure(lookup.step, lookup.detail)
      );
      return false;
    }
    this.windowHandle = lookup.handle;
    this.log(
      `Resolved native Cursor window ${lookup.handle} via workspace title ("${lookup.title}").`
    );
    return true;
  }

  private async lookupHandleViaWorkspace(
    workspace: WorkspaceInfo
  ): Promise<NativeFocusHandleLookup> {
    if (this.usesPackagedHelper) {
      try {
        await access(this.helperPath);
      } catch {
        const detail = `The native helper was not found at ${this.helperPath}. Reinstall or rebuild the extension.`;
        this.log(
          formatNativeFocusStepFailure(NATIVE_FOCUS_STEPS.enumWindows, detail)
        );
        return {
          ok: false,
          step: NATIVE_FOCUS_STEPS.enumWindows,
          detail
        };
      }
    }

    let response: NativeWindowHelperResponse;
    try {
      response = await this.execute('list');
    } catch (error) {
      const detail = errorMessage(error);
      this.log(
        formatNativeFocusStepFailure(NATIVE_FOCUS_STEPS.enumWindows, detail)
      );
      return {
        ok: false,
        step: NATIVE_FOCUS_STEPS.enumWindows,
        detail
      };
    }
    if (!response.ok) {
      const detail = formatHelperMessage(
        response.message ?? 'The native helper rejected the list request.',
        response
      );
      this.log(
        formatNativeFocusStepFailure(NATIVE_FOCUS_STEPS.enumWindows, detail)
      );
      return {
        ok: false,
        step: NATIVE_FOCUS_STEPS.enumWindows,
        detail
      };
    }

    const windows = response.windows ?? [];
    const matches = pickCursorWindowsForWorkspace(windows, workspace);
    if (matches.length !== 1 || !validHandle(matches[0]?.handle)) {
      const detail = describeWorkspaceMatchFailure(
        workspace,
        windows,
        matches
      );
      this.log(
        formatNativeFocusStepFailure(
          NATIVE_FOCUS_STEPS.matchWorkspace,
          detail
        )
      );
      return {
        ok: false,
        step: NATIVE_FOCUS_STEPS.matchWorkspace,
        detail
      };
    }

    const match = matches[0]!;
    this.log(
      `Matched workspace "${workspace.label}" to native window "${match.title}" (HWND ${match.handle}).`
    );
    return { handle: match.handle, title: match.title, ok: true };
  }

  private async executeHelper(
    action: NativeWindowAction,
    argument?: string
  ): Promise<NativeWindowHelperResponse> {
    const arguments_: string[] = [action];
    if (argument !== undefined) {
      arguments_.push(argument);
    }
    const output = await executeFile(
      this.helperPath,
      arguments_,
      4_000,
      action === 'list' ? 512 * 1024 : 64 * 1024
    );
    const response = parseHelperOutput(output);
    if (response === undefined) {
      throw new Error(
        'The Windows native focus helper returned an invalid response.'
      );
    }
    return response;
  }

}

export function parseHelperOutput(
  output: string
): NativeWindowHelperResponse | undefined {
  const line = output
    .split(/\r?\n/)
    .map(item => item.trim())
    .filter(Boolean)
    .at(-1);
  if (line === undefined) {
    return undefined;
  }

  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') {
    return undefined;
  }

  const handle = asString(value['handle']);
  const title = asString(value['title']);
  const message = asString(value['message']);
  const processId =
    typeof value['processId'] === 'number' &&
    Number.isSafeInteger(value['processId'])
      ? value['processId']
      : undefined;
  const valid =
    typeof value['valid'] === 'boolean'
      ? value['valid']
      : undefined;
  const focused =
    typeof value['focused'] === 'boolean'
      ? value['focused']
      : undefined;
  const matchCount =
    typeof value['matchCount'] === 'number' &&
    Number.isSafeInteger(value['matchCount'])
      ? value['matchCount']
      : undefined;
  const win32ErrorCode =
    typeof value['win32ErrorCode'] === 'number' &&
    Number.isSafeInteger(value['win32ErrorCode'])
      ? value['win32ErrorCode']
      : undefined;
  const win32ErrorMessage = asString(value['win32ErrorMessage']);
  const windows = parseListedWindows(value['windows']);
  return {
    ok: value['ok'],
    ...(handle === undefined ? {} : { handle }),
    ...(processId === undefined ? {} : { processId }),
    ...(title === undefined ? {} : { title }),
    ...(valid === undefined ? {} : { valid }),
    ...(focused === undefined ? {} : { focused }),
    ...(matchCount === undefined ? {} : { matchCount }),
    ...(windows === undefined ? {} : { windows }),
    ...(message === undefined ? {} : { message }),
    ...(win32ErrorCode === undefined ? {} : { win32ErrorCode }),
    ...(win32ErrorMessage === undefined ? {} : { win32ErrorMessage })
  };
}

function parseListedWindows(
  value: unknown
): ListedCursorWindow[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const windows: ListedCursorWindow[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    const handle = asString(item['handle']);
    const title = asString(item['title']);
    if (
      handle === undefined ||
      title === undefined ||
      !validHandle(handle)
    ) {
      continue;
    }
    windows.push({ handle, title });
  }
  return windows;
}

export function formatHelperMessage(
  message: string,
  response: Pick<
    NativeWindowHelperResponse,
    'win32ErrorCode' | 'win32ErrorMessage'
  >
): string {
  if (
    response.win32ErrorCode === undefined ||
    response.win32ErrorCode === 0
  ) {
    return message;
  }
  const detail =
    response.win32ErrorMessage ??
    `Win32 error ${response.win32ErrorCode}`;
  return `${message} (Win32 ${response.win32ErrorCode}: ${detail})`;
}

function validHandle(value: string | undefined): value is string {
  if (value === undefined || !/^[1-9]\d{0,19}$/.test(value)) {
    return false;
  }
  try {
    return BigInt(value) > 0n;
  } catch {
    return false;
  }
}

function executeFile(
  executable: string,
  arguments_: string[],
  timeout: number,
  maxBuffer = 64 * 1024
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      arguments_,
      {
        windowsHide: true,
        timeout,
        maxBuffer,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const detail = stderr.trim();
        reject(
          new Error(detail.length > 0 ? detail : error.message)
        );
      }
    );
  });
}

