import { DatabaseSync } from 'node:sqlite';

const ids = [
  'cfb74bea-44d5-4f23-a676-7bf3e34fe029',
  '82a33a77-f9f7-4853-b473-ab3284bd5235',
  '27aa496f-27b0-4311-9548-a782843dfd9d',
  '521ea0c4-0989-4eeb-81a3-72e969008dea',
  '1b3cb160-1671-410b-98c2-2676d309fcf2',
  '91bd9a85-05c6-4ef2-9a08-ce77df58de00',
  'c50a5311-112f-40ad-bf5e-cf17d16746f2',
  'dd757acf-9a79-4892-83f1-a7d379beeb71'
];

const db = new DatabaseSync(
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/globalStorage/state.vscdb',
  { readOnly: true }
);

for (const id of ids) {
  const row = db
    .prepare('SELECT value FROM cursorDiskKV WHERE key = ?')
    .get(`composerData:${id}`);
  if (row === undefined) {
    console.log(id, 'MISSING');
    continue;
  }
  const payload = JSON.parse(String(row.value));
  const parent =
    payload.parentComposerId ??
    payload.parentId ??
    payload.parentSessionId ??
    payload.parent_composer_id ??
    payload.parentComposerID;
  const roots = [];
  for (const key of [
    'workspaceRoots',
    'workspace_roots',
    'workspaceRoot',
    'roots',
    'folders'
  ]) {
    const value = payload[key];
    if (value !== undefined) {
      roots.push({ key, value });
    }
  }
  console.log(
    JSON.stringify({
      id,
      title: payload.name ?? payload.title,
      mode: payload.mode ?? payload.unifiedMode,
      parent,
      roots,
      bubbleCount: Array.isArray(payload.fullConversationHeadersOnly)
        ? payload.fullConversationHeadersOnly.length
        : undefined,
      keys: Object.keys(payload).slice(0, 30)
    })
  );
}
