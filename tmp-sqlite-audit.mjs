import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ids = new Set([
  'cfb74bea-44d5-4f23-a676-7bf3e34fe029',
  '82a33a77-f9f7-4853-b473-ab3284bd5235',
  '27aa496f-27b0-4311-9548-a782843dfd9d',
  '521ea0c4-0989-4eeb-81a3-72e969008dea',
  '1b3cb160-1671-410b-98c2-2676d309fcf2',
  '91bd9a85-05c6-4ef2-9a08-ce77df58de00',
  'c50a5311-112f-40ad-bf5e-cf17d16746f2',
  'dd757acf-9a79-4892-83f1-a7d379beeb71',
  'f2a338b2-2041-42bf-9733-b5ff1a54b57d',
  '3cc4041c-eb2e-4ba3-9f6d-79a6fd381eb4'
]);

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

function titleFrom(obj) {
  if (!obj || typeof obj !== 'object') {
    return undefined;
  }
  return obj.name ?? obj.title ?? obj.subtitle;
}

function collectComposer(obj, out, depth = 0) {
  if (depth > 10 || obj === null || obj === undefined) {
    return;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      collectComposer(item, out, depth + 1);
    }
    return;
  }
  if (typeof obj !== 'object') {
    return;
  }
  const id =
    obj.composerId ?? obj.composer_id ?? obj.id ?? obj.uuid;
  if (typeof id === 'string' && ids.has(id)) {
    out.push({
      id,
      title: titleFrom(obj),
      mode: obj.mode ?? obj.unifiedMode,
      hasConversation: Boolean(
        (obj.fullConversationHeadersOnly ??
          obj.conversationHeaders ??
          obj.messages ??
          obj.bubbles)?.length
      )
    });
  }
  for (const value of Object.values(obj)) {
    collectComposer(value, out, depth + 1);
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
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(row => String(row.name).toLowerCase())
  );
  const found = [];
  if (tables.has('cursordiskkv')) {
    const rows = db
      .prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'"
      )
      .all();
    for (const row of rows) {
      const id = String(row.key).slice('composerData:'.length);
      if (!ids.has(id)) {
        continue;
      }
      try {
        collectComposer(JSON.parse(String(row.value)), found);
      } catch {
        // ignore malformed payloads
      }
    }
  }
  if (found.length > 0) {
    console.log('DB', dbPath);
    for (const item of found) {
      console.log(JSON.stringify(item));
    }
  }
  db.close();
}
