import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { CursorPaths } from '../src/cursorPaths';
import { readDesktopCatalogSync } from '../src/sqliteCatalog';

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe('Cursor desktop SQLite catalog', () => {
  it('reads capability-probed composer and bubble data without writing it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-catalog-'));
    temporary.push(root);
    const paths = fixturePaths(root);
    await mkdir(path.dirname(paths.globalDatabase), { recursive: true });

    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(
      'CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)'
    );
    const insert = database.prepare(
      'INSERT INTO cursorDiskKV(key, value) VALUES (?, ?)'
    );
    insert.run(
      'composerData:desktop-session',
      JSON.stringify({
        composerId: 'desktop-session',
        name: 'Desktop session',
        createdAt: 1_788_595_200_000,
        lastUpdatedAt: 1_788_595_203_000,
        workspaceIdentifier: {
          uri: { fsPath: String.raw`C:\repo` }
        },
        fullConversationHeadersOnly: [{ bubbleId: 'user-1', type: 1 }]
      })
    );
    insert.run(
      'bubbleId:desktop-session:user-1',
      JSON.stringify({
        bubbleId: 'user-1',
        type: 1,
        createdAt: 1_788_595_200_000,
        text: 'inspect desktop'
      })
    );
    database.close();

    const result = readDesktopCatalogSync(paths, {
      maxSqliteRows: 1_000,
      maxValueBytes: 1_000_000,
      maxTranscriptBytes: 1_000_000
    });

    expect(result.warnings).toEqual([]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      nativeId: 'desktop-session',
      title: 'Desktop session',
      hasContent: true
    });
    expect(result.items[0]?.workspace.roots).toEqual([
      String.raw`C:\repo`
    ]);
  });

  it('preserves composerHeaders subagent classification and type', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-catalog-'));
    temporary.push(root);
    const paths = fixturePaths(root);
    await mkdir(path.dirname(paths.globalDatabase), { recursive: true });

    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(`
      CREATE TABLE composerHeaders (
        composerId TEXT PRIMARY KEY,
        isSubagent INTEGER,
        subagentTypeName TEXT,
        value TEXT
      )`);
    database
      .prepare(`
        INSERT INTO composerHeaders(
          composerId,
          isSubagent,
          subagentTypeName,
          value
        ) VALUES (?, ?, ?, ?)`)
      .run(
        'child-session',
        1,
        'explore',
        JSON.stringify({
          composerId: 'child-session',
          name: 'Inspect catalog',
          model: 'claude-sonnet-5',
          unifiedMode: 'agent',
          fullConversationHeadersOnly: [{ bubbleId: 'assistant-1' }]
        })
      );
    database.close();

    const result = readDesktopCatalogSync(paths, {
      maxSqliteRows: 1_000,
      maxValueBytes: 1_000_000,
      maxTranscriptBytes: 1_000_000
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      nativeId: 'child-session',
      title: 'Inspect catalog',
      sessionKind: 'subagent',
      subagentType: 'explore',
      model: 'claude-sonnet-5',
      mode: 'agent'
    });
  });
});

function fixturePaths(root: string): CursorPaths {
  const userDataRoot = path.join(root, 'Cursor', 'User');
  const globalStorageRoot = path.join(userDataRoot, 'globalStorage');
  return {
    userProfile: root,
    applicationData: root,
    projectsRoot: path.join(root, '.cursor', 'projects'),
    plansRoot: path.join(root, '.cursor', 'plans'),
    userDataRoot,
    globalStorageRoot,
    globalDatabase: path.join(globalStorageRoot, 'state.vscdb'),
    workspaceStorageRoot: path.join(userDataRoot, 'workspaceStorage')
  };
}
