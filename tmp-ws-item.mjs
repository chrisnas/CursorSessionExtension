import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const target = '82a33a77-f9f7-4853-b473-ab3284bd5235';
const wsDb =
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/workspaceStorage/ff1ef7b947171031a0b75b91b41bb060/state.vscdb';
const db = new DatabaseSync(wsDb, { readOnly: true });
const keys = db
  .prepare('SELECT key FROM ItemTable ORDER BY key')
  .all()
  .map(row => row.key);
console.log('keys', keys.filter(key => /composer/i.test(String(key))));
for (const key of keys) {
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
  const text = String(row?.value ?? '');
  if (text.includes(target)) {
    console.log('hit key', key, 'len', text.length);
  }
}
