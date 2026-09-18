import { DatabaseSync } from 'node:sqlite';

const wsDb =
  'C:/Users/Christophe Nasarre/AppData/Roaming/Cursor/User/workspaceStorage/ff1ef7b947171031a0b75b91b41bb060/state.vscdb';
const db = new DatabaseSync(wsDb, { readOnly: true });
const row = db
  .prepare('SELECT value FROM ItemTable WHERE key = ?')
  .get('composer.composerData');
const text = String(row?.value ?? '');
console.log('composer.composerData length', text.length);
const ids = [
  '82a33a77-f9f7-4853-b473-ab3284bd5235',
  'dd757acf-9a79-4892-83f1-a7d379beeb71',
  'cfb74bea-44d5-4f23-a676-7bf3e34fe029'
];
for (const id of ids) {
  console.log(id, text.includes(id));
}
