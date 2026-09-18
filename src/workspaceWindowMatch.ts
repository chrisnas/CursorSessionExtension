import path from 'node:path';
import type { WorkspaceInfo } from './model';

export const CURSOR_MAIN_WINDOW_SUFFIX = ' - Cursor';

export interface ListedCursorWindow {
  handle: string;
  title: string;
}

export function isCursorMainWindowTitle(title: string): boolean {
  return title.endsWith(CURSOR_MAIN_WINDOW_SUFFIX);
}

export function workspaceTitleNeedles(workspace: WorkspaceInfo): string[] {
  const needles = new Set<string>();
  if (workspace.label.trim().length > 0) {
    needles.add(workspace.label.trim());
  }
  for (const root of workspace.roots) {
    const base = path.basename(root).trim();
    if (base.length > 0) {
      needles.add(base);
    }
  }
  return [...needles];
}

export function titleMatchesWorkspace(
  title: string,
  workspace: WorkspaceInfo
): boolean {
  if (!isCursorMainWindowTitle(title)) {
    return false;
  }
  const body = title.slice(
    0,
    title.length - CURSOR_MAIN_WINDOW_SUFFIX.length
  );
  for (const needle of workspaceTitleNeedles(workspace)) {
    if (
      body === needle ||
      body.endsWith(` - ${needle}`) ||
      body.includes(needle)
    ) {
      return true;
    }
  }
  return false;
}

export function pickCursorWindowsForWorkspace(
  windows: readonly ListedCursorWindow[],
  workspace: WorkspaceInfo
): ListedCursorWindow[] {
  return windows.filter(window =>
    titleMatchesWorkspace(window.title, workspace)
  );
}

export function describeWorkspaceMatchFailure(
  workspace: WorkspaceInfo,
  windows: readonly ListedCursorWindow[],
  matches: readonly ListedCursorWindow[]
): string {
  const cursorWindows = windows.filter(item =>
    isCursorMainWindowTitle(item.title)
  );
  if (workspace.kind !== 'normal') {
    return `Workspace "${workspace.label}" is not a normal folder workspace.`;
  }
  const needles = workspaceTitleNeedles(workspace).join(', ');
  if (matches.length === 0) {
    const sample = cursorWindows
      .slice(0, 8)
      .map(item => `"${item.title}"`)
      .join(', ');
    return (
      `No Cursor window title matched workspace needles [${needles}] ` +
      `(expected titles ending with "${CURSOR_MAIN_WINDOW_SUFFIX}").` +
      (sample.length === 0
        ? ' EnumWindows found no Cursor main windows.'
        : ` Visible Cursor titles: ${sample}.`)
    );
  }
  return (
    `Expected one Cursor window for workspace needles [${needles}] but found ${matches.length}: ` +
    matches.map(item => `"${item.title}"`).join(', ')
  );
}
