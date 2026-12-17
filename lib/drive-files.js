import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonCached } from './safe-json.js';

export const DRIVE_CLIENT_FOLDER_ID = '1TEGZvM505eECNn1Z2r6T_y7ycBkqscs5';

let cachedBaseDir = null;
let cachedBaseDirTs = 0;
const BASE_DIR_CACHE_TTL_MS = 60_000;

function isExistingDir(dirPath) {
  if (!dirPath) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function resetDriveBaseDirCache() {
  cachedBaseDir = null;
  cachedBaseDirTs = 0;
}

function buildCandidateBases(idxBase = '', config = {}) {
  const candidates = [];
  const add = (p) => {
    if (p && typeof p === 'string') {
      const resolved = path.resolve(p);
      if (!candidates.includes(resolved)) candidates.push(resolved);
    }
  };

  const normalizedIdx = String(idxBase || '').replace(/\\/g, '/');
  const tailMatch = normalizedIdx.match(/^[A-Za-z]:\/(.+)$/);
  const idxTail = tailMatch ? tailMatch[1] : '';
  const commonTails = [
    idxTail,
    `.shortcut-targets-by-id/${DRIVE_CLIENT_FOLDER_ID}/Parquet Romagna Srl/_Client`,
    `Il mio Drive/.shortcut-targets-by-id/${DRIVE_CLIENT_FOLDER_ID}/Parquet Romagna Srl/_Client`,
    `My Drive/.shortcut-targets-by-id/${DRIVE_CLIENT_FOLDER_ID}/Parquet Romagna Srl/_Client`,
    'Parquet Romagna Srl/_Client',
    'Il mio Drive/Parquet Romagna Srl/_Client',
    'Drive condivisi/Parquet Romagna Srl/_Client',
    'Shared drives/Parquet Romagna Srl/_Client'
  ].filter(Boolean);

  const addConfiguredDriveBase = (rawVal) => {
    const val = String(rawVal || '').trim();
    if (!val) return;
    const letterOnly = val.match(/^([A-Za-z]):?[\\/]?$/);
    if (letterOnly) {
      const driveRoot = `${letterOnly[1].toUpperCase()}:\\`;
      for (const tail of commonTails) {
        add(path.join(driveRoot, tail));
      }
      add(driveRoot);
      return;
    }
    const withoutYear = val.replace(/[\\/]+(2024|2025|2026)[\\/]*$/, '');
    if (withoutYear && withoutYear !== val) {
      add(withoutYear);
    }
    add(val);
  };

  addConfiguredDriveBase(config.DRIVE_CLIENT_BASE);
  addConfiguredDriveBase(process.env.DRIVE_CLIENT_BASE);
  if (idxBase) add(idxBase);

  // Risale da ANTIGRAVITY_ROOT (es. H:\Il mio Drive\drive\Antigravity -> H:\Il mio Drive -> H:\)
  if (config.ANTIGRAVITY_ROOT) {
    let cur = path.resolve(config.ANTIGRAVITY_ROOT);
    for (let i = 0; i < 5; i++) {
      for (const tail of commonTails) {
        add(path.join(cur, tail));
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  // Cartelle Drive tipiche nella home utente (Windows/macOS/Linux)
  const home = os.homedir();
  for (const sub of ['Il mio Drive', 'Google Drive', 'My Drive', 'Drive']) {
    for (const tail of commonTails) {
      add(path.join(home, sub, tail));
    }
  }

  // Su Windows, controlla tutte le lettere di unità C..Z (es. G:\, H:\, I:\, ...)
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const driveRoot = `${String.fromCharCode(code)}:\\`;
      for (const tail of commonTails) {
        add(path.join(driveRoot, tail));
      }
    }
  }

  return candidates;
}

/**
 * Risolve dinamicamente la cartella locale `_Client` di Google Drive su qualsiasi PC,
 * indipendentemente dalla lettera di unità (G:\, H:\, D:\, ...) o dal percorso utente.
 */
export function resolveDriveClientBaseDir(idxBase = '', config = {}) {
  const now = Date.now();
  if (cachedBaseDir && (now - cachedBaseDirTs) < BASE_DIR_CACHE_TTL_MS && isExistingDir(cachedBaseDir)) {
    return cachedBaseDir;
  }

  const candidates = buildCandidateBases(idxBase, config);
  for (const dir of candidates) {
    if (isExistingDir(dir)) {
      cachedBaseDir = dir;
      cachedBaseDirTs = now;
      return dir;
    }
  }

  cachedBaseDir = null;
  cachedBaseDirTs = now;
  return null;
}

export function getDriveClientBaseStatus(config = {}) {
  const configuredBase = String(config.DRIVE_CLIENT_BASE || process.env.DRIVE_CLIENT_BASE || '').trim();
  const resolvedBase = resolveDriveClientBaseDir('', config);
  return {
    configuredBase,
    resolvedBase: resolvedBase || '',
    available: Boolean(resolvedBase)
  };
}

/**
 * Risolve e valida il percorso completo di un documento cliente su Drive.
 */
export function resolveDriveClientFile({ year, folder, name }, idxPath, config = {}) {
  const y = String(year || '').trim();
  const f = String(folder || '').trim();
  const n = String(name || '').trim();

  if (!/^(2024|2025|2026)$/.test(y) || !f || !n) {
    return { ok: false, status: 400, code: 'INVALID_PARAMS', error: 'Parametri file Drive non validi.' };
  }
  if (!fs.existsSync(idxPath)) {
    return { ok: false, status: 404, code: 'INDEX_NOT_FOUND', error: 'Indice Drive non trovato.' };
  }

  let idx = {};
  try {
    idx = readJsonCached(idxPath) || {};
  } catch {
    return { ok: false, status: 500, code: 'INDEX_INVALID', error: 'Indice Drive non leggibile.' };
  }

  const baseDir = resolveDriveClientBaseDir(idx.base || '', config);
  if (!baseDir) {
    return {
      ok: false,
      status: 404,
      code: 'DRIVE_UNAVAILABLE',
      error: 'Cartella Drive non accessibile su questo server. Collega la cartella Drive locale del tuo PC o usa il bridge locale.',
      drive_folder_id: DRIVE_CLIENT_FOLDER_ID
    };
  }

  const targetPath = path.resolve(baseDir, y, f, n);
  const basePrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!targetPath.startsWith(basePrefix) || !fs.existsSync(targetPath)) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: 'File non trovato su Drive.',
      drive_folder_id: DRIVE_CLIENT_FOLDER_ID
    };
  }

  const ext = path.extname(targetPath).toLowerCase();
  const mime = ext === '.pdf' ? 'application/pdf' : (ext === '.xml' ? 'application/xml' : 'application/octet-stream');

  return {
    ok: true,
    targetPath,
    mime,
    filename: path.basename(targetPath),
    baseDir
  };
}
