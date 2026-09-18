import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function firstString(
  value: Record<string, unknown>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const candidate = asString(value[name]);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

export function firstValue(
  value: Record<string, unknown>,
  ...names: string[]
): unknown {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(value, name)) {
      return value[name];
    }
  }
  return undefined;
}

export function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 10_000_000_000_000) {
      return Math.floor(value / 1000);
    }
    if (value > 10_000_000_000) {
      return Math.floor(value);
    }
    if (value > 1_000_000_000) {
      return Math.floor(value * 1000);
    }
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return parseTimestamp(numeric);
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }

  return undefined;
}

export function timestampFrom(
  value: Record<string, unknown>,
  ...names: string[]
): number | undefined {
  for (const name of names) {
    const parsed = parseTimestamp(value[name]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

export function preview(value: string | undefined, maximum = 140): string {
  const oneLine = (value ?? '').replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maximum) {
    return oneLine;
  }
  return `${oneLine.slice(0, maximum).trimEnd()}…`;
}

export function stableHash(value: string, length = 16): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, length);
}

export function contentHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createId(): string {
  return randomUUID();
}

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\uFEFF/, '');
}

export function normalizeLine(value: unknown): string {
  return typeof value === 'string'
    ? normalizeNewlines(value).trim()
    : '';
}

export function uniqueCaseInsensitive(values: Iterable<string>): string[] {
  const result = new Map<string, string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      result.set(trimmed.toLocaleUpperCase(), trimmed);
    }
  }
  return [...result.values()];
}

export function maximum(
  first: number | undefined,
  second: number | undefined
): number | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  return Math.max(first, second);
}

export function minimum(
  first: number | undefined,
  second: number | undefined
): number | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  return Math.min(first, second);
}

export async function pathExists(candidate: string): Promise<boolean> {
  try {
    await stat(candidate);
    return true;
  } catch {
    return false;
  }
}

export async function fileInfo(
  candidate: string
): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const info = await stat(candidate);
    return info.isFile()
      ? { size: info.size, mtimeMs: info.mtimeMs }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function readJsonFile<T>(candidate: string): Promise<T | undefined> {
  try {
    const text = await readFile(candidate, 'utf8');
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export async function atomicWriteJson(
  destination: string,
  value: unknown
): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${createId()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf8');
  try {
    await rename(temporary, destination);
  } catch {
    await rm(destination, { force: true });
    await rename(temporary, destination);
  }
}

export async function tryClaim(
  claimPath: string,
  contents: string
): Promise<boolean> {
  await mkdir(path.dirname(claimPath), { recursive: true });
  try {
    const handle = await open(claimPath, 'wx');
    try {
      await handle.writeFile(contents, 'utf8');
    } finally {
      await handle.close();
    }
    return true;
  } catch {
    return false;
  }
}

export async function ensureTextFile(
  destination: string,
  contents: string
): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  const current = await readFile(destination, 'utf8').catch(() => undefined);
  if (current !== contents) {
    await writeFile(destination, contents, 'utf8');
  }
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export function normalizedPathKey(candidate: string): string {
  return path.resolve(candidate).replace(/[\\/]+$/, '').toLocaleUpperCase();
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissingPath(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error['code'] === 'ENOENT' || error['code'] === 'ENOTDIR')
  );
}
