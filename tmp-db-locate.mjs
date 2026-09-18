import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const target = '82a33a77-f9f7-4853-b473-ab3284bd5235';
const roots = [
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/globalStorage/state.vscdb'
];
const wsRoot =
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/workspaceStorage';
for (const d of fs.readdirSync(wsRoot, { withFileTypes: true })) {
  if (d.isDirectory()) {
    roots.push(path.join(wsRoot, d.name, 'state.vscdb'));
  }
}

for (const dbPath of roots) {
  if (!fs.existsSync(dbPath)) {
    continue;
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
  } catch {
    continue;
  }
  const hits = [];
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(row => String(row.name));
  if (tables.some(name => name.toLowerCase() === 'cursordiskkv')) {
    const rows = db
      .prepare(
        "SELECT key FROM cursorDiskKV WHERE key LIKE ? OR CAST(value AS TEXT) LIKE ?"
      )
      .all(`%${target}%`, `%${target}%`);
    hits.push(...rows.map(row => ({ table: 'cursorDiskKV', key: row.key })));
  }
  if (tables.some(name => name.toLowerCase() === 'itemtable')) {
    const rows = db
      .prepare(
        'SELECT key FROM ItemTable WHERE CAST(value AS TEXT) LIKE ? LIMIT 20'
      )
      .all(`%${target}%`);
    hits.push(...rows.map(row => ({ table: 'ItemTable', key: row.key })));
  }
  if (tables.some(name => name.toLowerCase() === 'composerheaders')) {
    const rows = db
      .prepare('SELECT * FROM "composerHeaders" LIMIT 50000')
      .all();
    for (const row of rows) {
      const text = JSON.stringify(row);
      if (text.includes(target)) {
        hits.push({ table: 'composerHeaders', row });
      }
    }
  }
  if (hits.length > 0) {
    console.log('DB', dbPath);
    console.log(JSON.stringify(hits.slice(0, 5), null, 2));
  }
  db.close();
}
