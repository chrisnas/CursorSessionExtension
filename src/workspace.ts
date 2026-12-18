import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  noWorkspace,
  unknownWorkspace,
  type WorkspaceInfo
} from './model';
import {
  firstString,
  isRecord,
  uniqueCaseInsensitive
} from './util';

export function normalizeRoot(value: string): string | undefined {
  let candidate = value.trim().replace(/^"(.*)"$/, '$1');
  if (candidate.length === 0) {
    return undefined;
  }

  if (/^file:/i.test(candidate)) {
    if (!/^file:(?:\/|[a-z]:[\\/])/i.test(candidate)) {
      return undefined;
    }
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return undefined;
    }
  }

  if (/^\/[a-z]:[\\/]/i.test(candidate)) {
    candidate = candidate.slice(1);
  }

  // Never resolve a transcript path against the extension host's cwd or
  // current drive. Windows drive and UNC roots can also appear on other hosts.
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(candidate);
  const paths = windows ? path.win32 : path.posix;
  if (
    /[\0\r\n]/.test(candidate) ||
    (!windows && (process.platform === 'win32' || !paths.isAbsolute(candidate)))
  ) {
    return undefined;
  }

  candidate = paths.normalize(candidate);
  const root = paths.parse(candidate).root;
  while (
    candidate.length > root.length &&
    (candidate.endsWith('\\') || candidate.endsWith('/'))
  ) {
    candidate = candidate.slice(0, -1);
  }
  return candidate;
}

export function workspaceFromRoots(
  roots: Iterable<string>,
  emptyKind: 'unknown' | 'none' = 'unknown'
): WorkspaceInfo {
  const normalized = uniqueCaseInsensitive(
    [...roots]
      .map(normalizeRoot)
      .filter((item): item is string => item !== undefined)
  ).sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: 'base' })
  );

  if (normalized.length === 0) {
    return emptyKind === 'none' ? noWorkspace : unknownWorkspace;
  }

  const key = `roots:${normalized
    .map(item => item.toLocaleUpperCase())
    .join('|')}`;
  if (normalized.length === 1) {
    const only = normalized[0]!;
    return {
      key,
      label: path.win32.basename(only) || only,
      roots: normalized,
      kind: 'normal'
    };
  }

  return {
    key,
    label: `Multiroot: ${normalized
      .map(item => path.win32.basename(item) || item)
      .join('; ')}`,
    roots: normalized,
    kind: 'normal'
  };
}

export function sameWorkspace(
  left: WorkspaceInfo,
  right: WorkspaceInfo
): boolean {
  return left.key.localeCompare(right.key, undefined, {
    sensitivity: 'base'
  }) === 0;
}

export function extractWorkspaceRoots(value: unknown, explicitOnly = false): string[] {
  return new WorkspaceRootReader(explicitOnly).read(value);
}

class WorkspaceRootReader {
  private readonly _roots: string[] = [];

  public constructor(private readonly _explicitOnly: boolean) {}

  public read(value: unknown): string[] {
    this.visit(value, 0);
    return uniqueCaseInsensitive(this._roots);
  }

  private add(value: string): void {
    if (value.length <= 32_768 && normalizeRoot(value) !== undefined) {
      this._roots.push(value);
    }
  }

  private folder(value: unknown): void {
    if (typeof value === 'string') {
      this.add(value);
    } else if (isRecord(value)) {
      const direct = firstString(value, 'fsPath', 'fs_path', 'path', 'external');
      if (direct !== undefined) {
        this.add(direct);
      }
      const uri = value['uri'];
      const uriPath = isRecord(uri)
        ? firstString(uri, 'fsPath', 'fs_path', 'path', 'external')
        : uri;
      if (typeof uriPath === 'string') {
        this.add(uriPath);
      }
    }
  }

  private visit(value: unknown, depth: number): void {
    if (depth > 12) {
      return;
    }
    if (typeof value === 'string') {
      if (this._explicitOnly) {
        return;
      }
      const label = /\bWorkspace(?:[ \t]+Path)?[ \t]*:[ \t]*["`]?([^<"`\r\n]+)/gi;
      for (const match of value.matchAll(label)) {
        this.add(match[1]!);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        this.visit(item, depth + 1);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }

    // Restrict recursion to workspace and message containers. Tool inputs
    // (including their cwd) are separate, weaker evidence for inference.
    for (const [name, child] of Object.entries(value)) {
      const normalized = name.replaceAll('_', '').toLowerCase();
      if (this._explicitOnly && (normalized === 'cwd' || normalized === 'workingdirectory')) {
        continue;
      }
      switch (normalized) {
        case 'workspaceroots':
        case 'roots':
        case 'folders':
        case 'cwd':
        case 'workingdirectory':
        case 'workspaceroot':
        case 'workspacepath':
        case 'projectpath':
        case 'fspath':
          for (const item of Array.isArray(child) ? child : [child]) {
            this.folder(item);
          }
          break;
        case 'workspace':
        case 'workspaceidentifier':
          this.folder(child);
          this.visit(child, depth + 1);
          break;
        case 'message':
        case 'metadata':
        case 'context':
        case 'content':
        case 'blocks':
        case 'text':
        case 'value':
        case 'prompt':
        case 'userinfo':
          this.visit(child, depth + 1);
          break;
      }
    }
  }
}

export async function decodeCursorProjectName(
  encoded: string
): Promise<string | undefined> {
  const match = /^([a-z])-{1,2}(.+)$/i.exec(encoded);
  if (match?.[1] === undefined || match[2] === undefined) {
    return undefined;
  }

  const drive = match[1];
  return decodeExistingSegments(
    `${drive.toUpperCase()}:\\`,
    match[2],
    0
  );
}

async function decodeExistingSegments(
  current: string,
  remainder: string,
  depth: number
): Promise<string | undefined> {
  if (depth > 20) {
    return undefined;
  }

  if (remainder.length === 0) {
    return (await isDirectory(current)) ? path.resolve(current) : undefined;
  }

  const boundaries: number[] = [];
  for (let index = 0; index < remainder.length; index++) {
    if (remainder[index] === '-') {
      boundaries.push(index);
    }
  }
  boundaries.push(remainder.length);
  boundaries.sort((left, right) => right - left);

  for (const boundary of boundaries) {
    const segment = remainder.slice(0, boundary);
    if (segment.length === 0) {
      continue;
    }
    const candidate = path.join(current, segment);
    if (!(await isDirectory(candidate))) {
      continue;
    }
    if (boundary === remainder.length) {
      return path.resolve(candidate);
    }
    const resolved = await decodeExistingSegments(
      candidate,
      remainder.slice(boundary + 1),
      depth + 1
    );
    if (resolved !== undefined) {
      return resolved;
    }
  }

  return undefined;
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}
