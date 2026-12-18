import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogSnapshot,
  PlanInfo,
  SessionInfo,
  WindowPresence
} from '../src/model';
import {
  catalogSchemaVersion,
  unknownWorkspace
} from '../src/model';
import { workspaceFromRoots } from '../src/workspace';

vi.mock('vscode', () => ({}));

import {
  buildScopedTreeRoots,
  buildTreeRoots,
  buildWorkspaceGroups,
  nodeContainsCurrentWorkspace,
  sessionDescription,
  sessionVisual,
  type SessionTreeNode
} from '../src/tree';

describe('tree projection', () => {
  it('displays nested subagents and an inferred orphan plan without changing resume or ownership', () => {
    const workspace = workspaceFromRoots(['C:/repo']);
    const root = sessionFixture('root', workspace);
    const child = sessionFixture('child', workspace);
    const grandchild = sessionFixture('grandchild', unknownWorkspace);
    child.sessionKind = grandchild.sessionKind = 'subagent';
    child.parentSessionId = root.catalogId;
    grandchild.parentSessionId = child.catalogId;
    grandchild.workspaceInference = { workspace, evidence: ['Parent session'] };
    const plan: PlanInfo = {
      catalogId: 'cursor:plan:example', title: 'Example', path: 'example.plan.md', markdown: '',
      bindingReason: 'unbound', bindingEvidence: 'unavailable', workspace: unknownWorkspace,
      workspaceInference: { workspace, evidence: ['Prompt'] }
    };
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion, revision: 'nested', generatedAt: 1,
      writerInstanceId: 'test', writerExtensionVersion: 'test',
      sessions: [grandchild, child, root], plans: [plan], warnings: []
    };
    const roots = buildScopedTreeRoots(snapshot, [presenceFixture('current', workspace)], 'live');
    const node = findNode(roots, `workspace:${workspace.key}`)!;
    expect(node.children[0]?.children[0]?.children[0]?.session).toBe(grandchild);
    expect(grandchild.workspace).toBe(unknownWorkspace);
    expect(node.children[1]?.plan).toBe(plan);
    expect(plan.boundSessionId).toBeUndefined();
    expect(plan.workspace).toBe(unknownWorkspace);
    expect(buildWorkspaceGroups(snapshot).unassignedPlans).toEqual([]);
  });

  it('gives unconfirmed Cursor selections a distinct amber visual', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const main = sessionFixture('main', workspace);
    const selectedStatus = {
      lifecycle: 'unknown',
      location: 'selected',
      evidence: 'Cursor SQLite selected-composer hint'
    } as const;

    expect(sessionVisual(main, selectedStatus)).toEqual({
      iconId: 'circle-outline',
      colorId: 'cursorSessions.session.selectedHint'
    });

    const subagent = sessionFixture('child', workspace);
    subagent.sessionKind = 'subagent';
    expect(sessionVisual(subagent, selectedStatus)).toEqual({
      iconId: 'robot',
      colorId: 'cursorSessions.session.selectedHint'
    });
  });

  it('nests visually identified subagents beneath their parent session', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const parent = sessionFixture('parent', workspace);
    parent.title = 'Main session';
    const child = sessionFixture('child', workspace);
    child.title = 'Inspect catalog';
    child.sessionKind = 'subagent';
    child.parentSessionId = parent.catalogId;
    child.subagentType = 'explore';
    child.model = 'claude-sonnet-5';
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion,
      revision: 'subagent-tree',
      generatedAt: 1,
      writerInstanceId: 'test',
      writerExtensionVersion: 'test',
      sessions: [child, parent],
      plans: [],
      warnings: []
    };

    const workspaceNode = findNode(
      buildTreeRoots(snapshot),
      `workspace:${workspace.key}`
    );
    expect(workspaceNode?.children.map(item => item.label)).toEqual([
      'Main session'
    ]);
    const parentNode = workspaceNode?.children[0];
    expect(parentNode?.children).toHaveLength(1);
    expect(parentNode?.children[0]?.session).toMatchObject({
      title: 'Inspect catalog',
      sessionKind: 'subagent',
      parentSessionId: parent.catalogId,
      subagentType: 'explore',
      model: 'claude-sonnet-5'
    });
    expect(
      sessionDescription(
        child,
        {
          lifecycle: 'unknown',
          location: 'none',
          evidence: 'test'
        },
        0
      )
    ).toBe('explore · Claude Sonnet 5');
  });

  it('sorts workspace plans by last modification, newest first', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const older: PlanInfo = {
      catalogId: 'cursor:plan:older',
      title: 'Older plan',
      path: String.raw`C:\plans\older.plan.md`,
      markdown: '',
      modifiedAt: 100,
      workspace,
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };
    const newer: PlanInfo = {
      catalogId: 'cursor:plan:newer',
      title: 'Newer plan',
      path: String.raw`C:\plans\newer.plan.md`,
      markdown: '',
      modifiedAt: 200,
      workspace,
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion,
      revision: 'plan-sort',
      generatedAt: 1,
      writerInstanceId: 'test',
      writerExtensionVersion: 'test',
      sessions: [],
      plans: [older, newer],
      warnings: []
    };

    const projection = buildWorkspaceGroups(snapshot);
    expect(projection.groups[0]?.plans).toEqual([newer, older]);

    const workspaceNode = findNode(
      buildTreeRoots(snapshot),
      `workspace:${workspace.key}`
    );
    expect(workspaceNode?.children.map(item => item.label)).toEqual([
      'Newer plan',
      'Older plan'
    ]);
  });

  it('places bound plans beside sessions under their workspace', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const session: SessionInfo = {
      catalogId: 'cursor:session-1',
      nativeId: 'session-1',
      title: 'Session',
      sessionKind: 'main',
      workspace,
      lastActivity: 20,
      transcriptPaths: [],
      selectedInStore: false,
      hasContent: true,
      planActivities: [],
      metadata: {}
    };
    const plan: PlanInfo = {
      catalogId: 'cursor:plan:one',
      title: 'Plan',
      path: String.raw`C:\plans\one.plan.md`,
      markdown: '',
      modifiedAt: 10,
      workspace,
      boundSessionId: session.catalogId,
      bindingEvidence: 'corroborated',
      bindingReason: 'structured-content'
    };
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion,
      revision: 'test',
      generatedAt: 1,
      writerInstanceId: 'test',
      writerExtensionVersion: 'test',
      sessions: [session],
      plans: [plan],
      warnings: []
    };

    const projection = buildWorkspaceGroups(snapshot);
    expect(projection.groups).toHaveLength(1);
    expect(projection.groups[0]?.sessions).toEqual([session]);
    expect(projection.groups[0]?.plans).toEqual([plan]);
    expect(projection.unassignedPlans).toEqual([]);

    const workspaceNode = findNode(
      buildTreeRoots(snapshot),
      `workspace:${workspace.key}`
    );
    expect(workspaceNode?.children.map(item => item.kind)).toEqual([
      'session',
      'plan'
    ]);
  });

  it('projects nested workspace paths through a compact folder trie', () => {
    const createSession = (
      id: string,
      root: string,
      activity: number
    ): SessionInfo => ({
      catalogId: `cursor:${id}`,
      nativeId: id,
      title: id,
      sessionKind: 'main',
      workspace: workspaceFromRoots([root]),
      lastActivity: activity,
      transcriptPaths: [],
      selectedInStore: false,
      hasContent: true,
      planActivities: [],
      metadata: {}
    });
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion,
      revision: 'folders',
      generatedAt: 1,
      writerInstanceId: 'test',
      writerExtensionVersion: 'test',
      sessions: [
        createSession(
          'parent',
          String.raw`C:\Conferences\2026_CLItools`,
          4
        ),
        createSession(
          'code',
          String.raw`C:\Conferences\2026_CLItools\Code`,
          3
        ),
        createSession(
          'dumps',
          String.raw`C:\Conferences\2026_CLItools\Dumps`,
          2
        ),
        createSession('dev', String.raw`C:\dev`, 1)
      ],
      plans: [],
      warnings: []
    };

    const roots = buildTreeRoots(snapshot);
    expect(roots).toHaveLength(1);
    expect(roots[0]?.kind).toBe('folder');
    expect(roots[0]?.label).toBe('C:\\');

    const conferences = roots[0]?.children.find(
      item => item.label === 'Conferences'
    );
    expect(conferences?.kind).toBe('folder');
    const year = conferences?.children.find(
      item => item.label === '2026_CLItools'
    );
    expect(year?.kind).toBe('folder');
    expect(year?.children.map(item => item.label)).toEqual([
      '2026_CLItools',
      'Code',
      'Dumps'
    ]);
    expect(year?.children.every(item => item.kind === 'workspace')).toBe(
      true
    );
  });

  it('separates tracked live workspaces from all other workspaces', () => {
    const liveWorkspace = workspaceFromRoots([String.raw`C:\live`]);
    const emptyLiveWorkspace = workspaceFromRoots([
      String.raw`C:\empty-live`
    ]);
    const otherWorkspace = workspaceFromRoots([String.raw`C:\other`]);
    const snapshot: CatalogSnapshot = {
      schemaVersion: catalogSchemaVersion,
      revision: 'scoped',
      generatedAt: 1,
      writerInstanceId: 'test',
      writerExtensionVersion: 'test',
      sessions: [
        sessionFixture('live-session', liveWorkspace),
        sessionFixture('other-session', otherWorkspace)
      ],
      plans: [
        {
          catalogId: 'unassigned-plan',
          title: 'Unassigned',
          path: String.raw`C:\plans\unassigned.plan.md`,
          markdown: '',
          workspace: unknownWorkspace,
          bindingEvidence: 'unavailable',
          bindingReason: 'unbound'
        }
      ],
      warnings: []
    };
    const instances = [
      presenceFixture('current', liveWorkspace),
      presenceFixture('other-live', emptyLiveWorkspace)
    ];

    const liveRoots = buildScopedTreeRoots(
      snapshot,
      instances,
      'live'
    );
    const otherRoots = buildScopedTreeRoots(
      snapshot,
      instances,
      'other'
    );

    expect(
      findNode(liveRoots, `workspace:${liveWorkspace.key}`)
    ).toBeDefined();
    expect(
      findNode(liveRoots, `workspace:${emptyLiveWorkspace.key}`)
    ).toBeDefined();
    expect(
      findNode(liveRoots, `workspace:${otherWorkspace.key}`)
    ).toBeUndefined();
    expect(findNode(liveRoots, 'unassigned-plans')).toBeUndefined();

    expect(
      findNode(otherRoots, `workspace:${otherWorkspace.key}`)
    ).toBeDefined();
    expect(
      findNode(otherRoots, `workspace:${liveWorkspace.key}`)
    ).toBeUndefined();
    expect(findNode(otherRoots, 'unassigned-plans')).toBeDefined();

    expect(
      liveRoots.some(root =>
        nodeContainsCurrentWorkspace(root, instances, 'current')
      )
    ).toBe(true);
    expect(
      otherRoots.some(root =>
        nodeContainsCurrentWorkspace(root, instances, 'current')
      )
    ).toBe(false);
  });
});

function sessionFixture(
  id: string,
  workspace: ReturnType<typeof workspaceFromRoots>
): SessionInfo {
  return {
    catalogId: `cursor:${id}`,
    nativeId: id,
    title: id,
    sessionKind: 'main',
    workspace,
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: [],
    metadata: {}
  };
}

function presenceFixture(
  instanceId: string,
  workspace: ReturnType<typeof workspaceFromRoots>
): WindowPresence {
  return {
    schemaVersion: 1,
    instanceId,
    extensionHostPid: 1,
    startedAt: 1,
    workspace,
    focused: instanceId === 'current',
    composerDetectionAvailable: true,
    cursorVersion: 'test',
    updatedAt: Date.now()
  };
}

function findNode(
  roots: readonly SessionTreeNode[],
  id: string
): SessionTreeNode | undefined {
  for (const root of roots) {
    if (root.id === id) {
      return root;
    }
    const nested = findNode(root.children, id);
    if (nested !== undefined) {
      return nested;
    }
  }
  return undefined;
}
