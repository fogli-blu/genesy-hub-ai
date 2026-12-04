import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { getGiobbyBilancioInventario, updateGiobbyProductPrices } from './connectors/giobby-live.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';

let snapshotCache = null;

function loadSnapshotFallback() {
  if (snapshotCache) return snapshotCache;
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  if (!fs.existsSync(snapPath)) return {};
  try {
    snapshotCache = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    return snapshotCache;
  } catch {
    return {};
  }
}

function parseItNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const s = String(val ?? '').trim();
  if (!s) return 0;
  const normalized = s.includes(',') && !s.includes('.')
    ? s.replace(/\./g, '').replace(',', '.')
    : s.replace(/,/g, '');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : 0;
}

export function parseCsvSemicolon(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return [];
    const sep = lines[0].includes(';') ? ';' : ',';
    const splitLine = (line) => {
      const out = [];
      let cur = '';
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          inQ = !inQ;
        } else if (ch === sep && !inQ) {
          out.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      out.push(cur.trim());
      return out;
    };
    const headers = splitLine(lines[0]).map(h => h.replace(/^"|"$/g, '').trim());
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = splitLine(lines[i]);
      const obj = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = (cols[idx] ?? '').replace(/^"|"$/g, '').trim();
      });
      rows.push(obj);
    }
    return rows;
  } catch {
    return [];
  }
}

export function readConciliazioneGiobbySync(config) {
  const concPath = path.join(config.ANTIGRAVITY_ROOT, 'Conciliazione prodotti', 'conciliazione_stato.json');
  if (fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      const gSync = conc?.giobbySync || {};
      return Object.entries(gSync)
        .filter(([, val]) => val && typeof val === 'object')
        .map(([key, val]) => {
          const sepIdx = key.indexOf('|');
          const code = (sepIdx >= 0 ? key.slice(0, sepIdx) : '').trim();
          const desc = (sepIdx >= 0 ? key.slice(sepIdx + 1) : key).trim();
          return {
            code,
            desc,
            purchasePrice: Number(val.purchasePrice) || 0,
            salesPrice: Number(val.salesPrice) || 0,
            defaultStorage: val.defaultStorage || '',
            syncedAt: val.syncedAt || null,
            basicCode: val.basicCode || ''
          };
        });
    } catch {}
  }
  const snap = loadSnapshotFallback();
  return Array.isArray(snap.conciliazione_giobby_sync) ? snap.conciliazione_giobby_sync : [];
}

export function readFogliBluData(config) {
  const giacPath = path.join(config.ANTIGRAVITY_ROOT, 'Fogli blu', 'Giacenze_Corrette_MPR.csv');
  const scostPath = path.join(config.ANTIGRAVITY_ROOT, 'Fogli blu', 'anteprima_scostamenti_giobby.csv');
  const snap = loadSnapshotFallback();

  const giacenze = fs.existsSync(giacPath)
    ? parseCsvSemicolon(giacPath)
    : (Array.isArray(snap.fogli_blu_giacenze) ? snap.fogli_blu_giacenze : []);

  const scostamenti = fs.existsSync(scostPath)
    ? parseCsvSemicolon(scostPath)
    : (Array.isArray(snap.fogli_blu_scostamenti) ? snap.fogli_blu_scostamenti : []);

  return { giacenze, scostamenti };
}

function normCode(c) {
  return String(c || '').toLowerCase().trim();
}

export async function getMagazzinoListiniOverview(
  { q = '', filter = 'all', category = '', supplier = '', storage = 'G26,CCIW', limit = 500 } = {},
  user = {},
  config = {}
) {
  const targetStorage = String(storage || 'G26,CCIW').toUpperCase().trim();
  const inv = await getGiobbyBilancioInventario({ storage: targetStorage, sede: 'romagna', limit: 5000 }, user, config);
  if (!inv.ok) return inv;

  const concItems = readConciliazioneGiobbySync(config);
  const { giacenze: fogliGiac, scostamenti: fogliScost } = readFogliBluData(config);
  const store = readPillarStore(config);
  const storeOverrides = store.conciliazione_prezzi || {};

  const concByCode = new Map();
  for (const it of concItems) {
    const k = normCode(it.code);
    if (k && !concByCode.has(k)) concByCode.set(k, it);
  }
  for (const [k, ov] of Object.entries(storeOverrides)) {
    if (!ov || typeof ov !== 'object') continue;
    concByCode.set(normCode(k), {
      code: ov.codice || k,
      desc: ov.descrizione || '',
      purchasePrice: Number(ov.purchasePrice) || 0,
      salesPrice: Number(ov.salesPrice) || 0,
      syncedAt: ov.updatedAt || null,
      note: ov.note || ''
    });
  }

  const mprByCode = new Map();
  for (const row of fogliGiac) {
    const k = normCode(row['Codice Articolo']);
    if (!k) continue;
    mprByCode.set(k, {
      giacenza_mpr: parseItNumber(row['Giacenza MPR (Corretta)']),
      giacenza_totale: parseItNumber(row['Giacenza Totale']),
      stato: row['Stato Allineamento'] || ''
    });
  }

  const scostByCode = new Map();
  for (const row of fogliScost) {
    const k = normCode(row['SKU']);
    if (!k) continue;
    scostByCode.set(k, {
      giacenza_teorica: parseItNumber(row['Giacenza Teorica Inventario']),
      giacenza_giobby: parseItNumber(row['Giacenza Live Giobby']),
      scostamento: parseItNumber(row['Scostamento (Teorica - Giobby)']),
      note: row['Note'] || ''
    });
  }

  // Aggrega eventuali righe Giobby dello stesso codice su più magazzini (G26/MB)
  const mergedMap = new Map();
  for (const it of (inv.items || [])) {
    const code = String(it.codice || '').trim();
    const k = normCode(code) || normCode(it.descrizione);
    if (!k) continue;
    if (!mergedMap.has(k)) {
      mergedMap.set(k, {
        codice: code,
        descrizione: it.descrizione || '',
        categoria: it.categoria || '',
        fornitore: it.fornitore || '',
        um: it.um || '',
        magazzini: new Set([it.magazzino_cod].filter(Boolean)),
        giacenza_giobby: Number(it.giacenza) || 0,
        prezzo_giobby: Number(it.prezzo_unitario) || 0,
        prezzo_vendita_giobby: Number(it.prezzo_vendita) || 0,
        fonte_prezzo_giobby: it.fonte_prezzo || ''
      });
    } else {
      const existing = mergedMap.get(k);
      existing.giacenza_giobby += Number(it.giacenza) || 0;
      if (it.magazzino_cod) existing.magazzini.add(it.magazzino_cod);
      if (existing.prezzo_giobby <= 0 && Number(it.prezzo_unitario) > 0) {
        existing.prezzo_giobby = Number(it.prezzo_unitario);
        existing.fonte_prezzo_giobby = it.fonte_prezzo || existing.fonte_prezzo_giobby;
      }
      if (existing.prezzo_vendita_giobby <= 0 && Number(it.prezzo_vendita) > 0) {
        existing.prezzo_vendita_giobby = Number(it.prezzo_vendita);
      }
    }
  }

  const allRows = [];
  for (const [k, base] of mergedMap.entries()) {
    const conc = concByCode.get(k) || null;
    const mpr = mprByCode.get(k) || null;
    const scost = scostByCode.get(k) || null;

    const prezzoGiobby = Number(base.prezzo_giobby) || 0;
    const prezzoConc = conc ? (Number(conc.purchasePrice) || 0) : 0;
    const diffPrezzo = (prezzoConc > 0 && prezzoGiobby > 0) ? (prezzoConc - prezzoGiobby) : 0;
    const diffPrezzoPct = (prezzoConc > 0 && prezzoGiobby > 0)
      ? ((prezzoConc - prezzoGiobby) / prezzoGiobby) * 100
      : 0;

    let statoPrezzo = 'SOLO_GIOBBY';
    if (prezzoGiobby <= 0 && prezzoConc <= 0) {
      statoPrezzo = 'SENZA_PREZZO';
    } else if (prezzoConc > 0 && (prezzoGiobby <= 0 || Math.abs(diffPrezzoPct) >= 1)) {
      statoPrezzo = 'DA_AGGIORNARE';
    } else if (prezzoConc > 0) {
      statoPrezzo = 'ALLINEATO';
    }

    const giacGiobby = Math.round(base.giacenza_giobby * 100) / 100;
    const giacMpr = mpr ? mpr.giacenza_mpr : null;
    const scostGiac = scost ? scost.scostamento : (giacMpr !== null ? Math.round((giacMpr - giacGiobby) * 100) / 100 : 0);
    const prezzoRif = prezzoConc > 0 ? prezzoConc : prezzoGiobby;
    const valoreStimato = Math.round(Math.max(0, giacGiobby) * prezzoRif * 100) / 100;

    allRows.push({
      codice: base.codice,
      descrizione: base.descrizione,
      categoria: base.categoria,
      fornitore: base.fornitore,
      um: base.um,
      magazzini: Array.from(base.magazzini).join(', '),
      giacenza_giobby: giacGiobby,
      giacenza_mpr: giacMpr,
      scostamento_giacenza: scostGiac,
      scostamento_note: scost?.note || mpr?.stato || '',
      prezzo_giobby: Math.round(prezzoGiobby * 1000) / 1000,
      prezzo_conciliato: Math.round(prezzoConc * 1000) / 1000,
      prezzo_vendita: Math.round((conc?.salesPrice || base.prezzo_vendita_giobby || 0) * 100) / 100,
      diff_prezzo: Math.round(diffPrezzo * 100) / 100,
      diff_prezzo_pct: Math.round(diffPrezzoPct * 10) / 10,
      stato_prezzo: statoPrezzo,
      fonte_prezzo_giobby: base.fonte_prezzo_giobby,
      conc_synced_at: conc?.syncedAt || null,
      valore_stimato: valoreStimato
    });
  }

  const summary = {
    totale_prodotti: allRows.length,
    con_giacenza: allRows.filter(r => r.giacenza_giobby > 0).length,
    da_aggiornare_prezzo: allRows.filter(r => r.stato_prezzo === 'DA_AGGIORNARE').length,
    allineati: allRows.filter(r => r.stato_prezzo === 'ALLINEATO').length,
    senza_prezzo: allRows.filter(r => r.stato_prezzo === 'SENZA_PREZZO').length,
    scostamenti_giacenza: allRows.filter(r => Math.abs(r.scostamento_giacenza) > 0.01).length,
    valore_totale_eur: Math.round(allRows.reduce((s, r) => s + r.valore_stimato, 0) * 100) / 100
  };

  const categories = Array.from(new Set(allRows.map(r => String(r.categoria || '').trim()).filter(x => x && x !== '-'))).sort((a, b) => a.localeCompare(b));
  const suppliers = Array.from(new Set(allRows.map(r => String(r.fornitore || '').trim()).filter(x => x && x !== '-'))).sort((a, b) => a.localeCompare(b));

  const catFilter = String(category || '').toLowerCase().trim();
  const supFilter = String(supplier || '').toLowerCase().trim();
  const terms = String(q || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  let filtered = allRows.filter(r => {
    if (catFilter && String(r.categoria || '').toLowerCase().trim() !== catFilter) return false;
    if (supFilter && String(r.fornitore || '').toLowerCase().trim() !== supFilter) return false;
    if (terms.length > 0) {
      const hay = `${r.codice} ${r.descrizione} ${r.categoria} ${r.fornitore} ${r.magazzini}`.toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    if (filter === 'da_aggiornare') return r.stato_prezzo === 'DA_AGGIORNARE';
    if (filter === 'allineati') return r.stato_prezzo === 'ALLINEATO';
    if (filter === 'senza_prezzo') return r.stato_prezzo === 'SENZA_PREZZO';
    if (filter === 'con_giacenza') return r.giacenza_giobby > 0;
    if (filter === 'scostamento_giacenza') return Math.abs(r.scostamento_giacenza) > 0.01;
    return true;
  });

  // Ordina: prima quelli da aggiornare, poi con giacenza/valore
  const rank = { DA_AGGIORNARE: 0, ALLINEATO: 1, SOLO_GIOBBY: 2, SENZA_PREZZO: 3 };
  filtered.sort((a, b) =>
    (rank[a.stato_prezzo] ?? 9) - (rank[b.stato_prezzo] ?? 9) ||
    b.valore_stimato - a.valore_stimato ||
    b.giacenza_giobby - a.giacenza_giobby
  );

  const max = Math.min(Math.max(Number(limit) || 250, 1), 5000);
  return {
    ok: true,
    summary,
    categories,
    suppliers,
    total_filtered: filtered.length,
    items: filtered.slice(0, max)
  };
}

function getSharedSupabaseConfig(config = {}) {
  let supaUrl = (config.FOGLIBLU_SUPABASE_URL || config.SUPABASE_URL || '').trim();
  let supaKey = (config.FOGLIBLU_SUPABASE_KEY || config.SUPABASE_KEY || '').trim();

  if (!supaKey && config.ANTIGRAVITY_ROOT) {
    try {
      const envPath = path.join(config.ANTIGRAVITY_ROOT, 'Fogli blu', '.env');
      if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq <= 0) continue;
          const k = trimmed.slice(0, eq).trim();
          const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (k === 'SUPABASE_URL' && !supaUrl) supaUrl = v;
          if (k === 'SUPABASE_KEY' && !supaKey) supaKey = v;
        }
      }
    } catch {}
  }

  return {
    url: (supaUrl || 'https://joqzlsmrznitrgooirgo.supabase.co').replace(/\/+$/, ''),
    key: supaKey
  };
}

/**
 * Pubblica il Listino Unico (prezzi conciliati Hub AI + Conciliazione Prodotti)
 * su Supabase (app_config -> hub_reconciled_prices) preservando eventuali prezzi FTV.
 */
export async function publishListinoUnicoToSupabase(config = {}, { includeFullCatalog = true } = {}) {
  const { url, key } = getSharedSupabaseConfig(config);
  if (!key) {
    return { ok: false, error: 'SUPABASE_KEY non configurata per il Listino Unico.' };
  }

  let existingPayload = {};
  const items = {};
  try {
    const getRes = await fetch(`${url}/rest/v1/app_config?key=eq.hub_reconciled_prices&select=value`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(6000)
    });
    if (getRes.ok) {
      const rows = await getRes.json();
      existingPayload = rows?.[0]?.value || {};
      if (existingPayload?.items && typeof existingPayload.items === 'object') {
        Object.assign(items, existingPayload.items);
      }
    }
  } catch {}

  const concItems = readConciliazioneGiobbySync(config);
  for (const it of concItems) {
    const k = normCode(it.code);
    if (!k) continue;
    items[k] = {
      codice: it.code,
      descrizione: it.desc || items[k]?.descrizione || '',
      purchasePrice: Number(it.purchasePrice) || 0,
      salesPrice: Number(it.salesPrice) || 0,
      reconciled: true,
      source: 'conciliazione',
      syncedAt: it.syncedAt || items[k]?.syncedAt || null
    };
  }

  const store = readPillarStore(config);
  for (const [kRaw, v] of Object.entries(store.conciliazione_prezzi || {})) {
    if (!v || typeof v !== 'object') continue;
    const code = String(v.codice || kRaw).trim();
    const k = normCode(code);
    if (!k) continue;
    items[k] = {
      codice: code,
      descrizione: v.descrizione || items[k]?.descrizione || '',
      purchasePrice: Number(v.purchasePrice) || items[k]?.purchasePrice || 0,
      salesPrice: Number(v.salesPrice) || items[k]?.salesPrice || 0,
      reconciled: true,
      source: 'hub_ai',
      syncedAt: v.updatedAt || items[k]?.syncedAt || new Date().toISOString()
    };
  }

  if (includeFullCatalog) {
    try {
      const ov = await getMagazzinoListiniOverview({ storage: 'G26,CCIW', limit: 5000 }, { role: 'ADMIN' }, config);
      if (ov?.ok && Array.isArray(ov.items)) {
        for (const r of ov.items) {
          const k = normCode(r.codice);
          if (!k || items[k]?.reconciled) continue;
          const buy = Number(r.prezzo_giobby) || 0;
          const sell = Number(r.prezzo_vendita) || 0;
          if (buy <= 0 && sell <= 0) continue;
          items[k] = {
            codice: r.codice,
            descrizione: r.descrizione || items[k]?.descrizione || '',
            purchasePrice: buy > 0 ? buy : (items[k]?.purchasePrice || 0),
            salesPrice: sell > 0 ? sell : (items[k]?.salesPrice || 0),
            reconciled: false,
            source: r.fonte_prezzo_giobby || 'hub_ai_g26_cciw',
            syncedAt: new Date().toISOString()
          };
        }
      }
    } catch {}
  }

  const payload = {
    ...existingPayload,
    updatedAt: new Date().toISOString(),
    count: Object.keys(items).length,
    items
  };

  const postRes = await fetch(`${url}/rest/v1/app_config?on_conflict=key`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    },
    body: JSON.stringify({ key: 'hub_reconciled_prices', value: payload }),
    signal: AbortSignal.timeout(10000)
  });

  if (!postRes.ok) {
    const errText = await postRes.text().catch(() => '');
    return { ok: false, error: `Errore pubblicazione Supabase (${postRes.status}): ${errText}` };
  }

  return { ok: true, count: payload.count, updatedAt: payload.updatedAt };
}

export async function saveConciliazionePrezzo(
  { codice = '', descrizione = '', purchase_price = 0, sales_price = 0, note = '', sync_giobby = false } = {},
  user = {},
  config = {}
) {
  const code = String(codice || '').trim();
  const desc = String(descrizione || '').trim();
  const k = normCode(code) || normCode(desc);
  if (!k) return { ok: false, error: 'Codice o descrizione prodotto mancante.' };

  const pBuy = Number(purchase_price);
  const pSell = Number(sales_price);
  if (!Number.isFinite(pBuy) || pBuy < 0) {
    return { ok: false, error: 'Prezzo di acquisto non valido.' };
  }

  const now = new Date().toISOString();
  const store = readPillarStore(config);
  if (!store.conciliazione_prezzi || typeof store.conciliazione_prezzi !== 'object') {
    store.conciliazione_prezzi = {};
  }
  store.conciliazione_prezzi[k] = {
    codice: code,
    descrizione: desc,
    purchasePrice: Math.round(pBuy * 1000) / 1000,
    salesPrice: Number.isFinite(pSell) && pSell > 0 ? Math.round(pSell * 100) / 100 : 0,
    note: String(note || '').trim(),
    updatedBy: user.user || user.role || 'Admin',
    updatedAt: now
  };
  writePillarStore(store);

  // Se presente in locale, allinea anche Conciliazione prodotti/conciliazione_stato.json
  const concPath = path.join(config.ANTIGRAVITY_ROOT || '', 'Conciliazione prodotti', 'conciliazione_stato.json');
  if (concPath && fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      if (!conc.giobbySync || typeof conc.giobbySync !== 'object') conc.giobbySync = {};
      const key = `${code}|${desc}`;
      const existing = conc.giobbySync[key] || {};
      conc.giobbySync[key] = {
        ...existing,
        purchasePrice: Math.round(pBuy * 1000) / 1000,
        salesPrice: Number.isFinite(pSell) && pSell > 0 ? Math.round(pSell * 100) / 100 : (existing.salesPrice || 0),
        syncedAt: now
      };
      conc.updatedAt = now;
      fs.writeFileSync(concPath, JSON.stringify(conc, null, 2), 'utf8');
    } catch {}
  }

  let cloudSynced = false;
  try {
    const cloudRes = await publishListinoUnicoToSupabase(config, { includeFullCatalog: false });
    cloudSynced = !!cloudRes.ok;
  } catch {}

  let giobbyResult = null;
  if (sync_giobby && code) {
    try {
      giobbyResult = await updateGiobbyProductPrices(code, pBuy, pSell, config, 'romagna');
    } catch (err) {
      giobbyResult = { ok: false, error: err.message };
    }
  }

  return { ok: true, item: store.conciliazione_prezzi[k], cloudSynced, giobbyResult };
}

/**
 * Applica i prezzi conciliati di Hub AI direttamente su Giobby (PUT /products/product).
 */
export async function syncListinoToGiobby(
  { codice = '', onlyDaAggiornare = true } = {},
  user = {},
  config = {}
) {
  if (codice) {
    const store = readPillarStore(config);
    const k = normCode(codice);
    const ov = store.conciliazione_prezzi?.[k] || null;
    const conc = readConciliazioneGiobbySync(config).find(x => normCode(x.code) === k) || null;
    const buy = Number(ov?.purchasePrice ?? conc?.purchasePrice ?? 0);
    const sell = Number(ov?.salesPrice ?? conc?.salesPrice ?? 0);
    if (buy <= 0 && sell <= 0) {
      return { ok: false, error: `Nessun prezzo conciliato trovato per "${codice}".` };
    }
    const res = await updateGiobbyProductPrices(codice, buy, sell, config, 'romagna');
    return { ok: true, total: 1, updated: 1, failed: 0, results: [res] };
  }

  const overview = await getMagazzinoListiniOverview({ limit: 1000 }, user, config);
  if (!overview.ok) return overview;

  const targets = (overview.items || []).filter(r => {
    if (!(Number(r.prezzo_conciliato) > 0)) return false;
    return onlyDaAggiornare ? r.stato_prezzo === 'DA_AGGIORNARE' : true;
  });

  let updated = 0;
  let failed = 0;
  const errors = [];
  for (const row of targets) {
    try {
      await updateGiobbyProductPrices(row.codice, row.prezzo_conciliato, row.prezzo_vendita, config, 'romagna');
      updated++;
    } catch (err) {
      failed++;
      errors.push({ codice: row.codice, error: err.message });
    }
  }

  return {
    ok: true,
    total: targets.length,
    updated,
    failed,
    errors: errors.slice(0, 20)
  };
}
