import { execFile } from 'node:child_process';
import { runCursorStatus } from './cursorCli';
import type { MachineStatus } from './model';

export async function probeCursorWindows(): Promise<MachineStatus> {
  const observedAt = Date.now();
  try {
    const output = await runCursorStatus(45_000);
    const parsed = parseCursorStatus(output);
    if (parsed.windowCount > 0 || parsed.version !== undefined) {
      return {
        schemaVersion: 1,
        observedAt,
        cursorRunning: true,
        reportedWindowCount: parsed.windowCount,
        probe: 'cursor-status',
        cursorVersion: parsed.version
      };
    }
  } catch {
    // Fall through to a cheaper process-presence probe.
  }

  try {
    const output = await execute(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-CimInstance Win32_Process -Filter \"Name = 'Cursor.exe'\" | Select-Object -First 1 -ExpandProperty ProcessId)"
      ],
      8_000
    );
    return {
      schemaVersion: 1,
      observedAt,
      cursorRunning: /\d+/.test(output),
      probe: 'process'
    };
  } catch (error) {
    return {
      schemaVersion: 1,
      observedAt,
      cursorRunning: false,
      probe: 'unavailable',
      warning:
        error instanceof Error ? error.message : String(error)
    };
  }
}

export function parseCursorStatus(output: string): {
  windowCount: number;
  version?: string;
} {
  const ids = new Set<string>();
  const expression =
    /^\s*\d+\s+\d+\s+\d+\s+window\s+\[(\d+)\]/gim;
  for (const match of output.matchAll(expression)) {
    if (match[1] !== undefined) {
      ids.add(match[1]);
    }
  }
  const version =
    /^Version:\s+Cursor\s+([^\s]+)/im.exec(output)?.[1];
  return { windowCount: ids.size, version };
}

// Maps an extension-host process to its window title using the
// `cursor --status` process tree. Every extension-host row carries a
// `[N]` window ordinal, and exactly one `window [N]` row exposes that
// window's native title. The extension-host PID is unique, so the
// lookup is unambiguous even though several hosts can share one ordinal.
export function findWindowTitleForPid(
  output: string,
  pid: number
): string | undefined {
  const target = String(pid);
  const hostExpression =
    /^\s*\d+\s+\d+\s+(\d+)\s+extensionHost\s+\[(\d+)\]/gim;
  let windowIndex: string | undefined;
  for (const match of output.matchAll(hostExpression)) {
    if (match[1] === target) {
      windowIndex = match[2];
      break;
    }
  }
  if (windowIndex === undefined) {
    return undefined;
  }

  const windowExpression = new RegExp(
    String.raw`^\s*\d+\s+\d+\s+\d+\s+window\s+\[${windowIndex}\]\s+\((.+)\)\s*$`,
    'im'
  );
  const title = windowExpression.exec(output)?.[1]?.trim();
  return title !== undefined && title.length > 0 ? title : undefined;
}

export function explainWindowTitleLookupFailure(
  output: string,
  pid: number
): string {
  const target = String(pid);
  const hosts: Array<{ pid: string; windowIndex: string }> = [];
  const hostExpression =
    /^\s*\d+\s+\d+\s+(\d+)\s+extensionHost\s+\[(\d+)\]/gim;
  for (const match of output.matchAll(hostExpression)) {
    if (match[1] !== undefined && match[2] !== undefined) {
      hosts.push({ pid: match[1], windowIndex: match[2] });
    }
  }
  if (hosts.length === 0) {
    return (
      `No extensionHost rows appear in cursor --status output (${output.length} characters received). ` +
      'The CLI format may have changed or the command produced no process tree.'
    );
  }
  const host = hosts.find(item => item.pid === target);
  if (host === undefined) {
    const listed = hosts
      .map(item => `PID ${item.pid}→window[${item.windowIndex}]`)
      .join(', ');
    return (
      `Extension host PID ${pid} is not listed. cursor --status reports: ${listed}. ` +
      'The heartbeat PID may be stale—reload the target Cursor window.'
    );
  }
  const windowExpression = new RegExp(
    String.raw`^\s*\d+\s+\d+\s+\d+\s+window\s+\[${host.windowIndex}\]\s+\((.+)\)\s*$`,
    'im'
  );
  const title = windowExpression.exec(output)?.[1]?.trim();
  if (title === undefined || title.length === 0) {
    return (
      `Extension host PID ${pid} maps to window [${host.windowIndex}], ` +
      `but cursor --status has no window [${host.windowIndex}] title row.`
    );
  }
  return (
    `Extension host PID ${pid} maps to window title "${title}", ` +
    'but the title could not be read back from cursor --status.'
  );
}

function execute(
  executable: string,
  arguments_: string[],
  timeout: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      arguments_,
      {
        windowsHide: true,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
        } else {
          resolve(stdout);
        }
      }
    );
  });
}
