import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  noWorkspace,
  unknownWorkspace,
  type WorkspaceInfo
} from './model';
import {
  asArray,
  asString,
  firstString,
  isRecord,
  uniqueCaseInsensitive
} from './util';

export function normalizeRoot(value: string): string | undefined {
  let candidate = value.trim();
  if (candidate.length === 0) {
    return undefined;
  }

  if (/^file:/i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return undefined;
    }
  }

  if (/^\/[a-z]:[\\/]/i.test(candidate)) {
    candidate = candidate.slice(1);
  }

  if (/^[a-z]+:\/\//i.test(candidate)) {
    return undefined;
  }

  try {
    candidate = path.resolve(candidate);
  } catch {
    return undefined;
  }

  const root = path.parse(candidate).root;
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
      label: path.basename(only) || only,
      roots: normalized,
      kind: 'normal'
    };
  }

  return {
    key,
    label: `Multiroot: ${normalized
      .map(item => path.basename(item) || item)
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

export function extractWorkspaceRoots(value: unknown): string[] {
  const roots: string[] = [];
  visitWorkspaceValue(value, roots, 0);
  return uniqueCaseInsensitive(roots);
}

function visitWorkspaceValue(
  value: unknown,
  roots: string[],
  depth: number
): void {
  if (depth > 8) {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      visitWorkspaceValue(item, roots, depth + 1);
    }
    return;
  }

  if (!isRecord(value)) {
    return;
  }

  for (const name of [
    'workspace_roots',
    'workspaceRoots',
    'roots',
    'folders'
  ]) {
    const candidate = value[name];
    for (const item of asArray(candidate)) {
      if (typeof item === 'string') {
        roots.push(item);
      } else if (isRecord(item)) {
        const folder = firstString(item, 'path', 'fsPath', 'uri');
        if (folder !== undefined) {
          roots.push(folder);
        }
      }
    }
  }

  for (const name of [
    'cwd',
    'workingDirectory',
    'workspaceRoot',
    'workspacePath',
    'projectPath'
  ]) {
    const candidate = asString(value[name]);
    if (candidate !== undefined) {
      roots.push(candidate);
    }
  }

  const identifier = value['workspaceIdentifier'];
  if (isRecord(identifier)) {
    const direct = firstString(identifier, 'fsPath', 'path');
    if (direct !== undefined) {
      roots.push(direct);
    }
    const uri = identifier['uri'];
    if (typeof uri === 'string') {
      roots.push(uri);
    } else if (isRecord(uri)) {
      const uriPath = firstString(uri, 'fsPath', 'path', 'external');
      if (uriPath !== undefined) {
        roots.push(uriPath);
      }
    }
  }

  for (const [name, child] of Object.entries(value)) {
    if (
      name === 'message' ||
      name === 'metadata' ||
      name === 'context' ||
      name === 'workspace' ||
      name === 'workspaceIdentifier'
    ) {
      visitWorkspaceValue(child, roots, depth + 1);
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
