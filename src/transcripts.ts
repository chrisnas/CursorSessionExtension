import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  DiscoveryLimits,
  PlanActivity,
  SessionInfo,
  SourceResult
} from './model';
import { planActivitiesFromTool } from './plans';
import {
  asArray,
  asString,
  firstString,
  firstValue,
  isRecord,
  maximum,
  minimum,
  parseTimestamp,
  preview,
  stableHash,
  timestampFrom,
  uniqueCaseInsensitive
} from './util';
import {
  decodeCursorProjectName,
  extractWorkspaceRoots,
  workspaceFromRoots
} from './workspace';

type TranscriptLayout = 'flat' | 'nested-main' | 'child';

interface TranscriptSource {
  path: string;
  projectKey: string;
  nativeId: string;
  layout: TranscriptLayout;
  parentId?: string;
}

interface TranscriptSummary {
  title?: string;
  workspaceRoots: string[];
  startedAt?: number;
  lastActivity?: number;
  model?: string;
  mode?: string;
  hasContent: boolean;
  planActivities: PlanActivity[];
}

interface TranscriptCacheEntry {
  size: number;
  mtimeMs: number;
  base: TranscriptSummary;
  tail: Buffer;
  snapshot: TranscriptSummary;
}

export class TranscriptCatalogReader {
  private readonly cache = new Map<string, TranscriptCacheEntry>();
  private readonly decodedProjects = new Map<
    string,
    string | undefined
  >();

  public constructor(
    private readonly projectsRoot: string,
    private readonly limits: DiscoveryLimits
  ) {}

  public async scan(): Promise<SourceResult<SessionInfo>> {
    const warnings: string[] = [];
    const discovery = await this.discover(warnings);
    const sources = discovery.sources;
    let complete = discovery.complete;
    const activePaths = new Set(sources.map(item => fileKey(item.path)));
    for (const key of [...this.cache.keys()]) {
      if (!activePaths.has(key)) {
        this.cache.delete(key);
      }
    }

    const parsed: Array<{
      source: TranscriptSource;
      summary: TranscriptSummary;
    }> = [];
    for (const source of sources) {
      const result = await this.read(source, warnings);
      complete &&= result.complete;
      if (result.summary !== undefined) {
        parsed.push({ source, summary: result.summary });
      }
    }

    const mainByKey = new Map<
      string,
      { source: TranscriptSource; summary: TranscriptSummary }
    >();
    const childrenByKey = new Map<
      string,
      Array<{ source: TranscriptSource; summary: TranscriptSummary }>
    >();

    for (const item of parsed) {
      const native = item.source.parentId ?? item.source.nativeId;
      const key = sessionKey(item.source.projectKey, native);
      if (item.source.layout === 'child') {
        const children = childrenByKey.get(key) ?? [];
        children.push(item);
        childrenByKey.set(key, children);
      } else {
        mainByKey.set(key, item);
      }
    }

    const allKeys = new Set([...mainByKey.keys(), ...childrenByKey.keys()]);
    const nativeCounts = new Map<string, number>();
    for (const key of allKeys) {
      const nativeId = splitSessionKey(key).nativeId;
      nativeCounts.set(
        nativeId.toLocaleUpperCase(),
        (nativeCounts.get(nativeId.toLocaleUpperCase()) ?? 0) + 1
      );
    }

    const sessions: SessionInfo[] = [];
    for (const key of [...allKeys].sort()) {
      const { projectKey, nativeId } = splitSessionKey(key);
      const main = mainByKey.get(key);
      const children = childrenByKey.get(key) ?? [];
      const summaries = [
        ...(main === undefined ? [] : [main]),
        ...children
      ];
      const workspaceRoots = uniqueCaseInsensitive(
        summaries.flatMap(item => item.summary.workspaceRoots)
      );
      if (workspaceRoots.length === 0) {
        let decoded = this.decodedProjects.get(projectKey);
        if (!this.decodedProjects.has(projectKey)) {
          decoded = await decodeCursorProjectName(projectKey);
          this.decodedProjects.set(projectKey, decoded);
        }
        if (decoded !== undefined) {
          workspaceRoots.push(decoded);
        }
      }
      const workspace = workspaceFromRoots(workspaceRoots);
      const scoped =
        (nativeCounts.get(nativeId.toLocaleUpperCase()) ?? 0) > 1;
      const catalogId = scoped
        ? `cursor:${nativeId}:project:${stableHash(projectKey, 12)}`
        : `cursor:${nativeId}`;
      const activities = summaries
        .flatMap(item => item.summary.planActivities)
        .map(activity => ({ ...activity, nativeSessionId: nativeId }));
      const title =
        main?.summary.title ??
        children.find(item => item.summary.title !== undefined)?.summary
          .title ??
        nativeId;
      sessions.push({
        catalogId,
        nativeId,
        title: preview(title, 160) || nativeId,
        sessionKind: 'main',
        workspace,
        startedAt: summaries.reduce<number | undefined>(
          (current, item) => minimum(current, item.summary.startedAt),
          undefined
        ),
        lastActivity: summaries.reduce<number | undefined>(
          (current, item) => maximum(current, item.summary.lastActivity),
          undefined
        ),
        transcriptPaths: summaries.map(item => item.source.path),
        selectedInStore: false,
        hasContent: summaries.some(item => item.summary.hasContent),
        model:
          main?.summary.model ??
          children.find(item => item.summary.model !== undefined)?.summary
            .model,
        mode:
          main?.summary.mode ??
          children.find(item => item.summary.mode !== undefined)?.summary
            .mode,
        planActivities: activities,
        metadata: {
          'cursor.source': 'agent-transcript',
          'cursor.projectKey': projectKey,
          'cursor.childTranscriptCount': children.length.toString(),
          'cursor.childSessionIds':
            children.length === 0
              ? undefined
              : children
                  .map(item => item.source.nativeId)
                  .join(',')
        }
      });
    }

    return {
      items: sessions.sort(compareSessions),
      warnings,
      complete
    };
  }

  private async discover(warnings: string[]): Promise<{
    sources: TranscriptSource[];
    complete: boolean;
  }> {
    let complete = true;
    let projects;
    try {
      projects = await readdir(this.projectsRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) {
        return { sources: [], complete: true };
      }
      warnings.push(
        `Could not enumerate Cursor projects: ${errorMessage(error)}`
      );
      return { sources: [], complete: false };
    }

    const mains = new Map<string, TranscriptSource>();
    const children: TranscriptSource[] = [];
    let fileCount = 0;
    for (const project of projects) {
      if (!project.isDirectory() || project.isSymbolicLink()) {
        continue;
      }
      const transcriptRoot = path.join(
        this.projectsRoot,
        project.name,
        'agent-transcripts'
      );
      let entries;
      try {
        entries = await readdir(transcriptRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (
          entry.isFile() &&
          !entry.isSymbolicLink() &&
          entry.name.toLocaleLowerCase().endsWith('.jsonl')
        ) {
          const nativeId = path.basename(entry.name, path.extname(entry.name));
          const source: TranscriptSource = {
            path: path.join(transcriptRoot, entry.name),
            projectKey: project.name,
            nativeId,
            layout: 'flat'
          };
          mains.set(sessionKey(project.name, nativeId), source);
          fileCount++;
        }
      }

      for (const sessionDirectory of entries) {
        if (
          !sessionDirectory.isDirectory() ||
          sessionDirectory.isSymbolicLink()
        ) {
          continue;
        }
        const directoryPath = path.join(
          transcriptRoot,
          sessionDirectory.name
        );
        let sessionEntries;
        try {
          sessionEntries = await readdir(directoryPath, {
            withFileTypes: true
          });
        } catch (error) {
          if (!isMissing(error)) {
            warnings.push(
              `Could not enumerate transcript directory '${directoryPath}': ${errorMessage(error)}`
            );
            complete = false;
          }
          continue;
        }

        const mainName = `${sessionDirectory.name}.jsonl`;
        const nestedMain = sessionEntries.find(
          item =>
            item.isFile() &&
            !item.isSymbolicLink() &&
            item.name.localeCompare(mainName, undefined, {
              sensitivity: 'base'
            }) === 0
        );
        if (nestedMain !== undefined) {
          mains.set(sessionKey(project.name, sessionDirectory.name), {
            path: path.join(directoryPath, nestedMain.name),
            projectKey: project.name,
            nativeId: sessionDirectory.name,
            layout: 'nested-main'
          });
          fileCount++;
        }

        const subagentsPath = path.join(directoryPath, 'subagents');
        let subagents;
        try {
          subagents = await readdir(subagentsPath, {
            withFileTypes: true
          });
        } catch (error) {
          if (!isMissing(error)) {
            warnings.push(
              `Could not enumerate subagent transcripts '${subagentsPath}': ${errorMessage(error)}`
            );
            complete = false;
          }
          continue;
        }
        for (const child of subagents) {
          if (
            child.isFile() &&
            !child.isSymbolicLink() &&
            child.name.toLocaleLowerCase().endsWith('.jsonl')
          ) {
            children.push({
              path: path.join(subagentsPath, child.name),
              projectKey: project.name,
              nativeId: path.basename(child.name, path.extname(child.name)),
              parentId: sessionDirectory.name,
              layout: 'child'
            });
            fileCount++;
          }
        }
      }

      if (fileCount > 100_000) {
        warnings.push(
          'Transcript discovery stopped at 100,000 files to protect the extension host.'
        );
        complete = false;
        break;
      }
    }

    return {
      sources: [...mains.values(), ...children].sort((left, right) =>
        left.path.localeCompare(right.path, undefined, {
          sensitivity: 'base'
        })
      ),
      complete
    };
  }

  private async read(
    source: TranscriptSource,
    warnings: string[]
  ): Promise<{
    summary: TranscriptSummary | undefined;
    complete: boolean;
  }> {
    let info;
    try {
      info = await stat(source.path);
    } catch (error) {
      warnings.push(
        `Could not stat transcript '${source.path}': ${errorMessage(error)}`
      );
      return {
        summary: this.cache.get(fileKey(source.path))?.snapshot,
        complete: false
      };
    }

    const key = fileKey(source.path);
    const cached = this.cache.get(key);
    if (
      cached !== undefined &&
      cached.size === info.size &&
      cached.mtimeMs === info.mtimeMs
    ) {
      return { summary: cached.snapshot, complete: true };
    }

    let base: TranscriptSummary;
    let tail: Buffer;
    let bytes: Buffer;
    let complete = true;
    const delta = cached === undefined ? 0 : info.size - cached.size;
    if (
      cached !== undefined &&
      delta > 0 &&
      delta <= this.limits.maxTranscriptBytes
    ) {
      base = cloneSummary(cached.base);
      tail = cached.tail;
      bytes = await readRange(
        source.path,
        cached.size,
        delta
      );
    } else {
      base = emptySummary();
      tail = Buffer.alloc(0);
      const maximum = this.limits.maxTranscriptBytes;
      const offset = Math.max(0, info.size - maximum);
      bytes = await readRange(source.path, offset, info.size - offset);
      if (offset > 0) {
        const firstLine = bytes.indexOf(0x0a);
        bytes =
          firstLine >= 0 ? bytes.subarray(firstLine + 1) : Buffer.alloc(0);
        warnings.push(
          `Transcript '${source.path}' exceeded ${maximum} bytes; only its newest complete records were read.`
        );
        complete = false;
      }
    }

    const combined = Buffer.concat([tail, bytes]);
    let start = 0;
    for (let index = 0; index < combined.length; index++) {
      if (combined[index] !== 0x0a) {
        continue;
      }
      if (index - start <= this.limits.maxValueBytes) {
        applyLine(
          combined.subarray(start, index).toString('utf8'),
          source,
          base,
          warnings
        );
      } else {
        warnings.push(
          `Ignored an oversized JSONL record in '${source.path}'.`
        );
        complete = false;
      }
      start = index + 1;
    }
    let nextTail = combined.subarray(start);
    if (nextTail.length > this.limits.maxValueBytes) {
      warnings.push(
        `Ignored an oversized unfinished JSONL record in '${source.path}'.`
      );
      nextTail = Buffer.alloc(0);
      complete = false;
    }
    const snapshot = cloneSummary(base);
    if (nextTail.length > 0) {
      applyLine(nextTail.toString('utf8'), source, snapshot, warnings);
    }
    if (snapshot.lastActivity === undefined) {
      snapshot.lastActivity = info.mtimeMs;
    }

    this.cache.set(key, {
      size: info.size,
      mtimeMs: info.mtimeMs,
      base,
      tail: Buffer.from(nextTail),
      snapshot
    });
    return { summary: snapshot, complete };
  }
}

function applyLine(
  line: string,
  source: TranscriptSource,
  summary: TranscriptSummary,
  warnings: string[]
): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }

  let row: unknown;
  try {
    row = JSON.parse(trimmed) as unknown;
  } catch {
    if (warnings.length < 100) {
      warnings.push(`Ignored malformed JSONL record in '${source.path}'.`);
    }
    return;
  }
  if (!isRecord(row)) {
    return;
  }

  summary.workspaceRoots = uniqueCaseInsensitive([
    ...summary.workspaceRoots,
    ...extractWorkspaceRoots(row)
  ]);
  const message = isRecord(row['message']) ? row['message'] : row;
  const timestamp =
    timestampFrom(
      row,
      'timestamp',
      'createdAt',
      'created_at',
      'updatedAt',
      'updated_at'
    ) ??
    timestampFrom(
      message,
      'timestamp',
      'createdAt',
      'created_at',
      'updatedAt',
      'updated_at'
    );
  summary.startedAt = minimum(summary.startedAt, timestamp);
  summary.lastActivity = maximum(summary.lastActivity, timestamp);
  summary.model ??=
    firstString(row, 'model', 'modelName', 'model_name') ??
    firstString(message, 'model', 'modelName', 'model_name');
  summary.mode ??=
    firstString(row, 'mode', 'composerMode', 'composer_mode') ??
    firstString(message, 'mode', 'composerMode', 'composer_mode');

  const role = firstString(row, 'role')?.toLocaleLowerCase();
  const content = firstValue(message, 'content', 'blocks');
  const blocks =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : asArray(content);

  if (role === 'user') {
    const prompt = normalizePrompt(
      blocks
        .map(block => contentText(block))
        .filter((item): item is string => item !== undefined)
        .join('\n')
    );
    if (prompt.length > 0) {
      summary.title ??= preview(prompt, 160);
      summary.hasContent = true;
    }
  }

  if (role === 'assistant') {
    for (const block of blocks) {
      if (!isRecord(block)) {
        continue;
      }
      const type = firstString(block, 'type')?.toLocaleLowerCase();
      if (
        type !== 'tool_use' &&
        type !== 'tool-call' &&
        type !== 'tool_call'
      ) {
        const text = contentText(block);
        summary.hasContent ||= text !== undefined && text.length > 0;
        continue;
      }
      const toolName = firstString(
        block,
        'name',
        'toolName',
        'tool_name'
      );
      const input = firstValue(
        block,
        'input',
        'arguments',
        'toolInput',
        'tool_input'
      );
      summary.planActivities.push(
        ...planActivitiesFromTool(
          source.parentId ?? source.nativeId,
          source.path,
          toolName,
          input,
          timestamp,
          true
        )
      );
      summary.hasContent = true;
    }
  }

  const directToolName = firstString(
    row,
    'toolName',
    'tool_name',
    'name'
  );
  const directInput = firstValue(
    row,
    'toolInput',
    'tool_input',
    'input',
    'arguments'
  );
  if (
    directToolName !== undefined &&
    directInput !== undefined &&
    role !== 'assistant'
  ) {
    summary.planActivities.push(
      ...planActivitiesFromTool(
        source.parentId ?? source.nativeId,
        source.path,
        directToolName,
        directInput,
        timestamp,
        !isFailed(row)
      )
    );
  }
}

function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  return firstString(value, 'text', 'content', 'value');
}

function normalizePrompt(value: string): string {
  let result = value
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, '')
    .trim();
  const query = /<user_query>([\s\S]*?)<\/user_query>/i.exec(result);
  if (query?.[1] !== undefined) {
    result = query[1].trim();
  }
  return result.replace(/\s+/g, ' ').trim();
}

function isFailed(value: Record<string, unknown>): boolean {
  const status = firstString(value, 'status', 'state')?.toLocaleLowerCase();
  return (
    status === 'failed' ||
    status === 'error' ||
    status === 'aborted' ||
    value['isFailure'] === true ||
    value['isAborted'] === true
  );
}

async function readRange(
  filePath: string,
  offset: number,
  length: number
): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const result = await handle.read(
        buffer,
        total,
        length - total,
        offset + total
      );
      if (result.bytesRead === 0) {
        break;
      }
      total += result.bytesRead;
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

function emptySummary(): TranscriptSummary {
  return {
    workspaceRoots: [],
    hasContent: false,
    planActivities: []
  };
}

function cloneSummary(value: TranscriptSummary): TranscriptSummary {
  return {
    ...value,
    workspaceRoots: [...value.workspaceRoots],
    planActivities: value.planActivities.map(item => ({ ...item }))
  };
}

function sessionKey(projectKey: string, nativeId: string): string {
  return `${projectKey}\0${nativeId}`;
}

function splitSessionKey(value: string): {
  projectKey: string;
  nativeId: string;
} {
  const separator = value.indexOf('\0');
  return separator < 0
    ? { projectKey: '', nativeId: value }
    : {
        projectKey: value.slice(0, separator),
        nativeId: value.slice(separator + 1)
      };
}

function fileKey(value: string): string {
  return path.resolve(value).toLocaleUpperCase();
}

function compareSessions(left: SessionInfo, right: SessionInfo): number {
  return (
    left.workspace.label.localeCompare(right.workspace.label, undefined, {
      sensitivity: 'base'
    }) ||
    (right.lastActivity ?? 0) - (left.lastActivity ?? 0) ||
    left.title.localeCompare(right.title, undefined, {
      sensitivity: 'base'
    })
  );
}

function isMissing(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error['code'] === 'ENOENT' || error['code'] === 'ENOTDIR')
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function timestampFromUnknown(value: unknown): number | undefined {
  return parseTimestamp(value);
}
