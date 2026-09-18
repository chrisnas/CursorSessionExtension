import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../src/model';
import { linkSubagentParents, mergeSessions } from '../src/catalog';
import { workspaceFromRoots } from '../src/workspace';

describe('Cursor catalog merge', () => {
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
