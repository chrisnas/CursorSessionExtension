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
      path.resolve(String.raw`C:\dev\repo`)
    );
    expect(normalizeRoot('/C:/dev/repo')).toBe(
      path.resolve(String.raw`C:\dev\repo`)
    );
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
