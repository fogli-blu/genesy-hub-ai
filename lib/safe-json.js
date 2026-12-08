import fs from 'node:fs';
import path from 'node:path';

/** Scrittura atomica (tmp + rename) con backup .bak dell'ultima versione valida. */
export function writeJsonAtomic(filePath, data, { pretty = true } = {}) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(data, null, pretty ? 2 : 0);
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, json, 'utf8');
  if (fs.existsSync(filePath)) {
    try { fs.copyFileSync(filePath, `${filePath}.bak`); } catch { /* backup best-effort */ }
  }
  fs.renameSync(tmp, filePath);
  invalidateJsonCache(filePath);
  dailySnapshot(filePath);
}

/**
 * Legge un JSON. Se corrotto: prova il .bak e lo ripristina; altrimenti mette da parte
 * il file corrotto (.corrupt-<ts>) e lancia un errore (mai fallback silenzioso a vuoto).
 */
export function readJsonRecover(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    const bak = `${filePath}.bak`;
    if (fs.existsSync(bak)) {
      try {
        const data = JSON.parse(fs.readFileSync(bak, 'utf8').replace(/^\uFEFF/, ''));
        try { fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`); } catch {}
        fs.copyFileSync(bak, filePath);
        console.warn(`[store] ${path.basename(filePath)} corrotto: ripristinato da backup.`);
        return data;
      } catch { /* backup non valido */ }
    }
    try { fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`); } catch {}
    throw new Error(`File dati corrotto e nessun backup valido: ${path.basename(filePath)} (${err.message})`);
  }
}


/** Una copia al giorno in data/backups/<nome>.<YYYY-MM-DD>.json, ultimi 14 giorni. */
function dailySnapshot(filePath, keep = 14) {
  try {
    const dir = path.join(path.dirname(filePath), 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(filePath, '.json');
    const day = new Date().toISOString().slice(0, 10);
    const snap = path.join(dir, base + '.' + day + '.json');
    if (!fs.existsSync(snap)) fs.copyFileSync(filePath, snap);
    const old = fs.readdirSync(dir).filter(n => n.startsWith(base + '.') && n.endsWith('.json')).sort();
    for (const n of old.slice(0, Math.max(0, old.length - keep))) fs.unlinkSync(path.join(dir, n));
  } catch { /* best-effort */ }
}



const _jsonCache = new Map();
const _giobbySliceCache = new Map();

function normPathKey(filePath) {
  return path.resolve(String(filePath || ''));
}

export function invalidateJsonCache(filePath) {
  if (!filePath) {
    _jsonCache.clear();
    _giobbySliceCache.clear();
    return;
  }
  const k = normPathKey(filePath);
  _jsonCache.delete(k);
  _giobbySliceCache.delete(k);
}

/**
 * Legge un JSON di sola lettura mantenendo l'ultimo parse in memoria; rilegge solo se
 * mtime/dimensione cambiano. NON modificare l'oggetto restituito (e' condiviso).
 */
export function readJsonCached(filePath) {
  const k = normPathKey(filePath);
  const st = fs.statSync(k);
  const hit = _jsonCache.get(k);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  const data = JSON.parse(fs.readFileSync(k, 'utf8').replace(/^\uFEFF/, ''));
  _jsonCache.set(k, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

/**
 * Legge giobby_live_cache.json estraendo e trattenendo in RAM solo gli header dei documenti
 * (senza gli array rows/documentRows da ~15 MB) e l'inventario (~166 KB).
 */
export function readGiobbyLiveSliceCached(filePath) {
  const k = normPathKey(filePath);
  const st = fs.statSync(k);
  const hit = _giobbySliceCache.get(k);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  const raw = JSON.parse(fs.readFileSync(k, 'utf8').replace(/^\uFEFF/, '')) || {};
  const slimLists = {};
  for (const [listKey, listVal] of Object.entries(raw.lists || {})) {
    if (!listKey.endsWith(':FTA') && !listKey.endsWith(':FTV') && !listKey.endsWith(':DDT') && !listKey.endsWith(':OC')) continue;
    const items = Array.isArray(listVal?.items) ? listVal.items : [];
    slimLists[listKey] = {
      ts: listVal?.ts || 0,
      items: items.map(it => it && typeof it === 'object' ? {
        id: it.id,
        idDocumentType: it.idDocumentType,
        docTypeDescShort: it.docTypeDescShort,
        docNumber: it.docNumber,
        number: it.number,
        docDate: it.docDate,
        date: it.date,
        docStatus: it.docStatus,
        contactName: it.contactName,
        supplierName: it.supplierName,
        companyName: it.companyName,
        reference: it.reference,
        note: it.note,
        internalNote: it.internalNote,
        taxableAmount: it.taxableAmount,
        netAmount: it.netAmount,
        totalAmount: it.totalAmount,
        total: it.total
      } : it)
    };
  }
  const data = { updatedAt: raw.updatedAt || null, lists: slimLists, inventory: raw.inventory || {} };
  _giobbySliceCache.set(k, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}