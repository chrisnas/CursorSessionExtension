import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import {
  type DiscoveryLimits,
  type PlanActivity,
  type PlanActivityKind,
  type PlanInfo,
  type SessionInfo,
  type SourceResult,
  unknownWorkspace
} from './model';
import {
  asArray,
  asString,
  contentHash,
  firstString,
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
  private readonly cache = new Map<string, CachedPlan>();

  public constructor(
    private readonly plansRoot: string,
    private readonly limits: DiscoveryLimits
  ) {}

  public async scan(): Promise<SourceResult<PlanInfo>> {
    const warnings: string[] = [];
    let complete = true;
    let entries;
    try {
      entries = await readdir(this.plansRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) {
        return { items: [], warnings, complete: true };
      }
      return {
        items: [],
        warnings: [`Could not enumerate Cursor plans: ${message(error)}`],
        complete: false
      };
    }

    let paths = entries
      .filter(
        entry =>
          entry.isFile() &&
          entry.name.toLocaleLowerCase().endsWith('.plan.md')
      )
      .map(entry => path.join(this.plansRoot, entry.name))
      .sort((left, right) =>
        left.localeCompare(right, undefined, { sensitivity: 'base' })
      );
    const maximumFiles = Math.min(this.limits.maxSqliteRows, 10_000);
    if (paths.length > maximumFiles) {
      warnings.push(
        `Plan discovery stopped at ${maximumFiles} files.`
      );
      paths = paths.slice(0, maximumFiles);
      complete = false;
    }

    const seen = new Set(paths.map(item => pathKey(item)));
    for (const key of [...this.cache.keys()]) {
      if (!seen.has(key)) {
        this.cache.delete(key);
      }
    }

    const plans: PlanInfo[] = [];
    for (const planPath of paths) {
      try {
        const info = await stat(planPath);
        const key = pathKey(planPath);
        const cached = this.cache.get(key);
        if (
          cached !== undefined &&
          cached.size === info.size &&
          cached.mtimeMs === info.mtimeMs
        ) {
          plans.push(cached.plan);
          continue;
        }
        if (info.size > this.limits.maxValueBytes) {
          warnings.push(
            `Plan '${planPath}' exceeds ${this.limits.maxValueBytes} bytes and was skipped.`
          );
          if (cached !== undefined) {
            plans.push(cached.plan);
          }
          complete = false;
          continue;
        }

        const markdown = await readFile(planPath, 'utf8');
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
        this.cache.set(key, {
          size: info.size,
          mtimeMs: info.mtimeMs,
          plan
        });
        plans.push(plan);
      } catch (error) {
        warnings.push(
          `Could not read Cursor plan '${planPath}': ${message(error)}`
        );
        const cached = this.cache.get(pathKey(planPath));
        if (cached !== undefined) {
          plans.push(cached.plan);
        }
        complete = false;
      }
    }

    return { items: plans, warnings, complete };
  }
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
        kind: 'created',
        nativeSessionId,
        sourcePath,
        timestamp,
        structuredKey: key,
        markdown,
        successful
      }
    ];
  }

  const paths = findPlanPaths(input);
  if (paths.length === 0) {
    return [];
  }

  const kind: PlanActivityKind = isWriteTool(normalizedTool)
    ? 'updated'
    : 'referenced';
  return paths.map(planPath => ({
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
    structuredKey: undefined,
    markdown: undefined
  }));
}

export function planLastModifiedAt(
  plan: PlanInfo,
  sessions: readonly SessionInfo[] = []
): number {
  let latest = plan.modifiedAt ?? 0;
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

export function bindPlans(
  plans: readonly PlanInfo[],
  sessions: readonly SessionInfo[]
): PlanInfo[] {
  const sessionsById = new Map(
    sessions.map(session => [session.catalogId, session])
  );
  const plansByStructuredKey = new Map<string, number>();
  for (const plan of plans) {
    if (plan.structuredKey !== undefined) {
      plansByStructuredKey.set(
        plan.structuredKey,
        (plansByStructuredKey.get(plan.structuredKey) ?? 0) + 1
      );
    }
  }
  const result: PlanInfo[] = [];

  for (const plan of plans) {
    const explicit = new Set<string>();
    const structured = new Set<string>();
    let duplicateStructuredOwnership = false;
    for (const session of sessions) {
      for (const activity of session.planActivities) {
        if (
          !activity.successful ||
          activity.kind === 'referenced'
        ) {
          continue;
        }
        if (
          activity.planPath !== undefined &&
          pathKey(activity.planPath) === pathKey(plan.path)
        ) {
          explicit.add(session.catalogId);
        }
        if (
          plan.structuredKey !== undefined &&
          activity.structuredKey === plan.structuredKey
        ) {
          if (plansByStructuredKey.get(plan.structuredKey) === 1) {
            structured.add(session.catalogId);
          } else {
            duplicateStructuredOwnership = true;
          }
        }
      }
    }

    const candidates =
      explicit.size > 0
        ? explicit
        : structured;
    if (
      candidates.size > 1 ||
      (explicit.size === 0 && duplicateStructuredOwnership)
    ) {
      result.push({
        ...plan,
        workspace: unknownWorkspace,
        boundSessionId: undefined,
        bindingReason: 'ambiguous',
        bindingEvidence: 'unavailable'
      });
      continue;
    }

    const sessionId = [...candidates][0];
    const session =
      sessionId === undefined ? undefined : sessionsById.get(sessionId);
    if (session === undefined) {
      result.push({
        ...plan,
        workspace: inferWorkspaceFromPath(plan.path, sessions),
        boundSessionId: undefined,
        bindingReason: 'unbound',
        bindingEvidence: 'unavailable'
      });
      continue;
    }

    result.push({
      ...plan,
      workspace: session.workspace,
      boundSessionId: session.catalogId,
      bindingReason:
        explicit.size === 1 ? 'explicit-path' : 'structured-content',
      bindingEvidence: explicit.size === 1 ? 'observed' : 'corroborated'
    });
  }

  return result.sort((left, right) =>
    comparePlansByRecency(left, right, sessions)
  );
}

function inferWorkspaceFromPath(
  planPath: string,
  sessions: readonly SessionInfo[]
) {
  const normalizedPlan = pathKey(planPath);
  const matches = sessions
    .map(session => session.workspace)
    .filter(workspace =>
      workspace.roots.some(root => {
        const normalizedRoot = pathKey(root);
        return (
          normalizedPlan === normalizedRoot ||
          normalizedPlan.startsWith(`${normalizedRoot}\\`) ||
          normalizedPlan.startsWith(`${normalizedRoot}/`)
        );
      })
    );
  const distinct = new Map(matches.map(item => [item.key, item]));
  return distinct.size === 1 ? [...distinct.values()][0]! : unknownWorkspace;
}

function findPlanPaths(value: unknown): string[] {
  const paths = new Map<string, string>();
  visit(value, 0, candidate => {
    for (const match of candidate.matchAll(
      /(?:[A-Za-z]:\\|\/)[^"'`\r\n]*?\.plan\.md/gi
    )) {
      const planPath = match[0].trim();
      paths.set(pathKey(planPath), planPath);
    }
    if (/\.plan\.md$/i.test(candidate.trim())) {
      const planPath = candidate.trim();
      paths.set(pathKey(planPath), planPath);
    }
  });
  return [...paths.values()];
}

function visit(
  value: unknown,
  depth: number,
  onString: (value: string) => void
): void {
  if (depth > 8) {
    return;
  }
  if (typeof value === 'string') {
    onString(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      visit(item, depth + 1, onString);
    }
    return;
  }
  if (isRecord(value)) {
    for (const child of Object.values(value)) {
      visit(child, depth + 1, onString);
    }
  }
}

function isWriteTool(toolName: string): boolean {
  return (
    toolName === 'write' ||
    toolName.startsWith('writefile') ||
    toolName === 'applypatch' ||
    toolName === 'strreplace' ||
    toolName === 'searchreplace' ||
    toolName === 'edit' ||
    toolName.startsWith('editfile') ||
    toolName === 'delete' ||
    toolName.startsWith('deletefile')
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

function pathKey(value: string): string {
  try {
    return path
      .resolve(value)
      .replace(/[\\/]+$/, '')
      .toLocaleUpperCase();
  } catch {
    return value.toLocaleUpperCase();
  }
}

function isMissing(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error['code'] === 'ENOENT' || error['code'] === 'ENOTDIR')
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
