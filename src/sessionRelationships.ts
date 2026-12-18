import type { SessionInfo } from './model';
import { sameWorkspace } from './workspace';

// SQLite describes the actual parent; the transcript directory can instead be
// the top-level ancestor. Resolve native IDs before building the display tree.
export class SessionRelationships {
  private readonly _byNative = new Map<string, SessionInfo[]>();
  private readonly _parents = new Map<SessionInfo, SessionInfo>();
  private readonly _transcriptParents = new Map<SessionInfo, Set<SessionInfo>>();

  public constructor(
    private readonly _sessions: SessionInfo[],
    private readonly _warnings: string[]
  ) {
    for (const session of _sessions) {
      const key = session.nativeId.toUpperCase();
      const group = this._byNative.get(key) ?? [];
      group.push(session);
      this._byNative.set(key, group);
    }
  }

  public reconcile(): SessionInfo[] {
    for (const parent of this._sessions) {
      for (const id of parent.metadata['cursor.childSessionIds']?.split(',') ?? []) {
        const child = this.resolve(id.trim(), parent);
        if (!child || child === parent) {
          continue;
        }
        const parents = this._transcriptParents.get(child) ?? new Set();
        parents.add(parent);
        this._transcriptParents.set(child, parents);
      }
    }

    for (const child of this._sessions) {
      const nativeParent = child.metadata['cursor.parentComposerId'];
      const candidates = this._transcriptParents.get(child);
      if (child.subagentType?.toLowerCase() === 'side-chat') {
        child.sessionKind = 'main';
        delete child.parentSessionId;
        this.separateSideChat(child, candidates);
        continue;
      }
      const parent = nativeParent
        ? this.resolve(nativeParent, child)
        : candidates?.size === 1 ? [...candidates][0] : undefined;
      if (parent) {
        child.sessionKind = 'subagent';
        this._parents.set(child, parent);
      } else if (nativeParent || candidates) {
        delete child.parentSessionId;
        this._warnings.push(`Missing or ambiguous parent for '${child.nativeId}'; retained separately.`);
      }
    }
    this.attachChildren();
    return this._sessions;
  }

  private resolve(id: string, related: SessionInfo): SessionInfo | undefined {
    const candidates = this._byNative.get(id.toUpperCase()) ?? [];
    if (candidates.length === 1) {
      return candidates[0];
    }
    const matches = candidates.filter(candidate =>
      related.workspace.kind === 'normal' && sameWorkspace(candidate.workspace, related.workspace)
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private separateSideChat(child: SessionInfo, parents?: Set<SessionInfo>): void {
    // A nested JSONL file was initially aggregated into the enclosing session.
    // Move its own activity back to the side chat, excluding copied seed turns.
    const activities = new Map(child.planActivities.map(item => [item.id, item]));
    for (const parent of parents ?? []) {
      parent.planActivities = parent.planActivities.filter(activity => {
        if (activity.sourceSessionId?.toUpperCase() !== child.nativeId.toUpperCase()) {
          return true;
        }
        activities.set(activity.id, { ...activity, nativeSessionId: child.nativeId });
        return false;
      });
    }
    const seeds = Number(child.metadata['cursor.sideChatSeedTurnCount'] ?? 0);
    child.planActivities = [...activities.values()].filter(activity =>
      activity.turnNumber === undefined || activity.turnNumber > seeds ||
      (activity.sourceSessionId !== undefined &&
        activity.sourceSessionId.toUpperCase() !== child.nativeId.toUpperCase())
    );
  }

  private attachChildren(): void {
    const done = new Set<SessionInfo>();
    for (const child of this._parents.keys()) {
      const chain = new Set<SessionInfo>();
      let cursor: SessionInfo | undefined = child;
      while (cursor && !done.has(cursor)) {
        if (chain.has(cursor)) {
          this._warnings.push(`Cycle in Cursor parent relationships at '${cursor.nativeId}'.`);
          // Break only the cycle. Descendants can still be displayed normally.
          this._parents.delete(cursor);
          delete cursor.parentSessionId;
          break;
        }
        chain.add(cursor);
        cursor = this._parents.get(cursor);
      }
      for (const session of [...chain].reverse()) {
        done.add(session);
        const parent = this._parents.get(session);
        if (!parent) {
          continue;
        }
        session.parentSessionId = parent.catalogId;
        const placement = parent.workspaceInference?.workspace ?? parent.workspace;
        if (session.workspace.kind === 'unknown' && placement.kind === 'normal') {
          session.workspaceInference = { workspace: placement, evidence: ['Parent session'] };
        }
      }
    }
  }
}
