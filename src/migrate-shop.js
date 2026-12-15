// Offline migration. Exit the game first so its cached settings cannot overwrite the result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShopMemory, atomicJson, validShop } from './shop-memory.js';

const folder = process.argv[2];
if (!folder || path.basename(path.resolve(folder)) !== 'BetterSupermarketTogether.Companion')
  throw new Error('Expected the BepInEx/config/BetterSupermarketTogether.Companion folder');
const dir = process.env.DSH_SUPERMARKET_BRIDGE_DIR || path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-supermarket-bridge');
const store = new ShopMemory(dir);
for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
  const id = path.basename(entry.name, '.json');
  if (!entry.isFile() || !entry.name.endsWith('.json') || !validShop(id)) continue;
  const file = path.join(folder, entry.name);
  const bytes = fs.readFileSync(file);
  const original = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const { History, Diary, Relationship, Facts, ...body } = original;
  if (body.Version !== 1 || !Array.isArray(Facts) || !Facts.every(x => typeof x === 'string') ||
      (History != null && !Array.isArray(History))) throw new Error('Unsupported shop data');
  if (!History && !Diary && !Relationship) continue;
  const hash = createHash('sha256').update(bytes).digest('hex');
  const backup = path.join(dir, 'backups', id + '-' + hash + '.json');
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  if (!fs.existsSync(backup)) fs.writeFileSync(backup, bytes, { flag: 'wx', mode: 0o600 });
  if (!fs.readFileSync(backup).equals(bytes)) throw new Error('Backup verification failed');
  // The mod writes canonical behavior settings. Preserve them locally as physical controls.
  const facts = Facts.filter(x => !x.startsWith('行為偏好｜'));
  body.Facts = Facts.filter(x => x.startsWith('行為偏好｜'));
  store.import(id, { History, Diary, Relationship, Facts: facts }, hash);
  if (!fs.readFileSync(file).equals(bytes)) throw new Error('Game file changed during migration');
  atomicJson(file, body);
  const saved = store.read(id);
  console.log(JSON.stringify({ records: saved.history.length, facts: saved.facts.length,
    affinity: saved.relationship.affinity, days: saved.relationship.days, verified: true }));
}
