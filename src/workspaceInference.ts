import path from 'node:path';
import type { SessionInfo, WorkspaceInfo } from './model';
import { asArray } from './util';
import { normalizeRoot } from './workspace';

const scores = {
  'Native session ID': 95,
  'Project key': 90,
  'Tool target': 75,
  'Observed workspace root': 70,
  'Prompt path': 65
} as const;
type Signal = keyof typeof scores;
const pathSignals = [
  ['cursor.toolPaths', 'Tool target'],
  ['cursor.observedRoots', 'Observed workspace root'],
  ['cursor.promptPaths', 'Prompt path']
] as const;
const minimumScore = 60;
const minimumMargin = 15;

// null means multiple workspaces share the lookup key (not a missing key).
type Lookup = Map<string, WorkspaceInfo | null>;

class WorkspaceIndex {
  private readonly _byKey = new Map<string, WorkspaceInfo>();
  private readonly _byRoot: Lookup = new Map();
  private readonly _byProject: Lookup = new Map();
  private readonly _byNativeId: Lookup = new Map();

  public constructor(
    sessions: readonly SessionInfo[],
    workspaces: readonly WorkspaceInfo[]
  ) {
    for (const workspace of workspaces) {
      this.addWorkspace(workspace);
    }
    for (const session of sessions) {
      const workspace = this.addWorkspace(session.workspace);
      if (workspace !== undefined) {
        const id = session.nativeId.trim().toUpperCase();
        this.index(this._byNativeId, id, workspace);
      }
    }
  }

  public nativeId(id: string): WorkspaceInfo | undefined {
    return this._byNativeId.get(id.trim().toUpperCase()) ?? undefined;
  }

  public project(key: string | undefined): WorkspaceInfo | undefined {
    if (!key) {
      return undefined;
    }
    const slug = this.slug(key);
    return slug === 'EMPTY-WINDOW'
      ? undefined
      : this._byProject.get(slug) ?? undefined;
  }

  public mostSpecific(value: string): WorkspaceInfo | undefined {
    const normalized = normalizeRoot(value);
    if (normalized === undefined) {
      return undefined;
    }

    // Walk ancestors, not all known workspaces. An ambiguous match at the
    // deepest root must not fall back to a less specific parent.
    let current = normalized.toUpperCase();
    const paths = current.startsWith('/') ? path.posix : path.win32;
    for (;;) {
      const match = this._byRoot.get(current);
      if (match !== undefined) {
        return match ?? undefined;
      }
      const parent = paths.dirname(current);
      if (parent === current) {
        return undefined;
      }
      current = parent;
    }
  }

  private addWorkspace(workspace: WorkspaceInfo): WorkspaceInfo | undefined {
    if (workspace.kind !== 'normal' || workspace.roots.length !== 1) {
      return undefined;
    }
    const key = workspace.key.toUpperCase();
    const existing = this._byKey.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const root = normalizeRoot(workspace.roots[0]!);
    if (root === undefined) {
      return undefined;
    }
    this._byKey.set(key, workspace);
    this.index(this._byRoot, root.toUpperCase(), workspace);
    this.index(this._byProject, this.slug(root), workspace);
    return workspace;
  }

  private slug(value: string): string {
    return value
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '')
      .toUpperCase();
  }

  private index(lookup: Lookup, key: string, workspace: WorkspaceInfo): void {
    if (!key) {
      return;
    }
    const existing = lookup.get(key);
    if (existing !== workspace) {
      lookup.set(key, existing === undefined ? workspace : null);
    }
  }
}

export class SessionWorkspaceInferrer {
  public infer(
    sessions: readonly SessionInfo[],
    workspaces: readonly WorkspaceInfo[]
  ): SessionInfo[] {
    // Only canonical single roots supply evidence, never earlier predictions.
    const index = new WorkspaceIndex(sessions, workspaces);
    return sessions.map(session => {
      const metadata = { ...session.metadata };
      for (const [field] of pathSignals) {
        delete metadata[field];
      }
      const result = { ...session, metadata };
      delete result.workspaceInference;
      const { workspace } = session;
      if (
        workspace.kind === 'none' ||
        (workspace.kind === 'normal' && workspace.roots.length === 1) ||
        (workspace.roots.length > 1 &&
          metadata['cursor.workspaceResolution'] === 'explicit-workspace-roots')
      ) {
        return result;
      }

      const inference = this.rank(session, index);
      if (inference !== undefined) {
        result.workspaceInference = inference;
      }
      return result;
    });
  }

  private rank(
    session: SessionInfo,
    index: WorkspaceIndex
  ): SessionInfo['workspaceInference'] {
    const signals = new Map<WorkspaceInfo, Set<Signal>>();
    const add = (workspace: WorkspaceInfo | undefined, signal: Signal): void => {
      if (workspace !== undefined) {
        const kinds = signals.get(workspace) ?? new Set<Signal>();
        kinds.add(signal);
        signals.set(workspace, kinds);
      }
    };
    const { metadata } = session;
    add(index.nativeId(session.nativeId), 'Native session ID');
    add(index.project(metadata['cursor.projectKey']), 'Project key');
    for (const root of session.workspace.roots) {
      add(index.mostSpecific(root), 'Observed workspace root');
    }
    for (const [field, kind] of pathSignals) {
      for (const value of this.paths(metadata[field])) {
        add(index.mostSpecific(value), kind);
      }
    }

    let winner: SessionInfo['workspaceInference'];
    let best = 0;
    let second = 0;
    for (const [workspace, kinds] of signals) {
      const evidence = [...kinds];
      const strongest = Math.max(...evidence.map(kind => scores[kind]));
      const score = Math.min(99, strongest + 5 * (kinds.size - 1));
      if (score > best) {
        second = best;
        best = score;
        winner = { workspace, evidence };
      } else {
        second = Math.max(second, score);
      }
    }
    return best >= minimumScore && best - second >= minimumMargin
      ? winner
      : undefined;
  }

  private paths(encoded: string | undefined): string[] {
    if (!encoded) {
      return [];
    }
    try {
      return asArray(JSON.parse(encoded)).filter(
        (item): item is string => typeof item === 'string'
      );
    } catch {
      return [];
    }
  }
}
