import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  isMainThread,
  parentPort,
  Worker,
  workerData
} from 'node:worker_threads';
import type { CursorPaths } from './cursorPaths';
import {
  unknownWorkspace,
  type DiscoveryLimits,
  type PlanActivity,
  type SessionKind,
  type SessionInfo,
  type SourceResult,
  type WorkspaceInfo
} from './model';
import {
  asArray,
  asString,
  errorMessage,
  firstString,
  isMissingPath,
  isRecord,
  maximum,
  minimum,
  preview,
  timestampFrom
} from './util';
import {
  extractWorkspaceRoots,
  workspaceFromRoots
} from './workspace';

type SqliteModule = typeof import('node:sqlite');

// node:sqlite is experimental and is loaded lazily, and only from the worker
// thread. The main extension host imports this module too (for
// readDesktopCatalog, which merely spawns the worker), so it must never
// require('node:sqlite') at module-load time—a runtime without the built-in
// would otherwise fail activation outright instead of degrading to a warning.
let sqliteModule: SqliteModule | undefined;
function loadSqlite(): SqliteModule {
  sqliteModule ??= require('node:sqlite') as SqliteModule;
  return sqliteModule;
}

interface WorkerRequest {
  kind: 'cursor-session-explorer-sqlite-scan';
  paths: CursorPaths;
  limits: DiscoveryLimits;
}

interface DatabaseDescriptor {
  path: string;
  isGlobal: boolean;
  manifestWorkspace: WorkspaceInfo;
}

interface DesktopBuilder {
  nativeId: string;
  title?: string;
  titlePriority: number;
  sessionKind: SessionKind;
  subagentType?: string;
  workspace: WorkspaceInfo;
  workspacePriority: number;
  startedAt?: number;
  lastActivity?: number;
  model?: string;
  mode?: string;
  hasContent: boolean;
  selected: boolean;
  planActivities: PlanActivity[];
  databasePaths: Set<string>;
}

interface SqliteRow {
  [key: string]: unknown;
}

interface SqliteScanState {
  complete: boolean;
}

interface ComposerClassification {
  isSubagent?: boolean;
  subagentType?: string;
}

export function readDesktopCatalog(
  paths: CursorPaths,
  limits: DiscoveryLimits
): Promise<SourceResult<SessionInfo>> {
  return new Promise((resolve, reject) => {
    const request: WorkerRequest = {
      kind: 'cursor-session-explorer-sqlite-scan',
      paths,
      limits
    };
    const worker = new Worker(__filename, { workerData: request });
    worker.once('message', value => {
      resolve(value as SourceResult<SessionInfo>);
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`SQLite catalog worker exited with code ${code}.`));
      }
    });
  });
}

export function readDesktopCatalogSync(
  paths: CursorPaths,
  limits: DiscoveryLimits
): SourceResult<SessionInfo> {
  const warnings: string[] = [];
  const scanState: SqliteScanState = { complete: true };
  const databases = discoverDatabases(paths, warnings, scanState);
  const builders = new Map<string, DesktopBuilder>();
  const selectedIds = new Set<string>();
  const { DatabaseSync: SqliteDatabase } = loadSqlite();

  for (const descriptor of databases) {
    let database: DatabaseSync | undefined;
    try {
      database = new SqliteDatabase(descriptor.path, {
        readOnly: true,
        timeout: 1_500
      });
      const tables = tableNames(database);
      if (tables.has('cursordiskkv')) {
        readCursorDiskKv(
          database,
          descriptor,
          builders,
          selectedIds,
          limits,
          warnings,
          scanState
        );
      }
      if (tables.has('itemtable')) {
        readItemTable(
          database,
          descriptor,
          builders,
          selectedIds,
          limits,
          warnings,
          scanState
        );
      }
      if (tables.has('composerheaders')) {
        readComposerHeaders(
          database,
          descriptor,
          builders,
          selectedIds,
          limits,
          warnings,
          scanState
        );
      }
    } catch (error) {
      scanState.complete = false;
      warnings.push(
        `Could not read Cursor database '${descriptor.path}': ${errorMessage(error)}`
      );
    } finally {
      try {
        database?.close();
      } catch {
        // Cursor may replace a database between discovery and close.
      }
    }
  }

  for (const selectedId of selectedIds) {
    const builder = builders.get(selectedId);
    if (builder !== undefined) {
      builder.selected = true;
    }
  }

  const sessions = [...builders.values()]
    .filter(builder => builder.hasContent)
    .map(toSession)
    .sort(compareSessions);
  return {
    items: sessions,
    warnings: warnings.slice(0, 200),
    complete: scanState.complete
  };
}

function discoverDatabases(
  paths: CursorPaths,
  warnings: string[],
  scanState: SqliteScanState
): DatabaseDescriptor[] {
  const result: DatabaseDescriptor[] = [];
  if (existsSync(paths.globalDatabase)) {
    result.push({
      path: paths.globalDatabase,
      isGlobal: true,
      manifestWorkspace: unknownWorkspace
    });
  }

  let directories;
  try {
    directories = readdirSync(paths.workspaceStorageRoot, {
      withFileTypes: true
    });
  } catch (error) {
    if (!isMissingPath(error)) {
      scanState.complete = false;
      warnings.push(
        `Could not enumerate Cursor workspace storage: ${errorMessage(error)}`
      );
    }
    return result;
  }

  for (const directory of directories) {
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      continue;
    }
    const directoryPath = path.join(paths.workspaceStorageRoot, directory.name);
    const databasePath = path.join(directoryPath, 'state.vscdb');
    if (!existsSync(databasePath)) {
      continue;
    }
    result.push({
      path: databasePath,
      isGlobal: false,
      manifestWorkspace: readManifestWorkspace(directoryPath)
    });
  }
  return result.sort((left, right) =>
    left.path.localeCompare(right.path, undefined, {
      sensitivity: 'base'
    })
  );
}

function readManifestWorkspace(directoryPath: string): WorkspaceInfo {
  const manifestPath = path.join(directoryPath, 'workspace.json');
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  } catch {
    return unknownWorkspace;
  }
  if (!isRecord(payload)) {
    return unknownWorkspace;
  }

  const folder = firstString(payload, 'folder', 'rootPath');
  if (folder !== undefined) {
    return workspaceFromRoots([folder]);
  }

  const workspaceFile = firstString(payload, 'workspace');
  if (workspaceFile === undefined) {
    return unknownWorkspace;
  }
  const normalizedWorkspaceFile = uriOrPath(workspaceFile);
  if (normalizedWorkspaceFile === undefined) {
    return unknownWorkspace;
  }
  try {
    const definition = JSON.parse(
      readFileSync(normalizedWorkspaceFile, 'utf8')
    ) as unknown;
    if (!isRecord(definition)) {
      return unknownWorkspace;
    }
    const roots = asArray(definition['folders'])
      .map(folderValue => {
        if (!isRecord(folderValue)) {
          return undefined;
        }
        const root = firstString(folderValue, 'path', 'uri');
        if (root === undefined) {
          return undefined;
        }
        if (/^[a-z]+:/i.test(root) || path.isAbsolute(root)) {
          return root;
        }
        return path.resolve(path.dirname(normalizedWorkspaceFile), root);
      })
      .filter((item): item is string => item !== undefined);
    return workspaceFromRoots(roots);
  } catch {
    return unknownWorkspace;
  }
}

function readCursorDiskKv(
  database: DatabaseSync,
  descriptor: DatabaseDescriptor,
  builders: Map<string, DesktopBuilder>,
  selectedIds: Set<string>,
  limits: DiscoveryLimits,
  warnings: string[],
  scanState: SqliteScanState
): void {
  const composers = boundedRows(
    database,
    'cursorDiskKV',
    "key LIKE 'composerData:%'",
    limits,
    warnings,
    scanState,
    descriptor.path
  );
  for (const row of composers) {
    const key = asString(row['key']);
    const raw = valueText(row['value']);
    if (key === undefined || raw === undefined) {
      continue;
    }
    const expectedId = key.slice('composerData:'.length);
    processPayload(
      raw,
      expectedId,
      descriptor,
      builders,
      selectedIds,
      descriptor.isGlobal ? 100 : 90,
      warnings
    );
  }

  // Composer headers are sufficient for the workspace/session/plan tree.
  // Plan ownership comes from agent transcripts. Avoiding bubble hydration
  // turns a multi-second full-KV scan into indexed composer-header reads.
}

function readItemTable(
  database: DatabaseSync,
  descriptor: DatabaseDescriptor,
  builders: Map<string, DesktopBuilder>,
  selectedIds: Set<string>,
  limits: DiscoveryLimits,
  warnings: string[],
  scanState: SqliteScanState
): void {
  const statement = database.prepare(`
    SELECT key,
           length(CAST(value AS BLOB)) AS valueLength,
           CASE WHEN length(CAST(value AS BLOB)) <= ? THEN value ELSE NULL END AS value
    FROM ItemTable
    WHERE key IN ('composer.composerHeaders', 'composer.composerData')
    LIMIT 2`);
  const rows = statement.all(limits.maxValueBytes) as SqliteRow[];
  for (const row of rows) {
    const raw = valueText(row['value']);
    if (raw === undefined) {
      if (Number(row['valueLength']) > limits.maxValueBytes) {
        warnings.push(
          `Skipped an oversized Cursor ItemTable value in '${descriptor.path}'.`
        );
        scanState.complete = false;
      }
      continue;
    }
    processPayload(
      raw,
      undefined,
      descriptor,
      builders,
      selectedIds,
      descriptor.isGlobal ? 80 : 70,
      warnings
    );
  }
}

function readComposerHeaders(
  database: DatabaseSync,
  descriptor: DatabaseDescriptor,
  builders: Map<string, DesktopBuilder>,
  selectedIds: Set<string>,
  limits: DiscoveryLimits,
  warnings: string[],
  scanState: SqliteScanState
): void {
  const columns = database
    .prepare('PRAGMA table_info("composerHeaders")')
    .all() as SqliteRow[];
  const names = columns
    .map(row => asString(row['name']))
    .filter((item): item is string => item !== undefined);
  const idColumn = pickColumn(names, 'composerId', 'id', 'key');
  const valueColumn = pickColumn(
    names,
    'value',
    'data',
    'json',
    'header'
  );
  if (valueColumn === undefined) {
    warnings.push(
      `Cursor table composerHeaders in '${descriptor.path}' has no recognized value column.`
    );
    return;
  }

  const idExpression =
    idColumn === undefined ? 'NULL' : quoteIdentifier(idColumn);
  const valueIdentifier = quoteIdentifier(valueColumn);
  const isSubagentColumn = pickColumn(
    names,
    'isSubagent',
    'is_subagent'
  );
  const subagentTypeColumn = pickColumn(
    names,
    'subagentTypeName',
    'subagentType',
    'subagent_type_name',
    'subagent_type'
  );
  const isSubagentExpression =
    isSubagentColumn === undefined
      ? 'NULL'
      : quoteIdentifier(isSubagentColumn);
  const subagentTypeExpression =
    subagentTypeColumn === undefined
      ? 'NULL'
      : quoteIdentifier(subagentTypeColumn);
  let rows = database
    .prepare(`
      SELECT ${idExpression} AS composerId,
             ${isSubagentExpression} AS isSubagent,
             ${subagentTypeExpression} AS subagentType,
             length(CAST(${valueIdentifier} AS BLOB)) AS valueLength,
             CASE WHEN length(CAST(${valueIdentifier} AS BLOB)) <= ?
                  THEN ${valueIdentifier} ELSE NULL END AS value
      FROM "composerHeaders"
      LIMIT ?`)
    .all(
      limits.maxValueBytes,
      limits.maxSqliteRows + 1
    ) as SqliteRow[];
  if (rows.length > limits.maxSqliteRows) {
    rows = rows.slice(0, limits.maxSqliteRows);
    warnings.push(
      `Cursor composerHeaders scan reached ${limits.maxSqliteRows} rows in '${descriptor.path}'.`
    );
    scanState.complete = false;
  }
  for (const row of rows) {
    const raw = valueText(row['value']);
    if (raw === undefined) {
      if (Number(row['valueLength']) > limits.maxValueBytes) {
        warnings.push(
          `Skipped an oversized Cursor composer header in '${descriptor.path}'.`
        );
        scanState.complete = false;
      }
      continue;
    }
    processPayload(
      raw,
      asString(row['composerId']),
      descriptor,
      builders,
      selectedIds,
      descriptor.isGlobal ? 60 : 50,
      warnings,
      {
        isSubagent: booleanValue(row['isSubagent']),
        subagentType: asString(row['subagentType'])
      }
    );
  }
}

function processPayload(
  raw: string,
  expectedId: string | undefined,
  descriptor: DatabaseDescriptor,
  builders: Map<string, DesktopBuilder>,
  selectedIds: Set<string>,
  priority: number,
  warnings: string[],
  classification?: ComposerClassification
): void {
  let payload: unknown;
  try {
    payload = JSON.parse(raw) as unknown;
  } catch {
    if (warnings.length < 200) {
      warnings.push(
        `Ignored malformed Cursor JSON from '${descriptor.path}'.`
      );
    }
    return;
  }

  collectSelectedIds(payload, selectedIds, 0);
  const composers = composerObjects(payload, expectedId);
  for (const composer of composers) {
    const payloadId = firstString(
      composer,
      'composerId',
      'composer_id',
      'id',
      'uuid'
    );
    const composerId = payloadId ?? expectedId;
    if (composerId === undefined) {
      continue;
    }
    const builder = getBuilder(builders, composerId);
    if (classification?.isSubagent === true) {
      builder.sessionKind = 'subagent';
    }
    builder.subagentType ??= classification?.subagentType;
    builder.databasePaths.add(descriptor.path);
    const title = firstString(composer, 'name', 'title', 'subtitle');
    if (
      title !== undefined &&
      (builder.title === undefined || priority >= builder.titlePriority)
    ) {
      builder.title = preview(title, 160);
      builder.titlePriority = priority;
    }
    builder.startedAt = minimum(
      builder.startedAt,
      timestampFrom(composer, 'createdAt', 'created_at', 'created')
    );
    builder.lastActivity = maximum(
      builder.lastActivity,
      timestampFrom(
        composer,
        'lastUpdatedAt',
        'updatedAt',
        'updated_at',
        'lastActivityAt'
      )
    );
    builder.model ??= firstString(
      composer,
      'model',
      'modelName',
      'model_name'
    );
    const modelConfig = isRecord(composer['modelConfig'])
      ? composer['modelConfig']
      : undefined;
    builder.model ??=
      modelConfig === undefined
        ? undefined
        : firstString(modelConfig, 'modelName', 'model', 'name');
    builder.mode ??= firstString(
      composer,
      'mode',
      'unifiedMode',
      'composerMode',
      'composer_mode'
    );
    builder.hasContent ||= hasConversationContent(composer);

    const roots = extractWorkspaceRoots(composer);
    if (roots.length > 0 && priority >= builder.workspacePriority) {
      builder.workspace = workspaceFromRoots(roots);
      builder.workspacePriority = priority;
    } else {
      applyManifestWorkspace(builder, descriptor, priority - 5);
    }
  }
}

function composerObjects(
  payload: unknown,
  expectedId: string | undefined
): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.flatMap(item => composerObjects(item, undefined));
  }
  if (!isRecord(payload)) {
    return [];
  }
  if (
    expectedId !== undefined ||
    firstString(payload, 'composerId', 'composer_id', 'uuid') !== undefined
  ) {
    return [payload];
  }

  const result: Record<string, unknown>[] = [];
  for (const name of [
    'allComposers',
    'composerHeaders',
    'headers',
    'composers',
    'composerData'
  ]) {
    const value = payload[name];
    if (Array.isArray(value)) {
      result.push(...value.filter(isRecord));
    } else if (isRecord(value)) {
      for (const [id, candidate] of Object.entries(value)) {
        if (isRecord(candidate)) {
          result.push(
            firstString(candidate, 'composerId', 'composer_id', 'id') ===
              undefined
              ? { composerId: id, ...candidate }
              : candidate
          );
        }
      }
    }
  }
  return result;
}

function collectSelectedIds(
  value: unknown,
  selectedIds: Set<string>,
  depth: number
): void {
  if (depth > 6) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSelectedIds(item, selectedIds, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const name of ['selectedComposerId', 'selected_composer_id']) {
    const id = asString(value[name]);
    if (id !== undefined) {
      selectedIds.add(id);
    }
  }
  for (const name of [
    'selectedComposerIds',
    'selected_composer_ids',
    'lastFocusedComposerIds'
  ]) {
    const candidate = value[name];
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const id =
          typeof item === 'string'
            ? asString(item)
            : isRecord(item)
              ? firstString(item, 'id', 'composerId')
              : undefined;
        if (id !== undefined) {
          selectedIds.add(id);
        }
      }
    }
  }
  for (const name of ['composerData', 'workspace', 'state']) {
    collectSelectedIds(value[name], selectedIds, depth + 1);
  }
}

function hasConversationContent(composer: Record<string, unknown>): boolean {
  for (const name of [
    'fullConversationHeadersOnly',
    'conversationHeaders',
    'fullConversation',
    'conversation',
    'messages',
    'bubbles'
  ]) {
    if (asArray(composer[name]).length > 0) {
      return true;
    }
  }
  return false;
}

function applyManifestWorkspace(
  builder: DesktopBuilder,
  descriptor: DatabaseDescriptor,
  priority: number
): void {
  if (
    descriptor.manifestWorkspace.kind === 'normal' &&
    priority >= builder.workspacePriority
  ) {
    builder.workspace = descriptor.manifestWorkspace;
    builder.workspacePriority = priority;
  }
}

function getBuilder(
  builders: Map<string, DesktopBuilder>,
  nativeId: string
): DesktopBuilder {
  let builder = builders.get(nativeId);
  if (builder === undefined) {
    builder = {
      nativeId,
      titlePriority: 0,
      sessionKind: 'main',
      workspace: unknownWorkspace,
      workspacePriority: 0,
      hasContent: false,
      selected: false,
      planActivities: [],
      databasePaths: new Set()
    };
    builders.set(nativeId, builder);
  }
  return builder;
}

function toSession(builder: DesktopBuilder): SessionInfo {
  return {
    catalogId: `cursor:${builder.nativeId}`,
    nativeId: builder.nativeId,
    title: builder.title ?? builder.nativeId,
    sessionKind: builder.sessionKind,
    subagentType: builder.subagentType,
    workspace: builder.workspace,
    startedAt: builder.startedAt,
    lastActivity:
      builder.lastActivity ??
      latestFileWrite(builder.databasePaths),
    transcriptPaths: [],
    selectedInStore: builder.selected,
    hasContent: builder.hasContent,
    model: builder.model,
    mode: builder.mode,
    planActivities: deduplicateActivities(builder.planActivities),
    metadata: {
      'cursor.source': 'desktop-sqlite',
      'cursor.databaseCount': builder.databasePaths.size.toString()
    }
  };
}

function latestFileWrite(paths: Set<string>): number | undefined {
  let latest: number | undefined;
  for (const databasePath of paths) {
    try {
      latest = maximum(latest, statSync(databasePath).mtimeMs);
    } catch {
      // The catalog remains useful if Cursor rotated a database.
    }
  }
  return latest;
}

function deduplicateActivities(
  activities: PlanActivity[]
): PlanActivity[] {
  return [...new Map(activities.map(item => [item.id, item])).values()];
}

function boundedRows(
  database: DatabaseSync,
  table: string,
  where: string,
  limits: DiscoveryLimits,
  warnings: string[],
  scanState: SqliteScanState,
  databasePath: string
): SqliteRow[] {
  let rows = database
    .prepare(`
      SELECT key,
             length(CAST(value AS BLOB)) AS valueLength,
             CASE WHEN length(CAST(value AS BLOB)) <= ?
                  THEN value ELSE NULL END AS value
      FROM ${quoteIdentifier(table)}
      WHERE ${where}
      ORDER BY key
      LIMIT ?`)
    .all(
      limits.maxValueBytes,
      limits.maxSqliteRows + 1
    ) as SqliteRow[];
  if (rows.length > limits.maxSqliteRows) {
    rows = rows.slice(0, limits.maxSqliteRows);
    warnings.push(
      `Cursor ${table} scan reached ${limits.maxSqliteRows} rows in '${databasePath}'.`
    );
    scanState.complete = false;
  }
  const oversized = rows.filter(
    row =>
      row['value'] === null &&
      Number(row['valueLength']) > limits.maxValueBytes
  ).length;
  if (oversized > 0) {
    warnings.push(
      `Skipped ${oversized} oversized Cursor ${table} value${
        oversized === 1 ? '' : 's'
      } in '${databasePath}'.`
    );
    scanState.complete = false;
  }
  return rows;
}

function tableNames(database: DatabaseSync): Set<string> {
  const rows = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as SqliteRow[];
  return new Set(
    rows
      .map(row => asString(row['name'])?.toLocaleLowerCase())
      .filter((item): item is string => item !== undefined)
  );
}

function valueText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('utf8');
  }
  return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value === 0 ? false : value === 1 ? true : undefined;
  }
  if (typeof value === 'bigint') {
    return value === 0n ? false : value === 1n ? true : undefined;
  }
  if (typeof value === 'string') {
    return value === '0' ? false : value === '1' ? true : undefined;
  }
  return undefined;
}

function pickColumn(
  columns: string[],
  ...candidates: string[]
): string | undefined {
  for (const candidate of candidates) {
    const match = columns.find(
      column =>
        column.localeCompare(candidate, undefined, {
          sensitivity: 'base'
        }) === 0
    );
    if (match !== undefined) {
      return match;
    }
  }
  return undefined;
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function uriOrPath(value: string): string | undefined {
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      let result = decodeURIComponent(url.pathname);
      if (/^\/[a-z]:/i.test(result)) {
        result = result.slice(1);
      }
      return result;
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(value) ? value : undefined;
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

const request = workerData as WorkerRequest | undefined;
if (
  !isMainThread &&
  request?.kind === 'cursor-session-explorer-sqlite-scan'
) {
  try {
    parentPort?.postMessage(
      readDesktopCatalogSync(request.paths, request.limits)
    );
  } catch (error) {
    parentPort?.postMessage({
      items: [],
      warnings: [`SQLite worker failed: ${errorMessage(error)}`],
      complete: false
    } satisfies SourceResult<SessionInfo>);
  }
}
