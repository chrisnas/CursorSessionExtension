import { describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../src/model';
import { workspaceFromRoots } from '../src/workspace';

vi.mock('vscode', () => ({}));

import { renderSessionDetails } from '../src/sessionDetails';

describe('persistent session details', () => {
  it('renders full scrollable details omitted from the compact tooltip', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const parent = session('parent', 'Main session', workspace);
    const child = session('child', 'Inspect catalog', workspace);
    child.sessionKind = 'subagent';
    child.parentSessionId = parent.catalogId;
    child.subagentType = 'explore';
    child.model = 'claude-sonnet-5';
    child.mode = 'agent';
    child.transcriptPaths = [
      String.raw`C:\transcripts\child.jsonl`
    ];
    child.metadata = {
      'cursor.source': 'desktop-sqlite'
    };

    const markdown = renderSessionDetails(
      child,
      parent,
      [],
      {
        lifecycle: 'unknown',
        location: 'selected',
        evidence: 'Cursor SQLite selected-composer hint'
      }
    );

    expect(markdown).toContain('# Inspect catalog');
    expect(markdown).toContain('Subagent \\(explore\\)');
    expect(markdown).toContain('claude\\-sonnet\\-5');
    expect(markdown).toContain('Main session \\(parent\\)');
    expect(markdown).toContain(
      String.raw`C:\transcripts\child.jsonl`
    );
    expect(markdown).toContain('desktop-sqlite');
  });
});

function session(
  id: string,
  title: string,
  workspace: ReturnType<typeof workspaceFromRoots>
): SessionInfo {
  return {
    catalogId: `cursor:${id}`,
    nativeId: id,
    title,
    sessionKind: 'main',
    workspace,
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: [],
    metadata: {}
  };
}
