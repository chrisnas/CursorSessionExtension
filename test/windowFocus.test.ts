import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WindowPresence } from '../src/model';
import { WindowFocusCoordinator } from '../src/windowFocus';
import { workspaceFromRoots } from '../src/workspace';

const coordinators: WindowFocusCoordinator[] = [];
const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    coordinators.splice(0).map(coordinator => coordinator.dispose())
  );
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe.runIf(process.platform === 'win32')(
  'cross-window focus pipe',
  () => {
    it('routes a focus request to one exact extension instance', async () => {
      const root = await temporaryRoot();
      const focusOwnWindow = vi.fn(async () => ({
        kind: 'focused' as const
      }));
      const source = coordinator(root, 'source', async () => ({
        kind: 'focused'
      }));
      const target = coordinator(root, 'target', focusOwnWindow);
      await target.start();

      const result = await source.requestFocus(presence(target));

      expect(result).toEqual({ kind: 'focused' });
      expect(focusOwnWindow).toHaveBeenCalledTimes(1);
    });

    it('rejects a request carrying another instance token', async () => {
      const root = await temporaryRoot();
      const focusOwnWindow = vi.fn(async () => ({
        kind: 'focused' as const
      }));
      const source = coordinator(root, 'source', async () => ({
        kind: 'focused'
      }));
      const target = coordinator(root, 'target', focusOwnWindow);
      await target.start();
      const advertised = presence(target);
      advertised.focusToken =
        '00000000-0000-4000-8000-000000000000';

      const result = await source.requestFocus(advertised);

      expect(result.kind).toBe('failed');
      expect(result.message).toMatch(/rejected/i);
      expect(focusOwnWindow).not.toHaveBeenCalled();
    });

    it('reports an older heartbeat without focus metadata', async () => {
      const root = await temporaryRoot();
      const source = coordinator(root, 'source', async () => ({
        kind: 'focused'
      }));
      const target = coordinator(root, 'target', async () => ({
        kind: 'focused'
      }));
      const advertised = presence(target);
      delete advertised.focusPipeName;
      delete advertised.focusToken;

      const result = await source.requestFocus(advertised);

      expect(result.kind).toBe('unsupported');
      expect(result.message).toMatch(/reload/i);
    });
  }
);

function coordinator(
  root: string,
  instanceId: string,
  focusOwnWindow: ConstructorParameters<
    typeof WindowFocusCoordinator
  >[2]
): WindowFocusCoordinator {
  const result = new WindowFocusCoordinator(
    root,
    instanceId,
    focusOwnWindow
  );
  coordinators.push(result);
  return result;
}

function presence(coordinator: WindowFocusCoordinator): WindowPresence {
  return {
    schemaVersion: 1,
    instanceId: coordinator.instanceId,
    extensionHostPid: 1,
    startedAt: Date.now(),
    workspace: workspaceFromRoots([String.raw`C:\repo`]),
    focused: false,
    focusPipeName: coordinator.pipeName,
    focusToken: coordinator.token,
    composerDetectionAvailable: true,
    cursorVersion: 'test',
    updatedAt: Date.now()
  };
}

async function temporaryRoot(): Promise<string> {
  const result = await mkdtemp(
    path.join(os.tmpdir(), 'window-focus-test-')
  );
  temporary.push(result);
  return result;
}
