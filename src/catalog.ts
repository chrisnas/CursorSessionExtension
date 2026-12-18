import type { CursorPaths } from './cursorPaths';
import {
  catalogSchemaVersion,
  type CatalogSnapshot,
  type DiscoveryLimits,
  type PlanActivity,
  type PlanInfo,
  type SessionInfo,
  type WorkspaceInfo
} from './model';
import { bindPlans, PlanScanner } from './plans';
import { SessionRelationships } from './sessionRelationships';
import { readDesktopCatalog } from './sqliteCatalog';
import { TranscriptCatalogReader } from './transcripts';
import { contentHash, errorMessage, maximum, minimum } from './util';
import { sameWorkspace } from './workspace';
import { SessionWorkspaceInferrer } from './workspaceInference';

export class CursorCatalogService {
  private readonly transcripts: TranscriptCatalogReader;
  private readonly plans: PlanScanner;
  private previousDesktop: SessionInfo[] = [];
  private _workspaces: WorkspaceInfo[] = [];
  private readonly _inferrer = new SessionWorkspaceInferrer();
  private previousTranscripts: SessionInfo[] = [];
  private previousPlans: PlanInfo[] = [];

  public constructor(
    private readonly paths: CursorPaths,
    private readonly limits: DiscoveryLimits
  ) {
    this.transcripts = new TranscriptCatalogReader(
      paths.projectsRoot,
      limits
    );
    this.plans = new PlanScanner(paths.plansRoot, limits);
  }

  public async scan(
    writerInstanceId: string,
    writerExtensionVersion: string,
    signal?: AbortSignal,
    onPreview?: (snapshot: CatalogSnapshot) => void
  ): Promise<CatalogSnapshot> {
    signal?.throwIfAborted();
    const warnings: string[] = [];
    const desktop: SessionInfo[] = [];
    const transcripts: SessionInfo[] = [];
    let nextPreview = 0;
    const report = (source: SessionInfo[]) => onPreview && ((batch: SessionInfo[]) => {
      signal?.throwIfAborted();
      source.push(...batch);
      if (Date.now() < nextPreview) {
        return;
      }
      const sessions = this.project(desktop, transcripts, []);
      onPreview({
        schemaVersion: catalogSchemaVersion,
        provisional: true,
        writerInstanceId,
        writerExtensionVersion,
        generatedAt: Date.now(),
        revision: `preview:${desktop.length}:${transcripts.length}`,
        sessions,
        plans: [],
        warnings: []
      });
      nextPreview = Date.now() + 400;
    });
    const [desktopResult, transcriptResult, planResult] =
      await Promise.allSettled([
        readDesktopCatalog(this.paths, this.limits, signal, report(desktop)),
        this.transcripts.scan(signal, report(transcripts)),
        this.plans.scan(signal)
      ]);
    signal?.throwIfAborted();

    if (desktopResult.status === 'fulfilled') {
      const { items, workspaces, complete } = desktopResult.value;
      // An unsupported table must not freeze updates from unrelated databases.
      this.previousDesktop = this.recover(items, this.previousDesktop, complete, s => s.catalogId);
      this._workspaces = this.recover(workspaces, this._workspaces, complete, w => w.key);
      warnings.push(...desktopResult.value.warnings);
    } else {
      warnings.push(
        `Desktop catalog scan failed; retaining the previous snapshot: ${errorMessage(
          desktopResult.reason
        )}`
      );
    }

    if (transcriptResult.status === 'fulfilled') {
      // The incremental reader recovers unreadable files individually. Do not
      // discard successful appends just because another file exceeded a limit.
      this.previousTranscripts = transcriptResult.value.items;
      warnings.push(...transcriptResult.value.warnings);
    } else {
      warnings.push(
        `Transcript scan failed; retaining the previous snapshot: ${errorMessage(
          transcriptResult.reason
        )}`
      );
    }

    if (planResult.status === 'fulfilled') {
      this.previousPlans = this.recover(
        planResult.value.items, this.previousPlans, planResult.value.complete, plan => plan.catalogId
      );
      warnings.push(...planResult.value.warnings);
    } else {
      warnings.push(
        `Plan scan failed; retaining the previous snapshot: ${errorMessage(
          planResult.reason
        )}`
      );
    }

    const sessions = this.project(this.previousDesktop, this.previousTranscripts, warnings);
    const plans = bindPlans(this.previousPlans, sessions);
    const generatedAt = Date.now();
    const revision = contentHash(
      JSON.stringify({
        sessions,
        plans,
        warnings: warnings.slice(0, 200)
      })
    );
    return {
      schemaVersion: catalogSchemaVersion,
      revision,
      generatedAt,
      writerInstanceId,
      writerExtensionVersion,
      sessions,
      plans,
      warnings: warnings.slice(0, 200)
    };
  }

  private recover<T>(items: T[], previous: T[], complete: boolean, key: (item: T) => string): T[] {
    if (complete || !previous.length) {
      return items;
    }
    const seen = new Set(items.map(key));
    return [...items, ...previous.filter(item => !seen.has(key(item)))];
  }

  private project(desktop: SessionInfo[], transcripts: SessionInfo[], warnings: string[]): SessionInfo[] {
    const merged = mergeSessions(desktop, transcripts).filter(
      session => session.hasContent || session.workspace.kind === 'normal'
    );
    const sessions = this._inferrer.infer(merged, this._workspaces);
    return new SessionRelationships(sessions, warnings).reconcile();
  }
}

export function mergeSessions(
  desktopSessions: readonly SessionInfo[],
  transcriptSessions: readonly SessionInfo[]
): SessionInfo[] {
  const desktopByNative = groupByNative(desktopSessions);
  const transcriptsByNative = groupByNative(transcriptSessions);
  const merged = new Map<string, SessionInfo>();

  for (const desktop of desktopSessions) {
    merged.set(desktop.catalogId, cloneSession(desktop));
  }

  for (const transcript of transcriptSessions) {
    const desktopMatches =
      desktopByNative.get(transcript.nativeId.toLocaleUpperCase()) ?? [];
    const transcriptMatches =
      transcriptsByNative.get(transcript.nativeId.toLocaleUpperCase()) ?? [];
    const workspaceMatches = desktopMatches.filter(
      desktop =>
        desktop.workspace.kind !== 'unknown' &&
        transcript.workspace.kind !== 'unknown' &&
        sameWorkspace(desktop.workspace, transcript.workspace)
    );
    const match =
      workspaceMatches.length === 1
        ? workspaceMatches[0]
        : desktopMatches.length === 1 && transcriptMatches.length === 1
          ? desktopMatches[0]
          : undefined;

    if (match === undefined) {
      const current = merged.get(transcript.catalogId);
      merged.set(
        transcript.catalogId,
        current === undefined
          ? cloneSession(transcript)
          : mergePair(current, transcript)
      );
      continue;
    }

    const current = merged.get(match.catalogId) ?? match;
    merged.set(match.catalogId, mergePair(current, transcript));
  }

  return [...merged.values()].sort(compareSessions);
}

export function linkSubagentParents(
  sessions: readonly SessionInfo[],
  warnings: string[] = []
): SessionInfo[] {
  return new SessionRelationships(sessions.map(cloneSession), warnings).reconcile();
}

function mergePair(
  desktopOrCurrent: SessionInfo,
  transcript: SessionInfo
): SessionInfo {
  const desktopTitleIsIdentity =
    desktopOrCurrent.title === desktopOrCurrent.nativeId;
  const desktopFallback = desktopOrCurrent.metadata['cursor.timestampProvenance'];
  const transcriptFallback = transcript.metadata['cursor.timestampProvenance'];
  // A database write by another session is not evidence of recent activity.
  const observed = maximum(
    desktopFallback ? undefined : desktopOrCurrent.lastActivity,
    transcriptFallback ? undefined : transcript.lastActivity
  );
  const latest = observed ?? transcript.lastActivity ?? desktopOrCurrent.lastActivity;
  return {
    ...desktopOrCurrent,
    catalogId: desktopOrCurrent.catalogId,
    title:
      desktopTitleIsIdentity && transcript.title !== transcript.nativeId
        ? transcript.title
        : desktopOrCurrent.title,
    workspace:
      desktopOrCurrent.workspace.kind !== 'unknown'
        ? desktopOrCurrent.workspace
        : transcript.workspace,
    startedAt: minimum(
      desktopOrCurrent.startedAt,
      transcript.startedAt
    ),
    lastActivity: latest,
    transcriptPaths: uniquePaths([
      ...desktopOrCurrent.transcriptPaths,
      ...transcript.transcriptPaths
    ]),
    selectedInStore:
      desktopOrCurrent.selectedInStore || transcript.selectedInStore,
    hasContent: desktopOrCurrent.hasContent || transcript.hasContent,
    model: transcript.model ?? desktopOrCurrent.model,
    mode: transcript.mode ?? desktopOrCurrent.mode,
    planActivities: deduplicateActivities([
      ...desktopOrCurrent.planActivities,
      ...transcript.planActivities
    ]),
    metadata: {
      ...transcript.metadata,
      ...desktopOrCurrent.metadata,
      'cursor.timestampProvenance': observed !== undefined ? undefined :
        transcript.lastActivity !== undefined ? transcriptFallback : desktopFallback,
      'cursor.mergedSources': 'desktop-sqlite,agent-transcript'
    }
  };
}

function groupByNative(
  sessions: readonly SessionInfo[]
): Map<string, SessionInfo[]> {
  const result = new Map<string, SessionInfo[]>();
  for (const session of sessions) {
    const key = session.nativeId.toLocaleUpperCase();
    const items = result.get(key) ?? [];
    items.push(session);
    result.set(key, items);
  }
  return result;
}

function cloneSession(session: SessionInfo): SessionInfo {
  return {
    ...session,
    sessionKind: session.sessionKind ?? 'main',
    workspace: {
      ...session.workspace,
      roots: [...session.workspace.roots]
    },
    transcriptPaths: [...session.transcriptPaths],
    planActivities: session.planActivities.map(activity => ({
      ...activity
    })),
    metadata: { ...session.metadata }
  };
}

function deduplicateActivities(
  activities: PlanActivity[]
): PlanActivity[] {
  return [...new Map(activities.map(item => [item.id, item])).values()];
}

function uniquePaths(paths: string[]): string[] {
  return [
    ...new Map(
      paths.map(item => [item.toLocaleUpperCase(), item])
    ).values()
  ];
}

function compareSessions(left: SessionInfo, right: SessionInfo): number {
  return (
    left.workspace.label.localeCompare(right.workspace.label, undefined, {
      sensitivity: 'base'
    }) ||
    (right.lastActivity ?? 0) - (left.lastActivity ?? 0) ||
    left.title.localeCompare(right.title, undefined, {
      sensitivity: 'base'
    }) ||
    left.nativeId.localeCompare(right.nativeId)
  );
}
