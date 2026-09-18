import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchIntentCoordinator } from '../src/launchIntent';
import type { SessionInfo } from '../src/model';
import { workspaceFromRoots } from '../src/workspace';

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe('cross-window launch intents', () => {
  it('serializes resumes for one workspace and returns the target result', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'launch-intent-'));
    temporary.push(root);
    const source = new LaunchIntentCoordinator(root, 'source');
    const target = new LaunchIntentCoordinator(root, 'target');
    const session = sessionFixture();

    const intent = await source.create(session);
    await expect(source.create(session)).rejects.toThrow(
      /already opening/
    );

    const claimed = await target.claimForWorkspace(
      session.workspace,
      'target',
      async () => ({ kind: 'resumed' })
    );
    const result = await source.waitForResult(intent.requestId, 2_000);

    expect(claimed?.requestId).toBe(intent.requestId);
    expect(result).toMatchObject({
      requestId: intent.requestId,
      targetInstanceId: 'target',
      kind: 'resumed'
    });

    const next = await source.create(session);
    await source.cancel(next);
  });
});

function sessionFixture(): SessionInfo {
  return {
    catalogId: 'cursor:session',
    nativeId: 'session',
    title: 'Session',
    sessionKind: 'main',
    workspace: workspaceFromRoots([String.raw`C:\repo`]),
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: [],
    metadata: {}
  };
}
