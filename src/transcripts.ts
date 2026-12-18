import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type {
  DiscoveryLimits,
  SessionInfo,
  SourceResult
} from './model';
import {
  maxEvidencePaths,
  TranscriptSummary,
  type TranscriptSource
} from './transcriptSummary';
import {
  errorMessage,
  isRecord,
  maximum,
  minimum,
  parseTimestamp,
  preview,
  stableHash,
  uniqueCaseInsensitive
} from './util';
import {
  decodeCursorProjectName,
  workspaceFromRoots
} from './workspace';

interface TranscriptCacheEntry {
  size: number;
  mtimeMs: number;
  suffix: Buffer;
  base: TranscriptSummary;
  // Undefined means the unfinished record was too long or began in a gap.
  tail: Buffer | undefined;
  snapshot: TranscriptSummary;
}

export class TranscriptCatalogReader {
  private readonly _cache = new Map<string, TranscriptCacheEntry>();

  public constructor(
    private readonly _projectsRoot: string,
    private readonly _limits: DiscoveryLimits
  ) {}

  public async scan(
    signal?: AbortSignal,
    onProgress?: (sessions: SessionInfo[]) => void
  ): Promise<SourceResult<SessionInfo>> {
    signal?.throwIfAborted();
    const warnings: string[] = [];
    const failedDirectories = new Set<string>();
    const sources = await this.discover(warnings, failedDirectories, signal);
    signal?.throwIfAborted();
    const activePaths = new Set(sources.map(item => fileKey(item.path)));
    for (const [key, cached] of this._cache) {
      if (!activePaths.has(key)) {
        let directory = path.dirname(key);
        while (directory !== path.dirname(directory) && !failedDirectories.has(directory)) {
          directory = path.dirname(directory);
        }
        if (failedDirectories.has(directory)) {
          sources.push(cached.snapshot.source);
        } else if (warnings.length === 0) {
          this._cache.delete(key);
        }
      }
    }

    const groups = new Map<string, TranscriptSource[]>();
    const nativeCounts = new Map<string, number>();
    for (const source of sources) {
      const native = source.parentId ?? source.nativeId;
      const key = sessionKey(source.projectKey, native);
      let group = groups.get(key);
      if (!group) {
        group = [];
        groups.set(key, group);
        const id = native.toLocaleUpperCase();
        nativeCounts.set(id, (nativeCounts.get(id) ?? 0) + 1);
      }
      group.push(source);
    }

    const decodedProjects = new Map<string, string | undefined>();
    const sessions: SessionInfo[] = [];
    let reported = 0;
    for (const [key, group] of groups) {
      const { projectKey, nativeId } = splitSessionKey(key);
      const summaries: TranscriptSummary[] = [];
      let lastWrite: number | undefined;
      for (const source of group) {
        signal?.throwIfAborted();
        const key = fileKey(source.path);
        const entry = activePaths.has(key)
          ? await this.read(source, warnings, signal)
          : this._cache.get(key);
        if (!entry) {
          continue;
        }
        if (warnings.length < 100) {
          warnings.push(...entry.snapshot.warnings);
        }
        lastWrite = maximum(lastWrite, entry.mtimeMs);
        summaries.push(entry.snapshot);
      }
      if (!summaries.length) {
        continue;
      }
      const main = summaries.find(item => item.source.layout === 'nested-main') ??
        summaries.find(item => item.source.layout === 'flat');
      const children = summaries.filter(item => item.source.layout === 'child');
      const explicit = uniqueCaseInsensitive(
        main ? [...main.workspaceRoots] : children.flatMap(item => [...item.workspaceRoots])
      );
      const evidence = (field: 'observedRoots' | 'toolPaths' | 'promptPaths') =>
        uniqueCaseInsensitive(summaries.flatMap(item => [...item[field]])).slice(0, maxEvidencePaths);
      const observed = evidence('observedRoots');
      if (!explicit.length && !decodedProjects.has(projectKey)) {
        decodedProjects.set(projectKey, await decodeCursorProjectName(projectKey));
      }
      const decoded = decodedProjects.get(projectKey);
      // An incidental cwd (even if unique) can be a tool's working directory.
      // Keep it as evidence, never as a target for automatic resume.
      const workspace = workspaceFromRoots(explicit.length ? explicit : decoded ? [decoded] : []);
      const scoped =
        (nativeCounts.get(nativeId.toLocaleUpperCase()) ?? 0) > 1;
      const catalogId = scoped
        ? `cursor:${nativeId}:project:${stableHash(projectKey, 12)}`
        : `cursor:${nativeId}`;
      const ordered = main ? [main, ...children] : children;
      const activities = ordered
        .flatMap(item => item.planActivities)
        .map(activity => ({ ...activity, nativeSessionId: nativeId }));
      const title = ordered.find(item => item.title)?.title ?? nativeId;
      const lastEvent = ordered.reduce<number | undefined>(
        (current, item) => maximum(current, item.lastActivity), undefined
      );
      sessions.push({
        catalogId,
        nativeId,
        title: preview(title, 160) || nativeId,
        sessionKind: 'main',
        workspace,
        startedAt: ordered.reduce<number | undefined>(
          (current, item) => minimum(current, item.startedAt),
          undefined
        ),
        lastActivity: lastEvent ?? lastWrite,
        transcriptPaths: ordered.map(item => item.source.path),
        selectedInStore: false,
        hasContent: ordered.some(item => item.hasContent),
        model: ordered.find(item => item.model)?.model,
        mode: ordered.find(item => item.mode)?.mode,
        planActivities: activities,
        metadata: {
          'cursor.source': 'agent-transcript',
          'cursor.projectKey': projectKey,
          'cursor.workspaceResolution': explicit.length ? 'explicit-workspace-roots' : undefined,
          'cursor.observedRoots': JSON.stringify(observed),
          'cursor.toolPaths': JSON.stringify(evidence('toolPaths')),
          'cursor.promptPaths': JSON.stringify(evidence('promptPaths')),
          'cursor.timestampProvenance': lastEvent === undefined
            ? 'derived-file-last-write-time' : undefined,
          'cursor.childTranscriptCount': children.length.toString(),
          'cursor.childSessionIds':
            children.length === 0
              ? undefined
              : children
                  .map(item => item.source.nativeId)
                  .join(',')
        }
      });
      if ((onProgress && !reported) || sessions.length - reported >= 32) {
        signal?.throwIfAborted();
        onProgress?.(sessions.slice(reported));
        reported = sessions.length;
        await setImmediate();
      }
    }

    signal?.throwIfAborted();
    if (sessions.length > reported) {
      onProgress?.(sessions.slice(reported));
      signal?.throwIfAborted();
    }
    return {
      items: sessions.sort(compareSessions),
      warnings,
      complete: warnings.length === 0
    };
  }

  private async discover(
    warnings: string[],
    failedDirectories: Set<string>,
    signal?: AbortSignal
  ): Promise<TranscriptSource[]> {
    const enumerate = async (directory: string, optional = true) => {
      signal?.throwIfAborted();
      try {
        return await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (!optional || !isRecord(error) || error['code'] !== 'ENOENT') {
          failedDirectories.add(fileKey(directory));
          if (warnings.length < 100) {
            warnings.push(
              `Could not enumerate transcript directory '${directory}': ${errorMessage(error)}`
            );
          }
        }
        return [];
      }
    };

    const projects = await enumerate(this._projectsRoot);
    const mains = new Map<string, TranscriptSource>();
    const children: TranscriptSource[] = [];
    let fileCount = 0;
    projectsLoop: for (const project of projects) {
      if (!project.isDirectory() || project.isSymbolicLink()) {
        continue;
      }
      const transcriptRoot = path.join(
        this._projectsRoot,
        project.name,
        'agent-transcripts'
      );
      const entries = await enumerate(transcriptRoot);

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
          if (++fileCount >= 100_000) {
            break projectsLoop;
          }
          if (fileCount % 1024 === 0) {
            await setImmediate();
            signal?.throwIfAborted();
          }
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
        const sessionEntries = await enumerate(directoryPath, false);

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
          if (++fileCount >= 100_000) {
            break projectsLoop;
          }
        }

        const folder = sessionEntries.find(item => item.name.toLowerCase() === 'subagents');
        if (folder === undefined || folder.isSymbolicLink()) {
          continue;
        }
        const subagentsPath = path.join(directoryPath, folder.name);
        const subagents = await enumerate(subagentsPath, false);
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
            if (++fileCount >= 100_000) {
              break projectsLoop;
            }
          }
        }
      }
    }

    if (fileCount >= 100_000) {
      warnings.push(
        'Transcript discovery stopped at 100,000 files to protect the extension host.'
      );
    }
    return [...mains.values(), ...children];
  }

  private async read(
    source: TranscriptSource,
    warnings: string[],
    signal?: AbortSignal
  ): Promise<TranscriptCacheEntry | undefined> {
    const key = fileKey(source.path);
    const cached = this._cache.get(key);
    try {
      const { size, mtimeMs } = await stat(source.path);
      if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
        return cached;
      }
      const handle = await open(source.path, 'r');
      try {
        const entry = await this.parse(handle, source, size, mtimeMs, cached, signal);
        signal?.throwIfAborted();
        this._cache.set(key, entry);
        return entry;
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (warnings.length < 100) {
        warnings.push(`Could not read transcript '${source.path}': ${errorMessage(error)}`);
      }
      return cached;
    }
  }

  private async parse(
    handle: FileHandle,
    source: TranscriptSource,
    size: number,
    mtimeMs: number,
    cached?: TranscriptCacheEntry,
    signal?: AbortSignal
  ): Promise<TranscriptCacheEntry> {
    const limit = Math.max(0, this._limits.maxTranscriptBytes);
    // Check a small overlap before treating growth as an append (files can rotate).
    const previous = cached && size > cached.size &&
      (await this.readRange(handle, cached.size - cached.suffix.length, cached.suffix.length))
        .equals(cached.suffix) ? cached : undefined;
    const offset = previous?.size ?? 0;
    const base = previous ? previous.base.clone() : new TranscriptSummary(source);
    let tail = previous ? previous.tail : Buffer.alloc(0);
    let bytes: Buffer;
    if (size - offset > limit) {
      base.warnings.add(
        `Transcript '${source.path}' exceeded ${limit} bytes; only a bounded prefix and tail were read.`
      );
      // Reserve a delimiter byte on the tail side when possible.
      const prefixLength = Math.max(0, Math.floor((limit - 1) / 2));
      const prefix = await this.readRange(handle, offset, prefixLength);
      await this.applyRecords(base, tail, prefix, signal);

      // Never join a partial prefix line to the unrelated suffix.
      tail = undefined;
      const tailLength = limit - prefixLength;
      bytes = await this.readRange(handle, size - tailLength, tailLength);
    } else {
      bytes = await this.readRange(handle, offset, size - offset);
    }
    const suffix = Buffer.from(bytes.subarray(-64));
    tail = await this.applyRecords(base, tail, bytes, signal);
    // A valid final record without a newline is visible immediately. Its effects
    // (including parse warnings) are speculative until a later append seals it.
    let snapshot = base;
    if (tail?.length) {
      snapshot = base.clone();
      snapshot.applyLine(tail);
    }
    if (cached && snapshot.warnings.size && !snapshot.hasContent && cached.snapshot.hasContent) {
      const warnings = snapshot.warnings;
      snapshot = cached.snapshot.clone();
      snapshot.warnings = new Set([...snapshot.warnings, ...warnings]);
    }
    return { size, mtimeMs, suffix, base, tail, snapshot };
  }

  private async applyRecords(
    summary: TranscriptSummary,
    tail: Buffer | undefined,
    bytes: Buffer,
    signal?: AbortSignal
  ): Promise<Buffer | undefined> {
    let start = 0;
    if (tail === undefined) {
      start = bytes.indexOf(0x0a) + 1;
      if (start === 0) {
        return undefined;
      }
    } else if (tail.length) {
      bytes = Buffer.concat([tail, bytes]);
    }
    const limit = this._limits.maxValueBytes;
    let lines = 0;
    for (;;) {
      if (++lines % 256 === 0) {
        await setImmediate();
      }
      signal?.throwIfAborted();
      const newline = bytes.indexOf(0x0a, start);
      const end = newline < 0 ? bytes.length : newline;
      if (end - start > limit) {
        summary.warnings.add(`Ignored an oversized JSONL record in '${summary.source.path}'.`);
        if (newline < 0) {
          return undefined;
        }
      } else if (newline < 0) {
        return Buffer.from(bytes.subarray(start));
      } else {
        summary.applyLine(bytes.subarray(start, end));
      }
      start = newline + 1;
    }
  }

  private async readRange(
    handle: FileHandle,
    offset: number,
    length: number
  ): Promise<Buffer> {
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
        throw new Error('File was truncated while being read.');
      }
      total += result.bytesRead;
    }
    return buffer;
  }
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

export function timestampFromUnknown(value: unknown): number | undefined {
  return parseTimestamp(value);
}
