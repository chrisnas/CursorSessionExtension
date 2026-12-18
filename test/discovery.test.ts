import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CursorCatalogService } from '../src/catalog';
import { defaultCursorPaths, discoveryLimitsFromConfiguration } from '../src/cursorPaths';
import { catalogSchemaVersion, type CatalogSnapshot } from '../src/model';
import type { InstanceRegistry } from '../src/presence';
import * as desktop from '../src/sqliteCatalog';
import { MachineCatalogSynchronizer, sharedCatalogPaths } from '../src/synchronizer';
import { workspaceFromRoots } from '../src/workspace';

const limits = discoveryLimitsFromConfiguration((_, fallback) => fallback);

describe('progressive discovery', () => {
  let root: string;
  let sync: MachineCatalogSynchronizer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'cursor-discovery-'));
  });

  afterEach(async () => {
    await sync?.dispose();
    sync = undefined;
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  function fixture(timeout = 10) {
    const paths = defaultCursorPaths({ USERPROFILE: root, APPDATA: root });
    const states: Array<{ revision?: string; status?: string }> = [];
    const registry = {
      catalogVersion: catalogSchemaVersion, extensionVersion: 'test',
      instanceId: 'leader', isLeader: true
    } as InstanceRegistry;
    sync = new MachineCatalogSynchronizer(
      root, paths, limits, registry,
      { watchEnabled: false, recoveryScanSeconds: 60, diagnosticProbeSeconds: 60,
        discoveryTimeoutSeconds: timeout },
      (snapshot, _, __, status) => states.push({ revision: snapshot?.revision, status }),
      () => undefined,
      async () => ({ schemaVersion: 1, observedAt: Date.now(), cursorRunning: true, probe: 'unavailable' })
    );
    return { paths, states, service: sync, file: sharedCatalogPaths(root, catalogSchemaVersion).snapshot };
  }

  it('previews a transcript locally, then places it using independent manifests in the final snapshot', async () => {
    const { paths, states, service, file } = fixture();
    const project = path.join(paths.projectsRoot, 'c-dev-test-repo', 'agent-transcripts');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, 'abc.jsonl'), '{"role":"user","content":"First"}\n');
    const workspace = workspaceFromRoots(['C:/dev/test_repo']);
    vi.spyOn(desktop, 'readDesktopCatalog').mockResolvedValue({
      items: [], complete: true, warnings: [], workspaces: [workspace]
    });
    await service.start();
    expect(states.some(item => item.status === 'scanning' && item.revision?.startsWith('preview:'))).toBe(true);
    const result: CatalogSnapshot = JSON.parse(await readFile(file, 'utf8'));
    expect(result.revision).not.toContain('preview:');
    expect(states.at(-1)).toEqual({ revision: result.revision, status: undefined });
    expect(result.sessions[0]?.workspaceInference?.workspace).toEqual(workspace);
    expect(result.sessions[0]?.metadata['cursor.promptPaths']).toBeUndefined();
  });

  it('discards a cancelled preview without publishing it', async () => {
    const { states, service, file } = fixture();
    vi.spyOn(CursorCatalogService.prototype, 'scan').mockImplementation(async (id, version, signal, report) => {
      report?.({
        schemaVersion: catalogSchemaVersion, revision: 'preview:1', writerInstanceId: id,
        writerExtensionVersion: version, generatedAt: 1, sessions: [], plans: [], warnings: []
      });
      service.cancelDiscovery();
      signal!.throwIfAborted();
      throw new Error('Expected abort');
    });
    await service.start();
    expect(states.some(state => state.revision === 'preview:1')).toBe(true);
    expect(states.at(-1)).toEqual({ revision: undefined, status: 'cancelled' });
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a previous revision on timeout and does not show a partial replacement', async () => {
    const { states, service, file } = fixture(0.01);
    const cached = JSON.stringify({
      schemaVersion: catalogSchemaVersion, revision: 'old', writerExtensionVersion: 'test',
      writerInstanceId: 'before', generatedAt: 1, sessions: [], plans: [], warnings: []
    });
    await writeFile(file, cached);
    vi.spyOn(CursorCatalogService.prototype, 'scan').mockImplementation((_, __, signal, report) => {
      expect(report).toBeUndefined();
      return new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    });
    await service.start();
    expect(states.at(-1)).toEqual({ revision: 'old', status: 'timed-out' });
    expect(await readFile(file, 'utf8')).toBe(cached);
  });
});
