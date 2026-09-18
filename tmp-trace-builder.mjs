import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractWorkspaceRoots, workspaceFromRoots } from './dist/workspace.js';
import { unknownWorkspace } from './dist/model.js';

const paths = {
  globalDatabase:
    'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/globalStorage/state.vscdb',
  workspaceStorageRoot:
    'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/workspaceStorage'
};

const target = '82a33a77-f9f7-4853-b473-ab3284bd5235';
const builders = new Map();

function applyManifestWorkspace(builder, manifestWorkspace, priority) {
  if (manifestWorkspace.kind === 'normal' && priority >= builder.workspacePriority) {
    builder.workspace = manifestWorkspace;
    builder.workspacePriority = priority;
  }
}

function processComposer(composer, descriptor, priority) {
  const composerId = composer.composerId;
  if (composerId !== target) {
    return;
  }
  let builder = builders.get(composerId);
  if (!builder) {
    builder = {
      nativeId: composerId,
      workspace: unknownWorkspace,
      workspacePriority: 0,
      databasePaths: new Set()
    };
    builders.set(composerId, builder);
  }
  builder.databasePaths.add(descriptor.path);
  const roots = extractWorkspaceRoots(composer);
  console.log('process', descriptor.label, 'roots', roots, 'priority', priority);
  if (roots.length > 0 && priority >= builder.workspacePriority) {
    builder.workspace = workspaceFromRoots(roots);
    builder.workspacePriority = priority;
  } else {
    applyManifestWorkspace(builder, descriptor.manifestWorkspace, priority - 5);
  }
  console.log('after', builder.workspace);
}

const globalDb = new DatabaseSync(paths.globalDatabase, { readOnly: true });
const row = globalDb
  .prepare('SELECT value FROM cursorDiskKV WHERE key = ?')
  .get(`composerData:${target}`);
processComposer(JSON.parse(String(row.value)), {
  path: paths.globalDatabase,
  label: 'global',
  manifestWorkspace: unknownWorkspace
}, 100);

for (const directory of fs.readdirSync(paths.workspaceStorageRoot, {
  withFileTypes: true
})) {
  if (!directory.isDirectory()) {
    continue;
  }
  const dbPath = path.join(
    paths.workspaceStorageRoot,
    directory.name,
    'state.vscdb'
  );
  if (!fs.existsSync(dbPath)) {
    continue;
  }
  const manifestPath = path.join(
    paths.workspaceStorageRoot,
    directory.name,
    'workspace.json'
  );
  let manifestWorkspace = unknownWorkspace;
  try {
    const payload = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (payload.folder) {
      manifestWorkspace = workspaceFromRoots([payload.folder]);
    }
  } catch {
    // ignore
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(item => String(item.name).toLowerCase())
  );
  if (tables.has('cursordiskkv')) {
    const hit = db
      .prepare('SELECT value FROM cursorDiskKV WHERE key = ?')
      .get(`composerData:${target}`);
    if (hit) {
      processComposer(JSON.parse(String(hit.value)), {
        path: dbPath,
        label: directory.name,
        manifestWorkspace
      }, 90);
    }
  }
  if (tables.has('itemtable')) {
    for (const key of ['composer.composerData', 'composer.composerHeaders']) {
      const item = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
      if (!item) {
        continue;
      }
      const text = String(item.value);
      if (!text.includes(target)) {
        continue;
      }
      console.log('itemtable hit', directory.name, key);
    }
  }
}

console.log('final', builders.get(target)?.workspace);
