import { describe, expect, it } from 'vitest';
import type {
  MachineStatus,
  SessionInfo,
  WindowPresence
} from '../src/model';
import { catalogSchemaVersion } from '../src/model';
import {
  electCatalogLeader,
  resolveSessionStatus,
  resolveWorkspaceLocation
} from '../src/presence';
import { workspaceFromRoots } from '../src/workspace';

const workspace = workspaceFromRoots([String.raw`C:\repo`]);

describe('presence projection', () => {
  it('elects the newest extension in the compatible catalog cohort', () => {
    const legacy = {
      ...presence('legacy', undefined, true),
      startedAt: 1,
      extensionVersion: '0.1.13'
    };
    const olderCompatible = {
      ...presence('older-compatible', undefined, true),
      startedAt: 2,
      extensionVersion: '0.1.14',
      catalogSchemaVersion
    };
    const newestCompatible = {
      ...presence('newest-compatible', undefined, true),
      startedAt: 3,
      extensionVersion: '0.1.15',
      catalogSchemaVersion
    };

    expect(
      electCatalogLeader(
        [legacy, olderCompatible, newestCompatible],
        catalogSchemaVersion
      )?.instanceId
    ).toBe('newest-compatible');
  });

  it('uses oldest start time as the tie-breaker within one version', () => {
    const first = {
      ...presence('first', undefined, true),
      startedAt: 10,
      extensionVersion: '0.1.14',
      catalogSchemaVersion
    };
    const second = {
      ...presence('second', undefined, true),
      startedAt: 20,
      extensionVersion: '0.1.14',
      catalogSchemaVersion
    };

    expect(
      electCatalogLeader([second, first], catalogSchemaVersion)
        ?.instanceId
    ).toBe('first');
  });

  it('marks the current workspace independently from session lifecycle', () => {
    const instances = [presence('current', undefined, true)];
    const location = resolveWorkspaceLocation(
      workspace,
      instances,
      'current'
    );

    expect(location.kind).toBe('current');
    expect(location.otherWindowCount).toBe(0);
  });

  it('marks an exact current composer live', () => {
    const instances = [presence('current', 'session-1', true)];
    const status = resolveSessionStatus(
      session('session-1'),
      instances,
      'current',
      machineStatus(1)
    );

    expect(status.lifecycle).toBe('live');
    expect(status.location).toBe('current');
  });

  it('uses unknown rather than closed when an untracked window exists', () => {
    const instances = [presence('current', undefined, true)];
    const status = resolveSessionStatus(
      session('session-1'),
      instances,
      'current',
      machineStatus(2)
    );

    expect(status.lifecycle).toBe('unknown');
  });

  it('marks a session closed after successful detection finds no owner', () => {
    const instances = [presence('current', undefined, true)];
    const status = resolveSessionStatus(
      session('session-1'),
      instances,
      'current',
      machineStatus(1)
    );

    expect(status.lifecycle).toBe('closed');
  });

  it('does not infer closed from an inconclusive probe', () => {
    const instances = [presence('current', undefined, true)];
    const status = resolveSessionStatus(
      session('session-1'),
      instances,
      'current',
      {
        schemaVersion: 1,
        observedAt: Date.now(),
        cursorRunning: false,
        probe: 'unavailable'
      }
    );

    expect(status.lifecycle).toBe('unknown');
  });
});

function presence(
  instanceId: string,
  composerId: string | undefined,
  detectionAvailable: boolean
): WindowPresence {
  return {
    schemaVersion: 1,
    instanceId,
    extensionHostPid: 1,
    startedAt: 1,
    workspace,
    focused: true,
    currentComposerId: composerId,
    composerEvidence:
      composerId === undefined ? undefined : 'internal-command',
    composerObservedAt:
      composerId === undefined ? undefined : Date.now(),
    composerDetectionAvailable: detectionAvailable,
    cursorVersion: 'test',
    updatedAt: Date.now()
  };
}

function session(nativeId: string): SessionInfo {
  return {
    catalogId: `cursor:${nativeId}`,
    nativeId,
    title: nativeId,
    sessionKind: 'main',
    workspace,
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: [],
    metadata: {}
  };
}

function machineStatus(windowCount: number): MachineStatus {
  return {
    schemaVersion: 1,
    observedAt: Date.now(),
    cursorRunning: true,
    reportedWindowCount: windowCount,
    probe: 'native-window-list'
  };
}
