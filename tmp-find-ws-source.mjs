import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  extractWorkspaceRoots,
  workspaceFromRoots
} from './dist/workspace.js';
import { unknownWorkspace } from './dist/model.js';

const target = '82a33a77-f9f7-4853-b473-ab3284bd5235';
const limits = {
  maxSqliteRows: 100000,
  maxValueBytes: 8388608,
  maxTranscriptBytes: 67108864
};

function readManifestWorkspace(directoryPath) {
  try {
    const payload = JSON.parse(
      fs.readFileSync(path.join(directoryPath, 'workspace.json'), 'utf8')
    );
    if (payload.folder) {
      return workspaceFromRoots([payload.folder]);
    }
  } catch {
    // ignore
  }
  return unknownWorkspace;
}

function composerObjects(payload, expectedId) {
  if (Array.isArray(payload)) {
    return payload.flatMap(item => composerObjects(item, undefined));
  }
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  if (
    expectedId !== undefined ||
    payload.composerId !== undefined ||
    payload.composer_id !== undefined ||
    payload.uuid !== undefined
  ) {
    return [payload];
  }
  const result = [];
  for (const name of [
    'allComposers',
    'composerHeaders',
    'headers',
    'composers',
    'composerData'
  ]) {
    const value = payload[name];
    if (Array.isArray(value)) {
      result.push(...value.filter(item => item && typeof item === 'object'));
    } else if (value && typeof value === 'object') {
      for (const [id, candidate] of Object.entries(value)) {
        if (candidate && typeof candidate === 'object') {
          result.push(
            candidate.composerId === undefined &&
              candidate.composer_id === undefined &&
              candidate.id === undefined
              ? { composerId: id, ...candidate }
              : candidate
          );
        }
      }
    }
  }
  return result;
}

function applyManifestWorkspace(builder, manifestWorkspace, priority) {
  if (manifestWorkspace.kind === 'normal' && priority >= builder.workspacePriority) {
    builder.workspace = manifestWorkspace;
    builder.workspacePriority = priority;
  }
}

const builders = new Map();
function getBuilder(nativeId) {
  let builder = builders.get(nativeId);
  if (!builder) {
    builder = {
      nativeId,
      workspace: unknownWorkspace,
      workspacePriority: 0
    };
    builders.set(nativeId, builder);
  }
  return builder;
}

function processPayload(raw, expectedId, descriptor, priority, source) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  for (const composer of composerObjects(payload, expectedId)) {
    const composerId =
      composer.composerId ??
      composer.composer_id ??
      composer.id ??
      composer.uuid ??
      expectedId;
    if (composerId !== target) {
      continue;
    }
    const builder = getBuilder(composerId);
    const roots = extractWorkspaceRoots(composer);
    const before = builder.workspace.label;
    if (roots.length > 0 && priority >= builder.workspacePriority) {
      builder.workspace = workspaceFromRoots(roots);
      builder.workspacePriority = priority;
    } else {
      applyManifestWorkspace(builder, descriptor.manifestWorkspace, priority - 5);
    }
    if (builder.workspace.label !== before) {
      console.log(
        JSON.stringify({
          source,
          descriptor: descriptor.label,
          expectedId,
          roots,
          workspace: builder.workspace
        })
      );
    }
  }
}

const userDataRoot =
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User';
const databases = [
  {
    path: path.join(userDataRoot, 'globalStorage/state.vscdb'),
    label: 'global',
    manifestWorkspace: unknownWorkspace
  }
];
for (const directory of fs.readdirSync(
  path.join(userDataRoot, 'workspaceStorage'),
  { withFileTypes: true }
)) {
  if (!directory.isDirectory()) {
    continue;
  }
  const directoryPath = path.join(
    userDataRoot,
    'workspaceStorage',
    directory.name
  );
  const databasePath = path.join(directoryPath, 'state.vscdb');
  if (!fs.existsSync(databasePath)) {
    continue;
  }
  databases.push({
    path: databasePath,
    label: directory.name,
    manifestWorkspace: readManifestWorkspace(directoryPath)
  });
}

for (const descriptor of databases.sort((left, right) =>
  left.path.localeCompare(right.path)
)) {
  const db = new DatabaseSync(descriptor.path, { readOnly: true, timeout: 1500 });
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(row => String(row.name).toLowerCase())
  );
  if (tables.has('cursordiskkv')) {
    const rows = db
      .prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'"
      )
      .all();
    for (const row of rows) {
      processPayload(
        String(row.value),
        String(row.key).slice('composerData:'.length),
        descriptor,
        descriptor.label === 'global' ? 100 : 90,
        `cursorDiskKV:${row.key}`
      );
    }
  }
  if (tables.has('itemtable')) {
    const rows = db
      .prepare(
        "SELECT key, value FROM ItemTable WHERE key IN ('composer.composerHeaders', 'composer.composerData')"
      )
      .all();
    for (const row of rows) {
      processPayload(
        String(row.value),
        undefined,
        descriptor,
        descriptor.label === 'global' ? 80 : 70,
        `ItemTable:${row.key}`
      );
    }
  }
  if (tables.has('composerheaders')) {
    const rows = db.prepare('SELECT * FROM "composerHeaders"').all();
    for (const row of rows) {
      const value = row.value ?? row.data ?? row.json ?? row.header;
      const composerId = row.composerId ?? row.id ?? row.key;
      if (value === undefined) {
        continue;
      }
      processPayload(
        String(value),
        composerId === undefined ? undefined : String(composerId),
        descriptor,
        descriptor.label === 'global' ? 60 : 50,
        'composerHeaders'
      );
    }
  }
  db.close();
}

console.log('final', builders.get(target)?.workspace);
