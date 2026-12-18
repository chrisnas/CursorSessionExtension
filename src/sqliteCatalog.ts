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
  noWorkspace,
  unknownWorkspace,
  type DiscoveryLimits,
  type SessionInfo,
  type SourceResult,
  type WorkspaceInfo
} from './model';
import {
  asArray,
  asString,
  errorMessage,
  firstString,
  firstValue,
  isMissingPath,
  isRecord,
  maximum,
  minimum,
  preview,
  timestampFrom
} from './util';
import {
  extractWorkspaceRoots,
  normalizeRoot,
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
  reportProgress: boolean;
}

type DesktopResult = SourceResult<SessionInfo> & { workspaces: WorkspaceInfo[] };
type ProgressCallback = (sessions: SessionInfo[]) => void;
type WorkerMessage = { sessions: SessionInfo[] } | DesktopResult;
type TableName = 'cursorDiskKV' | 'ItemTable' | 'composerHeaders';

interface DatabaseDescriptor {
  path: string;
  isGlobal: boolean;
  manifestWorkspace: WorkspaceInfo;
  modifiedAt?: number;
}

interface DesktopBuilder {
  nativeId: string;
  title?: string;
  titlePriority: number;
  isSubagent: boolean;
  parentComposerId?: string;
  sideChatSeedTurnCount?: number;
  subagentType?: string;
  isArchived?: boolean;
  workspace: WorkspaceInfo;
  workspacePriority: number;
  startedAt?: number;
  lastActivity?: number;
  model?: string;
  mode?: string;
  hasContent: boolean;
  latestDatabaseWrite?: number;
  databasePaths: Set<string>;
}

interface SqliteRow {
  [key: string]: unknown;
}

export function readDesktopCatalog(
  paths: CursorPaths,
  limits: DiscoveryLimits,
  signal?: AbortSignal,
  onProgress?: ProgressCallback
): Promise<DesktopResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request: WorkerRequest = {
      kind: 'cursor-session-explorer-sqlite-scan',
      paths,
      limits,
      reportProgress: onProgress !== undefined
    };
    const worker = new Worker(__filename, { workerData: request });
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      worker.off('message', receive);
    };
    const stop = (reason: unknown) => {
      cleanup();
      void worker.terminate();
      reject(reason);
    };
    const abort = () => stop(signal?.reason);
    const receive = (message: WorkerMessage) => {
      if ('sessions' in message) {
        try {
          onProgress?.(message.sessions);
        } catch (error) {
          stop(error);
        }
        return;
      }
      cleanup();
      resolve(message);
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', receive);
    worker.once('error', error => {
      cleanup();
      reject(error);
    });
    worker.once('exit', code => {
      cleanup();
      // No-op after settlement. A clean exit without a result must not hang.
      reject(new Error(`SQLite catalog worker exited with code ${code}.`));
    });
  });
}

export function readDesktopCatalogSync(
  paths: CursorPaths,
  limits: DiscoveryLimits,
  onProgress?: ProgressCallback
): DesktopResult {
  return new DesktopCatalogScan(limits, onProgress).read(paths);
}

class DesktopCatalogScan {
  private readonly _warnings: string[] = [];
  private readonly _manifests = new Map<string, WorkspaceInfo>();
  private readonly _builders = new Map<string, DesktopBuilder>();
  private readonly _selectedIds = new Set<string>();
  private readonly _pending: DesktopBuilder[] = [];
  private _nextProgress = 0;

  public constructor(
    private readonly _limits: DiscoveryLimits,
    private readonly _onProgress?: ProgressCallback
  ) {}

  public read(paths: CursorPaths): DesktopResult {
    // Index every manifest before opening any database, including the global one.
    for (const descriptor of this.discoverDatabases(paths)) {
      this.readDatabase(descriptor);
    }
    this.flushProgress();
    const items = [...this._builders.values()]
      .filter(builder => builder.hasContent)
      .map(builder => toSession(builder, this._selectedIds))
      .sort(compareSessions);
    const workspaces = new Map<string, WorkspaceInfo>();
    for (const workspace of this._manifests.values()) {
      workspaces.set(workspace.key, workspace);
    }
    return {
      items,
      workspaces: [...workspaces.values()],
      warnings: this._warnings,
      complete: this._warnings.length === 0
    };
  }

  private warn(message: string): void {
    if (this._warnings.length < 200) {
      this._warnings.push(message);
    }
  }

  private flushProgress(): void {
    if (this._pending.length === 0) {
      return;
    }
    this._onProgress?.(
      this._pending.map(builder => toSession(builder, this._selectedIds))
    );
    this._pending.length = 0;
    this._nextProgress = Date.now() + 125;
  }

  private readDatabase(descriptor: DatabaseDescriptor): void {
    let database: DatabaseSync | undefined;
    try {
      const { DatabaseSync: SqliteDatabase } = loadSqlite();
      descriptor.modifiedAt = statSync(descriptor.path).mtimeMs;
      database = new SqliteDatabase(descriptor.path, {
        readOnly: true,
        timeout: 1_500
      });
      const tables = tableNames(database);
      const supported = ['cursorDiskKV', 'ItemTable', 'composerHeaders'] as const;
      const present = supported.filter(table => tables.has(table.toLowerCase()));
      if (present.length === 0) {
        this.warn(`No supported Cursor tables in '${descriptor.path}'.`);
      }
      for (const table of present) {
        try {
          this.readTable(database, descriptor, table);
        } catch (error) {
          this.warn(
            `Could not read Cursor ${table} in '${descriptor.path}': ${errorMessage(error)}`
          );
        }
      }
    } catch (error) {
      this.warn(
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

  private discoverDatabases(paths: CursorPaths): DatabaseDescriptor[] {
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
        this.warn(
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
      const manifestWorkspace = this.readManifestWorkspace(directoryPath);
      if (manifestWorkspace.kind === 'normal') {
        this._manifests.set(directory.name.toLowerCase(), manifestWorkspace);
      }
      const databasePath = path.join(directoryPath, 'state.vscdb');
      if (existsSync(databasePath)) {
        result.push({ path: databasePath, isGlobal: false, manifestWorkspace });
      }
    }
    return result.sort((left, right) => left.path.localeCompare(right.path));
  }

  private readManifestWorkspace(directoryPath: string): WorkspaceInfo {
    const manifestPath = path.join(directoryPath, 'workspace.json');
    try {
      const payload = this.readWorkspaceFile(manifestPath);
      const folder = firstString(payload, 'folder', 'rootPath', 'workspacePath');
      if (folder !== undefined) {
        return workspaceFromRoots([folder]);
      }
      const workspaceFile = firstString(payload, 'workspace');
      const file = workspaceFile && normalizeRoot(workspaceFile);
      if (!file) {
        return unknownWorkspace;
      }
      const definition = this.readWorkspaceFile(file);
      const roots: string[] = [];
      for (const item of asArray(definition['folders'])) {
        const root = isRecord(item) ? firstString(item, 'path', 'uri') : undefined;
        if (root !== undefined) {
          roots.push(/^[a-z]+:/i.test(root) ? root : path.resolve(path.dirname(file), root));
        }
      }
      return workspaceFromRoots(roots);
    } catch (error) {
      if (!isMissingPath(error)) {
        this.warn(`Could not read Cursor workspace manifest '${manifestPath}': ${errorMessage(error)}`);
      }
      return unknownWorkspace;
    }
  }

  private readWorkspaceFile(file: string): Record<string, unknown> {
    if (statSync(file).size > this._limits.maxValueBytes) {
      throw new Error('Workspace JSON exceeds the configured byte limit.');
    }
    const payload: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!isRecord(payload)) {
      throw new Error('Expected a workspace JSON object.');
    }
    return payload;
  }

  private readTable(
    database: DatabaseSync,
    descriptor: DatabaseDescriptor,
    table: TableName
  ): void {
    const names = database
      .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
      .all()
      .map(row => String(row['name']));
    const column = (...aliases: string[]) => {
      const name = pickColumn(names, ...aliases);
      return name === undefined ? undefined : quoteIdentifier(name);
    };
    const headers = table === 'composerHeaders';
    const id = headers
      ? column('composerId', 'composer_id', 'id', 'key')
      : column('key');
    const value = headers
      ? column('value', 'data', 'json', 'header')
      : column('value');
    const source = `Cursor ${table} in '${descriptor.path}'`;
    if (!value || (!headers && !id)) {
      this.warn(`${source} lacks required ${headers ? 'value column' : 'key/value columns'}.`);
      return;
    }
    const isSubagent = headers && column('isSubagent', 'is_subagent');
    const agentType = headers && column(
      'subagentTypeName', 'subagentType', 'subagent_type_name', 'subagent_type'
    );
    // Only fetch composer rows. Bubble payloads are not part of the catalog.
    const filter = table === 'cursorDiskKV'
      ? "WHERE key LIKE 'composerData:%' ORDER BY key"
      : table === 'ItemTable'
        ? "WHERE key IN ('composer.composerHeaders', 'composer.composerData') ORDER BY key"
        : '';
    const statement = database.prepare(`
      SELECT ${id ?? 'NULL'} AS rowId,
             ${isSubagent || 'NULL'} AS isSubagent,
             ${agentType || 'NULL'} AS subagentType,
             length(CAST(${value} AS BLOB)) AS valueLength,
             CASE WHEN length(CAST(${value} AS BLOB)) <= ? THEN ${value} END AS value
      FROM ${quoteIdentifier(table)}
      ${filter}
      LIMIT ?`);
    statement.setReadBigInts(true);
    const { maxValueBytes, maxSqliteRows } = this._limits;
    const priority = { cursorDiskKV: 100, ItemTable: 80, composerHeaders: 60 }[table]
      - (descriptor.isGlobal ? 0 : 10);
    let count = 0;
    for (const row of statement.iterate(maxValueBytes, maxSqliteRows + 1)) {
      if (++count > maxSqliteRows) {
        this.warn(`${source} exceeded the ${maxSqliteRows} row limit.`);
        break;
      }
      const expectedId = table === 'cursorDiskKV'
        ? asString(row['rowId'])?.slice('composerData:'.length)
        : headers ? row['rowId'] : undefined;
      if (table !== 'ItemTable' && id && !validId(expectedId)) {
        this.warn(`Skipped invalid composer ID in ${source}.`);
        continue;
      }
      if (Number(row['valueLength']) > maxValueBytes) {
        this.warn(`Skipped oversized value in ${source}.`);
        continue;
      }
      const raw = valueText(row['value']);
      if (!raw?.trim()) {
        this.warn(`Skipped empty or invalid value in ${source}.`);
        continue;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        this.warn(`Skipped malformed JSON in ${source}.`);
        continue;
      }
      const expected = asString(expectedId);
      if (table === 'ItemTable') {
        collectSelectedIds(payload, this._selectedIds, 0);
      }
      let entries = 0;
      for (const { candidate, key } of composerObjects(payload, expected, headers)) {
        if (++entries > maxSqliteRows) {
          this.warn(`${source} exceeded the ${maxSqliteRows} composer payload limit.`);
          break;
        }
        if (!isRecord(candidate)) {
          this.warn(`Skipped malformed composer in ${source}.`);
          continue;
        }
        const identity = firstValue(candidate, 'composerId', 'composer_id', 'id', 'uuid');
        const composerId = identity === undefined ? key : identity;
        if (!validId(composerId)) {
          this.warn(`Skipped invalid composer ID in ${source}.`);
          continue;
        }
        if (key !== undefined && key !== composerId) {
          this.warn(`Skipped composer ID mismatch between key and payload in ${source}.`);
          continue;
        }
        if (table !== 'ItemTable') {
          collectSelectedIds(candidate, this._selectedIds, 0);
        }
        this.mergeComposer(composerId, candidate, descriptor, row, priority);
      }
    }
  }

  private mergeComposer(
    composerId: string,
    composer: Record<string, unknown>,
    descriptor: DatabaseDescriptor,
    row: SqliteRow,
    priority: number
  ): void {
    const builder = getBuilder(this._builders, composerId);
    builder.isSubagent ||= booleanValue(row['isSubagent']) === true;
    builder.subagentType ??= asString(row['subagentType']);
    this.applyRelationship(builder, composer);
    builder.databasePaths.add(descriptor.path);
    builder.latestDatabaseWrite = maximum(builder.latestDatabaseWrite, descriptor.modifiedAt);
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
      timestampFrom(composer, 'createdAt', 'created_at', 'created', 'creationTime', 'creation_time')
    );
    builder.lastActivity = maximum(
      builder.lastActivity,
      timestampFrom(
        composer,
        'lastUpdatedAt',
        'last_updated_at',
        'updatedAt',
        'updated_at',
        'lastActivityAt',
        'last_activity_at'
      )
    );
    builder.isArchived ??= booleanValue(
      firstValue(composer, 'isArchived', 'is_archived', 'archived')
    );
    builder.model ??= this.readModel(composer);
    builder.mode ??= firstString(
      composer,
      'mode',
      'unifiedMode',
      'unified_mode',
      'composerMode',
      'composer_mode'
    );
    this.applyWorkspace(builder, composer, descriptor, priority);
    // Enqueue the first transition only. The final result includes subsequent merges.
    if (!builder.hasContent && hasConversationContent(composer)) {
      builder.hasContent = true;
      if (this._onProgress) {
        this._pending.push(builder);
        if (this._pending.length >= 256 || Date.now() >= this._nextProgress) {
          this.flushProgress();
        }
      }
    }
  }

  private applyWorkspace(
    builder: DesktopBuilder,
    composer: Record<string, unknown>,
    descriptor: DatabaseDescriptor,
    priority: number
  ): void {
    const identifier = firstValue(composer, 'workspaceIdentifier', 'workspace_identifier');
    const id = (
      (isRecord(identifier) ? firstString(identifier, 'id', 'workspaceId', 'workspace_id') : undefined)
      ?? firstString(composer, 'workspaceId', 'workspace_id')
    )?.toLowerCase();
    const mapped = id === 'empty-window' ? noWorkspace : id && this._manifests.get(id);
    const explicit = workspaceFromRoots(extractWorkspaceRoots(composer, true));
    // Evidence outranks the table priority, even across database boundaries.
    const workspace = explicit.kind === 'normal' ? explicit : mapped || descriptor.manifestWorkspace;
    const rank = (explicit.kind === 'normal' ? 200 : mapped ? 100 : 0) + priority;
    if (workspace.kind !== 'unknown' && rank >= builder.workspacePriority) {
      builder.workspace = workspace;
      builder.workspacePriority = rank;
    } else if (builder.workspace.kind === 'unknown') {
      const cwd = firstString(composer, 'cwd', 'workingDirectory', 'working_directory');
      if (cwd) {
        builder.workspace = workspaceFromRoots([cwd]);
      }
    }
  }

  private applyRelationship(
    builder: DesktopBuilder,
    composer: Record<string, unknown>
  ): void {
    const info = firstValue(composer, 'subagentInfo', 'subagent_info');
    if (!isRecord(info)) {
      return;
    }
    const parent = firstValue(info, 'parentComposerId', 'parent_composer_id');
    if (!validId(parent)) {
      if (parent !== undefined && parent !== null) {
        this.warn(`Ignored invalid parent composer ID for '${builder.nativeId}'.`);
      }
      return;
    }
    const type = firstString(info, 'subagentTypeName', 'subagent_type_name', 'type');
    const sideChat = type?.toLowerCase() === 'side-chat';
    if (builder.parentComposerId && builder.parentComposerId !== parent && !sideChat) {
      return;
    }
    if (builder.parentComposerId !== parent) {
      builder.sideChatSeedTurnCount = undefined;
    }
    builder.parentComposerId = parent;
    if (type && builder.subagentType?.toLowerCase() !== 'side-chat') {
      builder.subagentType = type;
    }
    const seed = firstValue(info, 'sideChatSeedTurnCount', 'side_chat_seed_turn_count');
    const count = typeof seed === 'string' && /^\d+$/.test(seed) ? Number(seed) : seed;
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 100_000) {
      builder.sideChatSeedTurnCount ??= count;
    }
  }

  private readModel(composer: Record<string, unknown>): string | undefined {
    const keys = ['model', 'modelName', 'model_name', 'modelId', 'model_id'];
    const direct = firstString(composer, ...keys);
    if (direct) {
      return direct;
    }
    for (const name of [
      'model', 'modelDetails', 'modelInfo', 'modelConfig', 'selectedModel',
      'model_details', 'model_info', 'model_config', 'selected_model'
    ]) {
      const nested = composer[name];
      if (isRecord(nested)) {
        const model = firstString(nested, ...keys, 'name', 'id');
        if (model) {
          return model;
        }
      }
    }
    return firstString(composer, 'selectedModel', 'selected_model');
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    value === value.trim() && !value.includes('\0');
}

function* composerObjects(
  payload: unknown,
  expectedId: string | undefined,
  headers: boolean
): Generator<{ candidate: unknown; key?: string }> {
  if (Array.isArray(payload)) {
    for (const candidate of payload) {
      yield { candidate, key: expectedId };
    }
    return;
  }
  if (!isRecord(payload) || firstValue(payload, 'composerId', 'composer_id', 'uuid') !== undefined) {
    yield { candidate: payload, key: expectedId };
    return;
  }

  let container = false;
  for (const name of [
    'allComposers',
    'composerHeaders',
    'headers',
    'composers',
    'composerData'
  ]) {
    const value = payload[name];
    if (value === undefined) {
      continue;
    }
    container = true;
    if (Array.isArray(value)) {
      for (const candidate of value) {
        yield { candidate, key: expectedId };
      }
    } else if (isRecord(value)) {
      for (const [id, candidate] of Object.entries(value)) {
        yield { candidate, key: expectedId ?? id };
      }
    } else {
      yield { candidate: value };
    }
  }
  if (!container && (headers || expectedId !== undefined || 'id' in payload || hasConversationContent(payload))) {
    yield { candidate: payload, key: expectedId };
  }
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
  for (const name of [
    'selectedComposerId',
    'selected_composer_id',
    'selectedComposerIds',
    'selected_composer_ids',
    'lastFocusedComposerIds',
    'last_focused_composer_ids'
  ]) {
    collectIdentityValues(value[name], selectedIds, 0);
  }
  for (const name of ['composerData', 'workspace', 'state']) {
    collectSelectedIds(value[name], selectedIds, depth + 1);
  }
}

function collectIdentityValues(
  value: unknown,
  selectedIds: Set<string>,
  depth: number
): void {
  if (depth > 6) {
    return;
  }
  if (validId(value)) {
    selectedIds.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectIdentityValues(item, selectedIds, depth + 1);
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (item === true && validId(key)) {
        selectedIds.add(key);
      } else {
        collectIdentityValues(item, selectedIds, depth + 1);
      }
    }
  }
}

function hasConversationContent(composer: Record<string, unknown>): boolean {
  for (const name of [
    'fullConversationHeadersOnly',
    'full_conversation_headers_only',
    'conversationHeaders',
    'conversation_headers',
    'fullConversation',
    'full_conversation',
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

function getBuilder(
  builders: Map<string, DesktopBuilder>,
  nativeId: string
): DesktopBuilder {
  let builder = builders.get(nativeId);
  if (builder === undefined) {
    builder = {
      nativeId,
      titlePriority: 0,
      isSubagent: false,
      workspace: unknownWorkspace,
      workspacePriority: 0,
      hasContent: false,
      databasePaths: new Set()
    };
    builders.set(nativeId, builder);
  }
  return builder;
}

function toSession(builder: DesktopBuilder, selectedIds: Set<string>): SessionInfo {
  const child = builder.isSubagent || builder.parentComposerId !== undefined;
  const sideChat = builder.subagentType?.toLowerCase() === 'side-chat';
  const metadata: SessionInfo['metadata'] = {
    'cursor.source': 'desktop-sqlite',
    'cursor.databaseCount': builder.databasePaths.size.toString()
  };
  if (builder.parentComposerId !== undefined) {
    metadata['cursor.parentComposerId'] = builder.parentComposerId;
  }
  if (builder.workspace.roots.length > 1) {
    metadata['cursor.workspaceResolution'] = 'explicit-workspace-roots';
  }
  if (builder.sideChatSeedTurnCount !== undefined) {
    metadata['cursor.sideChatSeedTurnCount'] = String(builder.sideChatSeedTurnCount);
  }
  if (builder.isArchived !== undefined) {
    metadata['cursor.isArchived'] = String(builder.isArchived);
  }
  if (builder.lastActivity === undefined && builder.latestDatabaseWrite !== undefined) {
    metadata['cursor.timestampProvenance'] = 'database-mtime';
  }
  return {
    catalogId: `cursor:${builder.nativeId}`,
    nativeId: builder.nativeId,
    title: builder.title ?? builder.nativeId,
    sessionKind: child && !sideChat ? 'subagent' : 'main',
    subagentType: builder.subagentType,
    workspace: builder.workspace,
    startedAt: builder.startedAt,
    lastActivity: builder.lastActivity ?? builder.latestDatabaseWrite,
    transcriptPaths: [],
    selectedInStore: selectedIds.has(builder.nativeId),
    hasContent: builder.hasContent,
    model: builder.model,
    mode: builder.mode,
    planActivities: [],
    metadata
  };
}

function tableNames(database: DatabaseSync): Set<string> {
  const rows = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as SqliteRow[];
  return new Set(
    rows
      .map(row => asString(row['name'])?.toLowerCase())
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
    const normalized = value.toLowerCase();
    if (normalized === '0' || normalized === 'false') {
      return false;
    }
    if (normalized === '1' || normalized === 'true') {
      return true;
    }
  }
  return undefined;
}

function pickColumn(
  columns: string[],
  ...candidates: string[]
): string | undefined {
  for (const candidate of candidates) {
    const match = columns.find(
      column => column.toLowerCase() === candidate.toLowerCase()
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
    const progress = request.reportProgress
      ? (sessions: SessionInfo[]) => parentPort?.postMessage({ sessions } satisfies WorkerMessage)
      : undefined;
    parentPort?.postMessage(
      readDesktopCatalogSync(request.paths, request.limits, progress)
    );
  } catch (error) {
    parentPort?.postMessage({
      items: [],
      workspaces: [],
      warnings: [`SQLite worker failed: ${errorMessage(error)}`],
      complete: false
    } satisfies DesktopResult);
  }
}
