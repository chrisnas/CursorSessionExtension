import { describe, expect, it } from 'vitest';
import { unknownWorkspace, type SessionInfo } from '../src/model';
import { linkSubagentParents, mergeSessions } from '../src/catalog';
import { workspaceFromRoots } from '../src/workspace';

describe('Cursor catalog merge', () => {
  const composer = (id: string, parent?: string) => session({
    catalogId: `cursor:${id}`, nativeId: id, title: id,
    workspace: workspaceFromRoots(['C:/repo']), selectedInStore: false,
    transcriptPaths: [], metadata: { 'cursor.parentComposerId': parent }
  });

  it('prefers explicit SQLite parents and keeps nested placement display-only', () => {
    const root = composer('root');
    root.metadata['cursor.childSessionIds'] = 'child,grandchild';
    const child = composer('child', 'root');
    const grandchild = composer('grandchild', 'child');
    child.workspace = grandchild.workspace = unknownWorkspace;
    const linked = linkSubagentParents([grandchild, child, root]);
    expect(linked[0]).toMatchObject({
      sessionKind: 'subagent', parentSessionId: child.catalogId,
      workspace: unknownWorkspace, workspaceInference: { workspace: root.workspace }
    });
    expect(linked[1]?.parentSessionId).toBe(root.catalogId);
  });

  it('breaks cycles, keeps orphans and does not choose between conflicting parents', () => {
    const a = composer('a', 'b');
    const b = composer('b', 'a');
    a.metadata['cursor.childSessionIds'] = b.metadata['cursor.childSessionIds'] = 'shared';
    const warnings: string[] = [];
    const linked = linkSubagentParents([a, b, composer('orphan', 'absent'), composer('shared')], warnings);
    expect(linked).toHaveLength(4);
    expect(linked.filter(item => item.parentSessionId)).toHaveLength(1);
    expect(warnings.join()).toMatch(/cycle/i);
    expect(warnings.join()).toContain('orphan');
    expect(warnings.join()).toContain('shared');
  });

  it('does not let side-chat seed turns claim plans in either session', () => {
    const root = composer('root');
    root.metadata['cursor.childSessionIds'] = 'side';
    root.planActivities = [1, 2].map(turnNumber => ({
      id: `turn${turnNumber}`, nativeSessionId: 'root', sourceSessionId: 'side',
      turnNumber, sourcePath: 'side.jsonl', kind: 'created', successful: true
    }));
    const side = composer('side', 'root');
    side.subagentType = 'side-chat';
    side.metadata['cursor.sideChatSeedTurnCount'] = '1';
    side.planActivities = [{ ...root.planActivities[0]!, id: 'copy', nativeSessionId: 'side' }];
    const [parent, chat] = linkSubagentParents([root, side]);
    expect(parent?.planActivities).toEqual([]);
    expect(chat?.parentSessionId).toBeUndefined();
    expect(chat?.sessionKind).toBe('main');
    expect(chat?.planActivities).toMatchObject([{ id: 'turn2', nativeSessionId: 'side' }]);
    expect(root.planActivities).toHaveLength(2);
  });

  it('prefers observed timestamps over database writes and retains the latest transcript model', () => {
    const desktop = composer('same');
    desktop.metadata['cursor.timestampProvenance'] = 'database-mtime';
    desktop.lastActivity = 900;
    desktop.model = 'old';
    const transcript = composer('same');
    transcript.lastActivity = 400;
    transcript.model = 'new';
    const [merged] = mergeSessions([desktop], [transcript]);
    expect(merged?.lastActivity).toBe(400);
    expect(merged?.metadata['cursor.timestampProvenance']).toBeUndefined();
    expect(merged?.model).toBe('new');
  });

  it('merges desktop and transcript records with one native identity', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const desktop = session({
      catalogId: 'cursor:abc',
      nativeId: 'abc',
      title: 'Desktop title',
      workspace,
      selectedInStore: true,
      transcriptPaths: []
    });
    const transcript = session({
      catalogId: 'cursor:abc:project:123',
      nativeId: 'abc',
      title: 'Transcript prompt',
      workspace,
      selectedInStore: false,
      transcriptPaths: [String.raw`C:\transcripts\abc.jsonl`]
    });

    const merged = mergeSessions([desktop], [transcript]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.catalogId).toBe('cursor:abc');
    expect(merged[0]?.selectedInStore).toBe(true);
    expect(merged[0]?.transcriptPaths).toEqual(
      transcript.transcriptPaths
    );
  });

  it('does not merge duplicate native IDs from different workspaces', () => {
    const first = session({
      catalogId: 'cursor:same',
      nativeId: 'same',
      title: 'Desktop',
      workspace: workspaceFromRoots([String.raw`C:\one`]),
      selectedInStore: false,
      transcriptPaths: []
    });
    const secondDesktop = session({
      catalogId: 'cursor:same:desktop:two',
      nativeId: 'same',
      title: 'Desktop two',
      workspace: workspaceFromRoots([String.raw`C:\two`]),
      selectedInStore: false,
      transcriptPaths: []
    });
    const transcript = session({
      catalogId: 'cursor:same:project:two',
      nativeId: 'same',
      title: 'Transcript',
      workspace: workspaceFromRoots([String.raw`C:\three`]),
      selectedInStore: false,
      transcriptPaths: ['two.jsonl']
    });

    const merged = mergeSessions(
      [first, secondDesktop],
      [transcript]
    );
    expect(merged).toHaveLength(3);
  });

  it('links desktop subagents to parents discovered from transcript layout', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const parent = session({
      catalogId: 'cursor:parent',
      nativeId: 'parent',
      title: 'Main session',
      workspace,
      selectedInStore: false,
      transcriptPaths: ['parent.jsonl'],
      metadata: {
        'cursor.childSessionIds': 'child'
      }
    });
    const child = session({
      catalogId: 'cursor:child',
      nativeId: 'child',
      title: 'Inspect implementation',
      sessionKind: 'subagent',
      subagentType: 'explore',
      workspace,
      selectedInStore: false,
      transcriptPaths: []
    });

    const linked = linkSubagentParents([parent, child]);
    expect(
      linked.find(item => item.nativeId === 'child')
    ).toMatchObject({
      sessionKind: 'subagent',
      parentSessionId: 'cursor:parent',
      subagentType: 'explore'
    });
  });
});

function session(
  values: Partial<SessionInfo> &
    Pick<
      SessionInfo,
      | 'catalogId'
      | 'nativeId'
      | 'title'
      | 'workspace'
      | 'selectedInStore'
      | 'transcriptPaths'
    >
): SessionInfo {
  return {
    sessionKind: 'main',
    hasContent: true,
    planActivities: [],
    metadata: {},
    ...values
  };
}
