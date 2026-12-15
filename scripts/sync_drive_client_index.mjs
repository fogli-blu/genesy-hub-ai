import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, loadConfig } from '../lib/env.js';
import { resolveDriveClientBaseDir } from '../lib/drive-files.js';

const YEARS = ['2024', '2025', '2026', '2027'];
const ALLOWED_EXTS = new Set(['.pdf', '.xml', '.p7m', '.jpg', '.jpeg', '.png']);

const cfg = loadConfig();
const outPath = path.join(APP_ROOT, 'data', 'drive_client_invoices_index.json');
let prevBase = '';
if (fs.existsSync(outPath)) {
  try {
    prevBase = JSON.parse(fs.readFileSync(outPath, 'utf8')).base || '';
  } catch {}
}

const baseDir = resolveDriveClientBaseDir(prevBase, cfg);
if (!baseDir) {
  console.error('❌ Cartella Drive _Client non trovata su questo PC.');
  process.exit(1);
}

const entries = [];
let totalFiles = 0;

for (const year of YEARS) {
  const yearDir = path.join(baseDir, year);
  if (!fs.existsSync(yearDir)) continue;
  let folders = [];
  try {
    folders = fs.readdirSync(yearDir, { withFileTypes: true }).filter(d => d.isDirectory());
  } catch {
    continue;
  }
  for (const dirent of folders) {
    const folderDir = path.join(yearDir, dirent.name);
    let files = [];
    try {
      files = fs.readdirSync(folderDir, { withFileTypes: true })
        .filter(f => f.isFile() && ALLOWED_EXTS.has(path.extname(f.name).toLowerCase()))
        .map(f => f.name)
        .sort((a, b) => a.localeCompare(b, 'it'));
    } catch {
      files = [];
    }
    if (files.length > 0) {
      entries.push({ year, folder: dirent.name, files });
      totalFiles += files.length;
    }
  }
}

const payload = {
  updatedAt: new Date().toISOString(),
  base: baseDir,
  entries
};

fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
console.log(`✅ Indice Drive _Client aggiornato: ${entries.length} cartelle, ${totalFiles} file (${baseDir})`);
