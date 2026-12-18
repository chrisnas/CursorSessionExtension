import { describe, expect, it } from 'vitest';
import { unknownWorkspace, type SessionInfo } from '../src/model';
import { workspaceFromRoots } from '../src/workspace';
import { SessionWorkspaceInferrer } from '../src/workspaceInference';

const first = workspaceFromRoots(['C:/dev/ref_chain']);
const second = workspaceFromRoots(['C:/dev/main']);
const both = workspaceFromRoots([...first.roots, ...second.roots]);
const inferrer = new SessionWorkspaceInferrer();

function session(values: Partial<SessionInfo> = {}): SessionInfo {
  return {
    catalogId: 'cursor:abc:project:alias',
    nativeId: 'abc',
    title: 'Test',
    sessionKind: 'main',
    workspace: unknownWorkspace,
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: [],
    metadata: {},
    ...values
  };
}

describe('SessionWorkspaceInferrer', () => {
  it('uses a unique normalized slug without changing identity or source metadata', () => {
    const source = session({
      metadata: {
        'cursor.projectKey': 'c--DEV-ref-chain',
        'cursor.toolPaths': JSON.stringify(['C:/dev/main/src/file.cpp']),
        'cursor.observedRoots': '[]',
        'cursor.promptPaths': '[]'
      }
    });
    const [result] = inferrer.infer([source], [first, second]);

    // 90 vs 75: exactly the required winning margin.
    expect(result?.workspaceInference?.workspace).toBe(first);
    expect(result?.workspace).toBe(unknownWorkspace);
    expect(result?.catalogId).toBe(source.catalogId);
    expect(result?.nativeId).toBe(source.nativeId);
    expect(result?.metadata).toEqual({ 'cursor.projectKey': 'c--DEV-ref-chain' });
    expect(source.metadata['cursor.toolPaths']).toBeDefined();
    expect(source.workspaceInference).toBeUndefined();
  });

  it('uses only unique canonical native IDs, regardless of order or case', () => {
    const alias = session({ metadata: { 'cursor.projectKey': 'empty-window' } });
    const canonical = session({ catalogId: 'cursor:ABC', nativeId: 'ABC', workspace: first });
    const duplicate = session({ catalogId: 'cursor:other', workspace: second });

    const [placed] = inferrer.infer([alias, canonical], []);
    expect(placed?.workspaceInference?.workspace).toBe(first);
    const [ambiguous] = inferrer.infer([alias, canonical, duplicate], []);
    expect(ambiguous?.workspaceInference).toBeUndefined();
  });

  it('rejects colliding slugs and does not promote predictions into evidence', () => {
    const collision = workspaceFromRoots(['C:/dev/ref/chain']);
    const source = session({ metadata: { 'cursor.projectKey': 'c-dev-ref-chain' } });
    const alias = session({ catalogId: 'cursor:abc' });
    expect(inferrer.infer([source], [first, collision])[0]?.workspaceInference)
      .toBeUndefined();
    const [placed, unplaced] = inferrer.infer([source, alias], [first]);
    expect(placed?.workspaceInference?.workspace).toBe(first);
    expect(unplaced?.workspaceInference).toBeUndefined();
  });

  it('preserves confirmed single roots and explicit multiroots, clearing stale hints', () => {
    for (const workspace of [first, both]) {
      const source = session({
        workspace,
        workspaceInference: { workspace: second, evidence: ['stale'] },
        metadata: {
          'cursor.workspaceResolution': 'explicit-workspace-roots',
          'cursor.projectKey': 'c-dev-main',
          'cursor.toolPaths': JSON.stringify(['C:/dev/main/file'])
        }
      });
      const [result] = inferrer.infer([source], [first, second]);
      expect(result?.workspace).toBe(workspace);
      expect(result?.workspaceInference).toBeUndefined();
      expect(result?.metadata).not.toHaveProperty(['cursor.toolPaths']);
      expect(source.workspaceInference).toBeDefined();
    }
  });

  it('can place aggregated roots for display while keeping the full set', () => {
    const source = session({
      workspace: both,
      metadata: {
        'cursor.projectKey': 'c-dev-ref-chain',
        'cursor.toolPaths': JSON.stringify(['C:/dev/main/file'])
      }
    });
    const [result] = inferrer.infer([source], [first, second]);
    expect(result?.workspaceInference?.workspace).toBe(first);
    expect(result?.workspace).toBe(both);
  });

  it.each(['cursor.toolPaths', 'cursor.observedRoots', 'cursor.promptPaths'])(
    'matches the deepest complete root for %s',
    field => {
      const parent = workspaceFromRoots(['C:/dev']);
      const source = session({
        metadata: { [field]: JSON.stringify(['file:///c:/DEV/main/src/My%20File.ts']) }
      });
      const [result] = inferrer.infer([source], [parent, second, both]);
      expect(result?.workspaceInference?.workspace).toBe(second);
      expect(result?.metadata).toEqual({});
    }
  );

  it('ignores malformed metadata and sibling path prefixes', () => {
    const source = session({
      metadata: {
        'cursor.toolPaths': 'invalid',
        'cursor.observedRoots': '{}',
        'cursor.promptPaths': JSON.stringify([null, 2, 'C:/dev/main-other/file', 'main/file'])
      }
    });
    const [result] = inferrer.infer([source], [second]);
    expect(result?.workspaceInference).toBeUndefined();
    expect(result?.metadata).toEqual({});
  });

  it('requires independent evidence, not repeated paths, to resolve a close score', () => {
    const metadata = {
      'cursor.toolPaths': JSON.stringify(['C:/dev/main/a', 'C:/dev/main/b']),
      'cursor.promptPaths': JSON.stringify(['C:/dev/ref_chain/src'])
    };
    const close = session({ metadata });
    const corroborated = session({
      metadata: { ...metadata, 'cursor.observedRoots': JSON.stringify(second.roots) }
    });
    const [ambiguous, winner] = inferrer.infer([close, corroborated], [first, second]);
    expect(ambiguous?.workspaceInference).toBeUndefined(); // 75 vs 65
    expect(winner?.workspaceInference?.workspace).toBe(second); // 80 vs 65
    expect(winner?.workspaceInference?.evidence).toHaveLength(2);
  });
});
