import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CursorPaths } from '../src/cursorPaths';
import { readDesktopCatalog, readDesktopCatalogSync } from '../src/sqliteCatalog';

const temporary: string[] = [];
const limits = {
  maxSqliteRows: 1_000,
  maxValueBytes: 1_000_000,
  maxTranscriptBytes: 1_000_000
};
const content = { conversationHeaders: [{ bubbleId: 'first' }] };

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe('Cursor desktop SQLite catalog', () => {
  it('reads composer headers without hydrating bubbles', async () => {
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

    const result = readDesktopCatalogSync(paths, limits);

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

    const result = readDesktopCatalogSync(paths, limits);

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

  it('isolates broken schemas and keeps usable tables', async () => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(`
      CREATE TABLE cursorDiskKV (key TEXT, data TEXT);
      CREATE TABLE ItemTable (name TEXT, value TEXT);
      CREATE TABLE composerHeaders (composer_id TEXT, header BLOB);
    `);
    database.prepare('INSERT INTO composerHeaders VALUES (?, ?)')
      .run('valid', Buffer.from(JSON.stringify(content)));
    database.close();

    const result = readDesktopCatalogSync(paths, limits);
    expect(result.complete).toBe(false);
    expect(result.items.map(item => item.nativeId)).toEqual(['valid']);
    expect(result.warnings.join('\n')).toMatch(/cursorDiskKV.*key\/value/);
    expect(result.warnings.join('\n')).toMatch(/ItemTable.*key\/value/);
  });

  it.each([
    'CREATE TABLE unrelated (data TEXT)',
    'CREATE TABLE composerHeaders (composerId TEXT, unrelated TEXT)'
  ])('reports an unsupported store as incomplete: %s', async sql => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(sql);
    database.close();
    const result = readDesktopCatalogSync(paths, limits);
    expect(result.complete).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('skips malformed, oversized and mismatched rows without losing later sessions', async () => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(`
      CREATE TABLE composerHeaders (composerId TEXT, value TEXT);
      CREATE TABLE ItemTable (key TEXT, value TEXT);
      CREATE TABLE cursorDiskKV (key TEXT, value TEXT);
    `);
    const insert = database.prepare('INSERT INTO composerHeaders VALUES (?, ?)');
    insert.run('bad-json', '{');
    insert.run('empty', null);
    insert.run('invalid', '42');
    insert.run('oversized', ' '.repeat(1025));
    insert.run('wrong', JSON.stringify([{ composerId: 'other', ...content }]));
    insert.run('valid', JSON.stringify(content));
    database.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)')
      .run('composerData:disk', JSON.stringify({ composerId: 'other', ...content }));
    database.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'composer.composerData',
      JSON.stringify({
        allComposers: ['', ' padded', 'a\0b', 'x'.repeat(513), 'good'].map(
          composerId => ({ composerId, ...content })
        )
      })
    );
    database.close();
    const result = readDesktopCatalogSync(paths, { ...limits, maxValueBytes: 1024 });
    expect(result.complete).toBe(false);
    expect(result.items.map(item => item.nativeId).sort()).toEqual(['good', 'valid']);
    const warnings = result.warnings.join('\n');
    expect(warnings).toMatch(/malformed JSON/);
    expect(warnings).toMatch(/oversized/);
    expect(warnings).toMatch(/mismatch.*composerHeaders/);
    expect(warnings).toMatch(/mismatch.*cursorDiskKV/);
    expect(warnings).toMatch(/invalid composer ID.*ItemTable/);
  });

  it('discovers standalone manifests and resolves explicit, mapped and local roots in order', async () => {
    const paths = await createFixture();
    const local = path.join(paths.userProfile, 'local');
    const explicit = path.join(paths.userProfile, 'explicit');
    const unused = path.join(paths.userProfile, 'unused');
    const definition = path.join(paths.userProfile, 'multi root.code-workspace');
    const roots = ['a', 'b'].map(item => path.join(paths.userProfile, item));
    await writeFile(definition, JSON.stringify({
      folders: [{ path: 'a' }, { uri: pathToFileURL(roots[1]!).href }]
    }));
    const directory = await manifest(paths, 'local-id', { folder: local });
    await manifest(paths, 'mapped-id', { workspace: pathToFileURL(definition).href });
    await manifest(paths, 'standalone', { folder: pathToFileURL(unused).href });
    await manifest(paths, 'duplicate', { folder: unused });
    const standalone = readDesktopCatalogSync(paths, limits);
    expect(standalone.complete).toBe(true);
    expect(standalone.workspaces.map(item => item.roots)).toEqual(
      expect.arrayContaining([[local], roots, [unused]])
    );
    expect(standalone.workspaces).toHaveLength(3);

    const database = new DatabaseSync(paths.globalDatabase);
    database.exec('CREATE TABLE cursorDiskKV (key TEXT, value TEXT)');
    const insert = database.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
    insert.run('composerData:global', JSON.stringify({
      workspaceIdentifier: { id: 'MAPPED-ID' }, ...content
    }));
    insert.run('composerData:override', JSON.stringify({ workspaceId: 'mapped-id', ...content }));
    database.close();
    const workspaceDb = new DatabaseSync(path.join(directory, 'state.vscdb'));
    workspaceDb.exec('CREATE TABLE ItemTable (key TEXT, value TEXT)');
    workspaceDb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'composer.composerHeaders',
      JSON.stringify({ headers: [
        { id: 'global' },
        { id: 'override', workspacePath: explicit },
        { id: 'mapped', workspace_id: 'mapped-id', ...content },
        { id: 'local', workspaceId: 'unmapped', ...content },
        { id: 'none', workspaceIdentifier: { id: 'empty-window' }, ...content }
      ] })
    );
    workspaceDb.close();
    const result = readDesktopCatalogSync(paths, limits);
    expect(result.warnings).toEqual([]);
    const workspaces = new Map(result.items.map(item => [item.nativeId, item.workspace]));
    expect(workspaces.get('global')?.roots).toEqual(roots);
    expect(workspaces.get('override')?.roots).toEqual([explicit]);
    expect(workspaces.get('mapped')?.roots).toEqual(roots);
    expect(workspaces.get('local')?.roots).toEqual([local]);
    expect(workspaces.get('none')?.kind).toBe('none');
  });

  it('retains background child and side-chat metadata without attaching parents', async () => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec('CREATE TABLE composerHeaders (id TEXT, is_subagent INTEGER, json TEXT)');
    const insert = database.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?)');
    insert.run('child', 0, JSON.stringify({
      ...content,
      subagentInfo: {
        parentComposerId: 'parent',
        subagentTypeName: 'explore',
        sideChatSeedTurnCount: -1
      }
    }));
    insert.run('side', 1, JSON.stringify({
      ...content,
      subagent_info: {
        parent_composer_id: 'parent',
        subagent_type_name: 'side-chat',
        side_chat_seed_turn_count: '3'
      }
    }));
    database.close();
    const result = readDesktopCatalogSync(paths, limits);
    expect(result.complete).toBe(true);
    const child = result.items.find(item => item.nativeId === 'child');
    expect(child).toMatchObject({
      sessionKind: 'subagent',
      subagentType: 'explore',
      metadata: { 'cursor.parentComposerId': 'parent' }
    });
    expect(child?.metadata['cursor.sideChatSeedTurnCount']).toBeUndefined();
    expect(child?.parentSessionId).toBeUndefined();
    expect(result.items.find(item => item.nativeId === 'side')).toMatchObject({
      sessionKind: 'main',
      subagentType: 'side-chat',
      metadata: {
        'cursor.parentComposerId': 'parent',
        'cursor.sideChatSeedTurnCount': '3'
      }
    });
  });

  it('reads model, timestamp, archive and nested selection aliases', async () => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec('CREATE TABLE ItemTable (key TEXT, value TEXT)');
    database.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'composer.composerData',
      JSON.stringify({
        allComposers: [
          { id: 'a', modelId: 'first', creationTime: 1_788_595_200, last_updated_at: 1_788_595_201, archived: true },
          { id: 'b', modelDetails: { id: 'second' }, is_archived: false },
          { id: 'c', modelInfo: { modelName: 'third' } },
          { id: 'd', selectedModel: { model_id: 'fourth' } },
          { id: 'e', model_config: { name: 'fifth' } }
        ].map(item => ({ ...item, ...content })),
        selected_composer_id: 'a',
        selectedComposerIds: { editor: ['b', { composer_id: 'c' }], sidebar: { d: true, e: false } }
      })
    );
    database.close();
    const result = readDesktopCatalogSync(paths, limits);
    expect(result.warnings).toEqual([]);
    const sessions = result.items.sort((a, b) => a.nativeId.localeCompare(b.nativeId));
    expect(sessions.map(item => item.model)).toEqual(['first', 'second', 'third', 'fourth', 'fifth']);
    expect(sessions.map(item => item.selectedInStore)).toEqual([true, true, true, true, false]);
    expect(sessions[0]).toMatchObject({
      startedAt: 1_788_595_200_000,
      lastActivity: 1_788_595_201_000,
      metadata: { 'cursor.isArchived': 'true' }
    });
    expect(sessions[0]?.metadata['cursor.timestampProvenance']).toBeUndefined();
    expect(sessions[1]).toMatchObject({
      lastActivity: (await stat(paths.globalDatabase)).mtimeMs,
      metadata: { 'cursor.isArchived': 'false', 'cursor.timestampProvenance': 'database-mtime' }
    });
  });

  it('reports additive bounded batches before returning the complete merged result', async () => {
    const paths = await createFixture();
    const database = new DatabaseSync(paths.globalDatabase);
    database.exec(`
      CREATE TABLE ItemTable (key TEXT, value TEXT);
      CREATE TABLE composerHeaders (id TEXT, value TEXT);
    `);
    const ids = Array.from({ length: 300 }, (_, index) => String(index));
    database.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'composer.composerData',
      JSON.stringify([...ids.map(id => ({ id, ...content })), { id: 'empty' }])
    );
    database.prepare('INSERT INTO composerHeaders VALUES (?, ?)').run(
      '0', JSON.stringify({ ...content, title: 'Late title' })
    );
    database.close();
    const batches: string[][] = [];
    const result = readDesktopCatalogSync(paths, limits, sessions => {
      batches.push(sessions.map(item => item.nativeId));
    });
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.every(batch => batch.length > 0 && batch.length <= 256)).toBe(true);
    expect(batches.flat()).toEqual(ids);
    expect(result.items).toHaveLength(ids.length);
    expect(result.items.find(item => item.nativeId === '0')?.title).toBe('Late title');
  });

  it('rejects cancellation before launch and during worker startup', async () => {
    const paths = await createFixture();
    const controller = new AbortController();
    const pending = readDesktopCatalog(paths, limits, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await expect(readDesktopCatalog(paths, limits, controller.signal))
      .rejects.toBe(controller.signal.reason);
  });
});

async function createFixture(): Promise<CursorPaths> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-catalog-'));
  temporary.push(root);
  const paths = fixturePaths(root);
  await mkdir(paths.globalStorageRoot, { recursive: true });
  return paths;
}

async function manifest(paths: CursorPaths, id: string, payload: object): Promise<string> {
  const directory = path.join(paths.workspaceStorageRoot, id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'workspace.json'), JSON.stringify(payload));
  return directory;
}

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
