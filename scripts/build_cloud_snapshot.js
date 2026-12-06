import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, APP_ROOT } from '../lib/env.js';
import { resolveCruscottoPath } from '../lib/connectors/cruscotto.js';
import { buildPurchasePriceIndex } from '../lib/connectors/purchase-prices.js';
import { readConciliazioneGiobbySync, readFogliBluData } from '../lib/magazzino-listini.js';

const cfg = loadConfig();
const root = cfg.ANTIGRAVITY_ROOT;

const crusPath = resolveCruscottoPath(cfg);
const cantPath = path.join(root, 'Gestione cantieri', 'backend', 'cantieritech_data.json');

const crusData = fs.existsSync(crusPath) ? JSON.parse(fs.readFileSync(crusPath, 'utf8')) : {};
const cantData = fs.existsSync(cantPath) ? JSON.parse(fs.readFileSync(cantPath, 'utf8')) : {};
const priceIdx = buildPurchasePriceIndex(cfg, crusData);
const concSync = readConciliazioneGiobbySync(cfg);
const fogliBlu = readFogliBluData(cfg);

const snapshot = {
  generatedAt: new Date().toISOString(),
  commesse: crusData.commesse || [],
  giobbyDocs: crusData.giobbyDocs || [],
  warehouseValuations: crusData.warehouseValuations || {},
  giacenza26Stock: crusData.giacenza26Stock || [],
  italwoodStock: crusData.italwoodStock || [],
  lastSyncAt: crusData.lastSyncAt || null,
  lastGiobbySyncAt: crusData.lastGiobbySyncAt || null,
  cantieri: cantData.cantieri || [],
  deleted_cantieri_ids: cantData.deleted_cantieri_ids || [],
  sopralluoghi: cantData.sopralluoghi || [],
  artigiani: cantData.artigiani || [],
  pose_artigiani: cantData.pose_artigiani || [],
  timeline_sal: cantData.timeline_sal || [],
  ordini_giobby: cantData.ordini_giobby || [],
  price_entries: priceIdx.entries.slice(0, 2500),
  conciliazione_giobby_sync: concSync,
  fogli_blu_giacenze: fogliBlu.giacenze,
  fogli_blu_scostamenti: fogliBlu.scostamenti
};

const outDir = path.join(APP_ROOT, 'data');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'cloud_snapshot.json');
// Evita commit/deploy inutili: se i dati sono identici (ignorando generatedAt) non riscrive il file
let unchanged = false;
if (fs.existsSync(outPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    const strip = (o) => JSON.stringify({ ...o, generatedAt: null });
    unchanged = strip(prev) === strip(snapshot);
  } catch { unchanged = false; }
}
if (unchanged) {
  console.log('Snapshot invariato: nessuna riscrittura (nessun deploy necessario).');
  process.exit(0);
}
fs.writeFileSync(outPath, JSON.stringify(snapshot), 'utf8');
const mb = (fs.statSync(outPath).size / (1024 * 1024)).toFixed(2);
console.log(`✅ Cloud snapshot creato: ${outPath} (${mb} MB)`);
