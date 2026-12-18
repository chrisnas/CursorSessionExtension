import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeCursorProjectName,
  extractWorkspaceRoots,
  normalizeRoot,
  workspaceFromRoots
} from '../src/workspace';

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe('workspace normalization', () => {
  it('normalizes equivalent Windows roots into one stable workspace', () => {
    const workspace = workspaceFromRoots([
      'C:\\dev\\repo\\',
      String.raw`c:\dev\repo`
    ]);

    expect(workspace.kind).toBe('normal');
    expect(workspace.roots).toHaveLength(1);
    expect(workspace.key).toBe('roots:C:\\DEV\\REPO');
    expect(workspace.label.toLocaleLowerCase()).toBe('repo');
  });

  it('decodes file URIs and leading drive slashes', () => {
    expect(normalizeRoot('file:///C:/dev/repo')).toBe(
      String.raw`C:\dev\repo`
    );
    expect(normalizeRoot('/C:/dev/repo')).toBe(
      String.raw`C:\dev\repo`
    );
  });

  it('does not absolutize relative or non-file workspace values', () => {
    for (const value of [
      '.', '../src', 'repo', 'C:repo', '\\repo', 'file:repo', 'vscode-remote://host/repo'
    ]) {
      expect(normalizeRoot(value)).toBeUndefined();
    }
    const workspace = workspaceFromRoots([
      'relative', 'C:/dev/../repo', 'file:///C:/repo/', String.raw`\\server\share\folder`
    ]);
    expect(workspace.roots).toHaveLength(2);
    expect(workspace.roots).toContain(String.raw`C:\repo`);
    expect(workspace.roots).toContain(String.raw`\\server\share\folder`);
  });

  it('reads snake-case fields, nested URIs and labeled message text', () => {
    const roots = extractWorkspaceRoots({
      workspace_identifier: { uri: { fs_path: 'C:/first' } },
      metadata: {
        workspace_root: 'C:/second',
        workspace_path: 'C:/third',
        working_directory: 'C:/fourth',
        project_path: 'C:/fifth'
      },
      message: {
        content: [
          { text: '<user_info>\r\nWorkspace Path: "C:/six with spaces"\r\n</user_info>' },
          { text: 'workspace path: C:/seven</user_info>' },
          { text: 'Read C:/not-a-root' },
          { type: 'tool_use', input: { cwd: 'C:/tool' } }
        ]
      }
    });
    expect(roots).toEqual([
      'C:/first', 'C:/second', 'C:/third', 'C:/fourth',
      'C:/fifth', 'C:/six with spaces', 'C:/seven'
    ]);
  });

  it('extracts workspace roots from Cursor composer payloads', () => {
    const roots = extractWorkspaceRoots({
      workspaceIdentifier: {
        uri: { fsPath: String.raw`C:\repo` }
      },
      message: {
        workspace_roots: [String.raw`C:\repo`, String.raw`C:\other`]
      }
    });

    expect(roots).toEqual([
      String.raw`C:\repo`,
      String.raw`C:\other`
    ]);
  });

  it('preserves multiple distinct roots in deterministic order', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'session-extension-'));
    temporary.push(root);
    const first = path.join(root, 'b');
    const second = path.join(root, 'a');
    await mkdir(first);
    await mkdir(second);

    const workspace = workspaceFromRoots([first, second]);
    expect(workspace.roots).toEqual([second, first]);
    expect(workspace.label.startsWith('Multiroot:')).toBe(true);
  });

  it('decodes current single-dash Cursor project keys', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-key-'));
    temporary.push(root);
    const target = path.join(root, 'nested', 'workspace');
    await mkdir(target, { recursive: true });
    const parsed = path.parse(target);
    const drive = parsed.root[0]!.toLocaleLowerCase();
    const remainder = target
      .slice(parsed.root.length)
      .split(/[\\/]/)
      .join('-');

    const decoded = await decodeCursorProjectName(
      `${drive}-${remainder}`
    );
    expect(decoded?.toLocaleUpperCase()).toBe(
      target.toLocaleUpperCase()
    );
  });
});
