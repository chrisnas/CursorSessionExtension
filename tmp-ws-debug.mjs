import { DatabaseSync } from 'node:sqlite';
import { readDesktopCatalogSync } from './dist/sqliteCatalog.js';
import { defaultCursorPaths } from './dist/cursorPaths.js';
import { extractWorkspaceRoots } from './dist/workspace.js';

const id = '82a33a77-f9f7-4853-b473-ab3284bd5235';
const db = new DatabaseSync(
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/globalStorage/state.vscdb',
  { readOnly: true }
);
const payload = JSON.parse(
  String(
    db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(
      `composerData:${id}`
    ).value
  )
);

console.log('top-level workspace fields', {
  workspaceIdentifier: payload.workspaceIdentifier,
  workspace: payload.workspace,
  roots: extractWorkspaceRoots(payload)
});

const catalog = readDesktopCatalogSync(defaultCursorPaths(), {
  maxSqliteRows: 100000,
  maxValueBytes: 8388608,
  maxTranscriptBytes: 67108864
});
const session = catalog.items.find(item => item.nativeId === id);
console.log('catalog session workspace', session?.workspace);
console.log('metadata', session?.metadata);
