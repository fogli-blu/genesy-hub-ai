import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from '../lib/env.js';
const d = path.join(APP_ROOT, 'data');
let bad = 0;
for (const n of ['genesy_hub_store.json', 'tickets_store.json', 'dashboard_prefs.json']) {
  const p = path.join(d, n);
  try { JSON.parse(fs.readFileSync(p, 'utf8')); console.log('OK   ', n); }
  catch (e) { bad++; console.log('ERRORE', n, e.message); }
}
process.exit(bad ? 1 : 0);
