import { opendir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import {
  type DiscoveryLimits,
  type PlanActivity,
  type PlanInfo,
  type SessionInfo,
  type SourceResult,
  unknownWorkspace
} from './model';
import { pathKey, PlanEvidenceExtractor, PlanWorkspaceInferrer } from './planEvidence';
import {
  asArray,
  asString,
  contentHash,
  errorMessage,
  firstString,
  isMissingPath,
  isRecord,
  normalizeLine,
  normalizeNewlines,
  parseTimestamp,
  stableHash
} from './util';

interface PlanShape {
  name?: string;
  overview?: string;
  todos: Array<{ id?: string; content?: string }>;
}

interface ParsedPlanDocument extends PlanShape {
  body: string;
  hasFrontMatter: boolean;
  isProject?: boolean;
  warnings: string[];
}

interface CachedPlan {
  size: number;
  mtimeMs: number;
  plan: PlanInfo;
}

export function computeStructuredKey(shape: PlanShape): string {
  return [
    `name:${normalizeLine(shape.name)}`,
    `overview:${normalizeLine(shape.overview)}`,
    ...shape.todos.map(
      todo =>
        `todo:${normalizeLine(todo.id)}=${normalizeLine(todo.content)}`
    )
  ].join('\n');
}

export function parsePlanDocument(contents: string): ParsedPlanDocument {
  const normalized = normalizeNewlines(contents);
  const warnings: string[] = [];
  if (!normalized.startsWith('---\n')) {
    return {
      todos: [],
      body: normalized,
      hasFrontMatter: false,
      warnings
    };
  }

  const closing = normalized.indexOf('\n---', 3);
  if (closing < 0) {
    return {
      todos: [],
      body: normalized,
      hasFrontMatter: false,
      warnings: ['The plan starts YAML front matter but has no closing delimiter.']
    };
  }

  const frontMatter = normalized.slice(4, closing + 1);
  let bodyStart = closing + 4;
  if (normalized[bodyStart] === '\n') {
    bodyStart++;
  }

  try {
    const root = parseDocument(frontMatter, {
      uniqueKeys: false
    }).toJS() as unknown;
    if (!isRecord(root)) {
      throw new Error('The YAML root is not an object.');
    }

    const todos = asArray(root['todos']).map(item => {
      if (typeof item === 'string') {
        return { content: item };
      }
      return isRecord(item)
        ? {
            id: asString(item['id']),
            content: asString(item['content'])
          }
        : {};
    });

    return {
      name: asString(root['name']),
      overview: asString(root['overview']),
      todos,
      body: normalized.slice(bodyStart),
      hasFrontMatter: true,
      isProject:
        typeof root['isProject'] === 'boolean'
          ? root['isProject']
          : undefined,
      warnings
    };
  } catch (error) {
    warnings.push(
      `Could not parse plan YAML: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return {
      todos: [],
      body: normalized.slice(bodyStart),
      hasFrontMatter: true,
      warnings
    };
  }
}

export class PlanScanner {
  private readonly _cache = new Map<string, CachedPlan>();

  public constructor(
    private readonly _plansRoot: string,
    private readonly _limits: DiscoveryLimits
  ) {}

  public async scan(signal?: AbortSignal): Promise<SourceResult<PlanInfo>> {
    signal?.throwIfAborted();
    const warnings: string[] = [];
    let complete = true;
    const paths: string[] = [];
    try {
      const directory = await opendir(this._plansRoot);
      for await (const entry of directory) {
        signal?.throwIfAborted();
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.plan.md')) {
          paths.push(path.join(this._plansRoot, entry.name));
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (isMissingPath(error)) {
        return { items: [], warnings, complete: true };
      }
      return {
        items: [],
        warnings: [`Could not enumerate Cursor plans: ${errorMessage(error)}`],
        complete: false
      };
    }

    signal?.throwIfAborted();
    paths.sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: 'base' })
    );
    const maximumFiles = Math.min(this._limits.maxSqliteRows, 10_000);
    if (paths.length > maximumFiles) {
      warnings.push(
        `Plan discovery stopped at ${maximumFiles} files.`
      );
      paths.length = maximumFiles;
      complete = false;
    }

    const seen = new Set(paths.map(item => pathKey(item)));
    for (const key of this._cache.keys()) {
      if (!seen.has(key)) {
        this._cache.delete(key);
      }
    }

    const plans: PlanInfo[] = [];
    for (const planPath of paths) {
      signal?.throwIfAborted();
      try {
        const info = await stat(planPath);
        signal?.throwIfAborted();
        const key = pathKey(planPath);
        const cached = this._cache.get(key);
        if (
          cached !== undefined &&
          cached.size === info.size &&
          cached.mtimeMs === info.mtimeMs
        ) {
          plans.push(cached.plan);
          continue;
        }
        if (info.size > this._limits.maxValueBytes) {
          warnings.push(
            `Plan '${planPath}' exceeds ${this._limits.maxValueBytes} bytes and was skipped.`
          );
          if (cached !== undefined) {
            plans.push(cached.plan);
          }
          complete = false;
          continue;
        }

        const markdown = await readFile(planPath, { encoding: 'utf8', signal });
        signal?.throwIfAborted();
        const document = parsePlanDocument(markdown);
        warnings.push(
          ...document.warnings.map(item => `${path.basename(planPath)}: ${item}`)
        );
        const stem = path
          .basename(planPath)
          .replace(/\.plan\.md$/i, '');
        const title = document.name ?? stem;
        const plan: PlanInfo = {
          catalogId: `cursor:plan:${safeId(stem)}:${stableHash(planPath, 10)}`,
          title,
          path: planPath,
          markdown,
          structuredKey: document.hasFrontMatter
            ? computeStructuredKey(document)
            : undefined,
          modifiedAt: info.mtimeMs,
          workspace: unknownWorkspace,
          bindingEvidence: 'unavailable',
          bindingReason: 'unbound'
        };
        this._cache.set(key, {
          size: info.size,
          mtimeMs: info.mtimeMs,
          plan
        });
        plans.push(plan);
      } catch (error) {
        signal?.throwIfAborted();
        warnings.push(
          `Could not read Cursor plan '${planPath}': ${errorMessage(error)}`
        );
        const cached = this._cache.get(pathKey(planPath));
        if (cached !== undefined) {
          plans.push(cached.plan);
        }
        complete = false;
      }
    }

    return { items: plans, warnings, complete };
  }
}

const evidenceExtractor = new PlanEvidenceExtractor();

export function planReferencesFromPrompt(
  nativeSessionId: string,
  sourcePath: string,
  text: string,
  timestamp: number | undefined
): PlanActivity[] {
  return evidenceExtractor.references(text).map(planPath => ({
    id: activityId(nativeSessionId, sourcePath, 'prompt', timestamp, planPath),
    kind: 'referenced',
    nativeSessionId,
    sourcePath,
    timestamp,
    planPath,
    successful: true,
    supportsWorkspaceInference: true
  }));
}

export function planActivitiesFromTool(
  nativeSessionId: string,
  sourcePath: string,
  toolName: string | undefined,
  input: unknown,
  timestamp: number | undefined,
  successful = true
): PlanActivity[] {
  if (toolName === undefined) {
    return [];
  }

  const normalizedTool = normalizeToolName(toolName);
  if (
    normalizedTool === 'createplan' ||
    normalizedTool === 'updateplan'
  ) {
    if (!isRecord(input)) {
      return [];
    }
    const todos = asArray(input['todos']).map(item =>
      isRecord(item)
        ? {
            id: asString(item['id']),
            content: asString(item['content'])
          }
        : {}
    );
    const key = computeStructuredKey({
      name: asString(input['name']),
      overview: asString(input['overview']),
      todos
    });
    const markdown = asString(input['plan']);
    return [
      {
        id: activityId(
          nativeSessionId,
          sourcePath,
          toolName,
          timestamp,
          key
        ),
        kind: normalizedTool === 'createplan' ? 'created' : 'updated',
        nativeSessionId,
        sourcePath,
        timestamp,
        structuredKey: key,
        markdown,
        successful
      }
    ];
  }

  const paths = evidenceExtractor.toolPaths(normalizedTool, input);
  return paths.map(({ planPath, kind }) => ({
    id: activityId(
      nativeSessionId,
      sourcePath,
      toolName,
      timestamp,
      planPath
    ),
    kind,
    nativeSessionId,
    sourcePath,
    timestamp,
    planPath,
    successful,
    supportsWorkspaceInference: false
  }));
}

export function planLastModifiedAt(
  plan: PlanInfo,
  sessions: readonly SessionInfo[] = []
): number {
  let latest = plan.modifiedAt ?? 0;
  if (plan.activityModifiedAt !== undefined) {
    return Math.max(latest, plan.activityModifiedAt);
  }
  const normalizedPlanPath = pathKey(plan.path);
  for (const session of sessions) {
    for (const activity of session.planActivities) {
      if (!activity.successful || activity.kind === 'referenced') {
        continue;
      }
      const activityAt = activity.timestamp ?? 0;
      if (
        activity.planPath !== undefined &&
        pathKey(activity.planPath) === normalizedPlanPath
      ) {
        latest = Math.max(latest, activityAt);
      } else if (
        plan.structuredKey !== undefined &&
        activity.structuredKey === plan.structuredKey
      ) {
        latest = Math.max(latest, activityAt);
      }
    }
  }
  return latest;
}

export function comparePlansByRecency(
  left: PlanInfo,
  right: PlanInfo,
  sessions: readonly SessionInfo[] = []
): number {
  return (
    planLastModifiedAt(right, sessions) -
      planLastModifiedAt(left, sessions) ||
    left.title.localeCompare(right.title, undefined, {
      sensitivity: 'base'
    }) ||
    left.path.localeCompare(right.path, undefined, { sensitivity: 'base' })
  );
}

class PlanMatches {
  public readonly owners = new Set<SessionInfo>();
  public readonly references = new Set<SessionInfo>();
  public latest = 0;

  public add(session: SessionInfo, activity: PlanActivity): void {
    if (activity.kind !== 'referenced') {
      this.owners.add(session);
      this.latest = Math.max(this.latest, activity.timestamp ?? 0);
    } else if (activity.supportsWorkspaceInference) {
      this.references.add(session);
    }
  }
}

export function bindPlans(
  plans: readonly PlanInfo[],
  sessions: readonly SessionInfo[]
): PlanInfo[] {
  const inferrer = new PlanWorkspaceInferrer(sessions);
  const plansByPath = new Map<string, number>();
  const plansByStructuredKey = new Map<string, number>();
  for (const plan of plans) {
    const key = pathKey(plan.path);
    plansByPath.set(key, (plansByPath.get(key) ?? 0) + 1);
    if (plan.structuredKey) {
      plansByStructuredKey.set(
        plan.structuredKey,
        (plansByStructuredKey.get(plan.structuredKey) ?? 0) + 1
      );
    }
  }
  // Index once instead of rescanning every session for every plan and sort
  // comparison. This work runs on the extension host after the worker returns.
  const byPath = new Map<string, PlanMatches>();
  const byContent = new Map<string, PlanMatches>();
  for (const session of sessions) {
    for (const activity of session.planActivities) {
      if (!activity.successful || (activity.kind === 'referenced' && !activity.supportsWorkspaceInference)) {
        continue;
      }
      const key = activity.planPath ? pathKey(activity.planPath) : undefined;
      if (key && plansByPath.has(key)) {
        const matches = byPath.get(key) ?? new PlanMatches();
        matches.add(session, activity);
        byPath.set(key, matches);
      }
      if (activity.structuredKey && plansByStructuredKey.has(activity.structuredKey)) {
        const matches = byContent.get(activity.structuredKey) ?? new PlanMatches();
        matches.add(session, activity);
        byContent.set(activity.structuredKey, matches);
      }
    }
  }
  const result: PlanInfo[] = [];

  for (const plan of plans) {
    const key = pathKey(plan.path);
    const uniquePath = plansByPath.get(key) === 1;
    const pathMatch = byPath.get(key);
    const contentMatch = plan.structuredKey ? byContent.get(plan.structuredKey) : undefined;
    const uniqueContent = !!plan.structuredKey && plansByStructuredKey.get(plan.structuredKey) === 1;
    const explicit = uniquePath && !!pathMatch?.owners.size;
    const duplicateMatch = (!uniquePath && !!pathMatch?.owners.size) ||
      (!uniqueContent && !!contentMatch?.owners.size);
    const activityModifiedAt = Math.max(
      uniquePath ? pathMatch?.latest ?? 0 : 0,
      uniqueContent ? contentMatch?.latest ?? 0 : 0
    );
    const candidates = new Map<string, SessionInfo>();
    for (const match of [uniquePath ? pathMatch : undefined, uniqueContent ? contentMatch : undefined]) {
      for (const session of match?.owners ?? []) {
        candidates.set(session.catalogId, session);
      }
    }

    // Explicit edits strengthen a matching creator, but never override a
    // different creator. A non-unique locator cannot supply a candidate.
    if (candidates.size !== 1) {
      result.push({
        ...plan,
        activityModifiedAt,
        workspaceInference: inferrer.infer(plan, uniquePath ? pathMatch?.references ?? [] : []),
        boundSessionId: undefined,
        bindingReason: candidates.size > 1 || duplicateMatch ? 'ambiguous' : 'unbound',
        bindingEvidence: 'unavailable'
      });
      continue;
    }

    const session = [...candidates.values()][0]!;
    result.push({
      ...plan,
      activityModifiedAt,
      workspace: session.workspace,
      workspaceInference: session.workspaceInference,
      boundSessionId: session.catalogId,
      bindingReason: explicit ? 'explicit-path' : 'structured-content',
      bindingEvidence: explicit ? 'observed' : 'corroborated'
    });
  }

  return result.sort((left, right) =>
    comparePlansByRecency(left, right, sessions)
  );
}

function normalizeToolName(toolName: string): string {
  return toolName.toLocaleLowerCase().replace(/[^a-z0-9]/g, '');
}

function activityId(
  nativeSessionId: string,
  sourcePath: string,
  toolName: string,
  timestamp: number | undefined,
  discriminator: string
): string {
  return `plan-activity:${stableHash(
    [
      nativeSessionId,
      sourcePath,
      toolName,
      timestamp?.toString() ?? '',
      discriminator
    ].join('\0'),
    24
  )}`;
}

function safeId(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return safe.length > 0 ? safe : contentHash(value).slice(0, 16);
}

export function timestampFromPlanInput(value: unknown): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return (
    parseTimestamp(value['timestamp']) ??
    parseTimestamp(value['createdAt']) ??
    parseTimestamp(value['updatedAt'])
  );
}

export function toolNameFrom(value: unknown): string | undefined {
  return isRecord(value)
    ? firstString(value, 'name', 'toolName', 'tool_name')
    : undefined;
}
