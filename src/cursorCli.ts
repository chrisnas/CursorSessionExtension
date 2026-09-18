import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

export function cursorStatusExecutableCandidates(
  environment: NodeJS.ProcessEnv = process.env
): readonly string[] {
  const candidates: string[] = [];
  const appRoot = environment['VSCODE_APP_ROOT'];
  if (appRoot !== undefined && appRoot.length > 0) {
    candidates.push(path.join(appRoot, 'bin', 'cursor.cmd'));
    candidates.push(path.join(appRoot, 'bin', 'cursor'));
  }
  const localAppData = environment['LOCALAPPDATA'];
  if (localAppData !== undefined && localAppData.length > 0) {
    candidates.push(
      path.join(
        localAppData,
        'Programs',
        'cursor',
        'resources',
        'app',
        'bin',
        'cursor.cmd'
      )
    );
  }
  candidates.push('cursor');
  return candidates;
}

export async function resolveCursorStatusExecutable(
  environment: NodeJS.ProcessEnv = process.env
): Promise<string> {
  for (const candidate of cursorStatusExecutableCandidates(environment)) {
    if (candidate === 'cursor') {
      return candidate;
    }
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return 'cursor';
}

export async function runCursorStatus(
  timeoutMilliseconds = 45_000,
  environment: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const executable = await resolveCursorStatusExecutable(environment);
  return runCursorStatusWithExecutable(
    executable,
    timeoutMilliseconds,
    environment
  );
}

export async function runCursorStatusWithExecutable(
  executable: string,
  timeoutMilliseconds: number,
  environment: NodeJS.ProcessEnv = process.env
): Promise<string> {
  try {
    return await executeProcess(
      executable,
      ['--status'],
      timeoutMilliseconds,
      environment
    );
  } catch (error) {
    const message = errorMessage(error);
    if (
      executable === 'cursor' &&
      /bad option:\s*--status/i.test(message)
    ) {
      throw new Error(
        `${message} The "cursor" program on PATH is not Cursor's CLI (it does not support --status). ` +
          'The extension will use the cursor.cmd bundled with the running Cursor install when VSCODE_APP_ROOT is set.'
      );
    }
    throw error instanceof Error ? error : new Error(message);
  }
}

function executeProcess(
  executable: string,
  arguments_: string[],
  timeoutMilliseconds: number,
  environment: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      arguments_,
      {
        windowsHide: true,
        timeout: timeoutMilliseconds,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
        env: environment
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const detail = [stderr.trim(), stdout.trim(), error.message]
          .filter(item => item.length > 0)
          .join('\n');
        reject(new Error(detail.length > 0 ? detail : 'cursor --status failed'));
      }
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
