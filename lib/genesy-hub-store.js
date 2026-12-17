import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_ROOT, loadConfig } from './env.js';
import { writeJsonAtomic, readJsonRecover } from './safe-json.js';
import {
  isHubSupabaseConfigured,
  fetchHubAssociationsFromDb,
  saveHubAssociationToDb,
  revokeHubAssociationInDb
} from './supabase-hub-assoc.js';
import {
  fetchStoricoAiFromDb,
  upsertStoricoAiToDb,
  fetchHubStateSectionsFromDb,
  saveHubStateSectionToDb
} from './supabase-hub-state.js';

const DATA_DIR = path.join(APP_ROOT, 'data');
const STORE_PATH = path.join(DATA_DIR, 'genesy_hub_store.json');

const DEFAULT_STORE = {
  listini_posa: {
    interno: {
      nome: 'Personale Interno',
      tariffa_oraria: 28,
      tariffe_mq: {
        FLOTTANTE: 12,
        INCOLLATA: 16,
        SPINA_PESCE: 24,
        DECKING: 22,
        BATTISCOPA: 4,
        SCALE: 35
      }
    },
    artigiani: [
      {
        id: 'art-01',
        nome: 'Marco Rossi (Rossi Infissi & Posa Parquet)',
        tariffa_oraria: 38,
        tariffe_mq: {
          FLOTTANTE: 16,
          INCOLLATA: 22,
          SPINA_PESCE: 32,
          DECKING: 28,
          BATTISCOPA: 6,
          SCALE: 45
        }
      }
    ]
  },
  rapportini_posa: [],
  scadenze_sicurezza: [],
  ddt_price_overrides: {},
  manual_economic_entries: {},
  commesse_accorpamenti: {},
  excluded_docs: {},
  storico_ai: [],
  inventario_rettifiche: {},
  inventario_no_auto_archive: {},
  bilancio_overrides: {},
  bilancio_anticipi_fornitori: [],
  rimanenze_commesse_ai: [],
  regia_excluded_ofs: [],
  regia_lavorazioni: [],
  regia_pose_overrides: {},
  regia_work_overrides: {},
  regia_mat_overrides: {},
  regia_included_commesse: [],
  ddt_product_aliases: {},
  rimanenze_resi_archivio: [],
  hub_doc_associations: [],
  commessa_suppliers: {},
  warehouse_material_links: {},
  verifiche_magazzino_fisico: { sessions: [], overrides: {} }
};

export function readPillarStore(config = {}) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    const initial = structuredClone(DEFAULT_STORE);
    // Sincronizza eventuali artigiani da Gestione Cantieri al primo avvio
    try {
      const cantPath = path.join(config.ANTIGRAVITY_ROOT || path.resolve(APP_ROOT, '..'), 'Gestione cantieri', 'backend', 'cantieritech_data.json');
      if (fs.existsSync(cantPath)) {
        const g = JSON.parse(fs.readFileSync(cantPath, 'utf8'));
        if (Array.isArray(g.artigiani) && g.artigiani.length > 0) {
          initial.listini_posa.artigiani = g.artigiani.map(a => ({
            id: a.id,
            nome: `${a.nome || ''} ${a.cognome || ''}`.trim() + (a.azienda ? ` (${a.azienda})` : ''),
            tariffa_oraria: Number(a.tariffa_oraria) || 35,
            tariffe_mq: {
              FLOTTANTE: 16,
              INCOLLATA: 22,
              SPINA_PESCE: 32,
              DECKING: 28,
              BATTISCOPA: 6,
              SCALE: 45
            }
          }));
        }
      }
    } catch {}
    writeJsonAtomic(STORE_PATH, initial);
    return initial;
  }
  // In caso di file corrotto: ripristino da .bak o errore esplicito (mai reset silenzioso)
  const parsed = readJsonRecover(STORE_PATH);
  const out = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  for (const [k, v] of Object.entries(DEFAULT_STORE)) {
    if (out[k] === undefined) out[k] = structuredClone(v);
  }
  return out;
}

const SYNCED_STORE_SECTIONS = [
  'listini_posa',
  'rapportini_posa',
  'scadenze_sicurezza',
  'ddt_price_overrides',
  'manual_economic_entries',
  'commesse_accorpamenti',
  'excluded_docs',
  'inventario_rettifiche',
  'inventario_no_auto_archive',
  'bilancio_overrides',
  'bilancio_anticipi_fornitori',
  'rimanenze_commesse_ai',
  'regia_excluded_ofs',
  'regia_lavorazioni',
  'regia_pose_overrides',
  'regia_work_overrides',
  'regia_mat_overrides',
  'regia_included_commesse',
  'ddt_product_aliases',
  'rimanenze_resi_archivio',
  'commessa_suppliers',
  'warehouse_material_links',
  'conciliazione_prezzi',
  'verifiche_magazzino_fisico'
];

const _lastSectionJson = new Map();
const _dirtySections = new Set();
let _localWriteSeq = 0;

function isNonEmptySection(val) {
  if (Array.isArray(val)) return val.length > 0;
  if (val && typeof val === 'object') return Object.keys(val).length > 0;
  return Boolean(val);
}

export function writePillarStore(store, config = {}, { skipCloudSync = false } = {}) {
  const effectiveConfig = (config && Object.keys(config).length > 0) ? config : loadConfig();
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  writeJsonAtomic(STORE_PATH, store);

  if (!skipCloudSync) {
    _localWriteSeq += 1;
    if (isHubSupabaseConfigured(effectiveConfig)) {
      for (const sec of SYNCED_STORE_SECTIONS) {
        if (store[sec] === undefined) continue;
        const serialized = JSON.stringify(store[sec]);
        if (_lastSectionJson.get(sec) === serialized && !_dirtySections.has(sec)) continue;
        _dirtySections.add(sec);
        saveHubStateSectionToDb(sec, store[sec], 'hub-ai', effectiveConfig)
          .then(res => {
            if (res?.ok) {
              _lastSectionJson.set(sec, serialized);
              _dirtySections.delete(sec);
            }
          })
          .catch(() => {});
      }
    }
  }
}

export async function hydrateHubStateFromDb(config = {}) {
  const effectiveConfig = (config && Object.keys(config).length > 0) ? config : loadConfig();
  if (!isHubSupabaseConfigured(effectiveConfig)) {
    return { ok: false, skipped: true, reason: 'HUB_SUPABASE non configurato' };
  }

  const startSeq = _localWriteSeq;
  const storRes = await fetchStoricoAiFromDb(effectiveConfig);
  const secRes = await fetchHubStateSectionsFromDb(effectiveConfig);

  // Rilegge sempre da disco dopo gli await di rete per evitare lost-update su scritture locali concorrenti
  const store = readPillarStore(effectiveConfig);
  const hadConcurrentLocalWrite = _localWriteSeq !== startSeq;
  let changed = false;

  // 1. Storico AI (merge riga per riga: non sovrascrive voci archiviate da altri PC)
  if (storRes.ok && Array.isArray(storRes.items)) {
    const byKey = new Map();
    for (const item of storRes.items) {
      const k = String(item?.commessa_key || item?.quote_code || '').toLowerCase().trim();
      if (k) byKey.set(k, item);
    }
    const localOnly = [];
    for (const loc of (Array.isArray(store.storico_ai) ? store.storico_ai : [])) {
      const k = String(loc?.commessa_key || loc?.quote_code || '').toLowerCase().trim();
      if (k && !byKey.has(k)) {
        byKey.set(k, loc);
        localOnly.push(loc);
      }
    }
    if (localOnly.length > 0) {
      await upsertStoricoAiToDb(localOnly, effectiveConfig).catch(() => {});
    }
    const mergedStorico = Array.from(byKey.values());
    if (JSON.stringify(mergedStorico) !== JSON.stringify(store.storico_ai || [])) {
      store.storico_ai = mergedStorico;
      changed = true;
    }
  }

  // 2. Sezioni generiche di genesy_hub_store.json
  if (secRes.ok && secRes.sections instanceof Map) {
    for (const sec of SYNCED_STORE_SECTIONS) {
      // Se la sezione ha una scrittura locale non ancora confermata su DB (o avvenuta durante l'await), ritenta il push invece di sovrascriverla
      if (_dirtySections.has(sec) || hadConcurrentLocalWrite) {
        if (_dirtySections.has(sec) && store[sec] !== undefined) {
          const localJson = JSON.stringify(store[sec]);
          const pushRes = await saveHubStateSectionToDb(sec, store[sec], 'retry', effectiveConfig).catch(() => ({ ok: false }));
          if (pushRes?.ok) {
            _lastSectionJson.set(sec, localJson);
            _dirtySections.delete(sec);
          }
        }
        continue;
      }
      if (secRes.sections.has(sec)) {
        const remoteVal = secRes.sections.get(sec);
        const remoteJson = JSON.stringify(remoteVal);
        if (remoteJson !== JSON.stringify(store[sec])) {
          store[sec] = remoteVal;
          changed = true;
        }
        _lastSectionJson.set(sec, remoteJson);
      } else if (isNonEmptySection(store[sec])) {
        const localJson = JSON.stringify(store[sec]);
        const pushRes = await saveHubStateSectionToDb(sec, store[sec], 'backfill', effectiveConfig).catch(() => ({ ok: false }));
        if (pushRes?.ok) _lastSectionJson.set(sec, localJson);
      }
    }
  }

  if (changed) {
    writePillarStore(store, effectiveConfig, { skipCloudSync: true });
  }
  return { ok: true, updated: changed, storico_count: (store.storico_ai || []).length };
}

export function calculatePosaCost(payload, store) {
  const tipo = payload.tipo_esecutore === 'artigiano' ? 'artigiano' : 'interno';
  const ore = Number(payload.ore_lavorate) || 0;
  const mq = Number(payload.mq_posati) || 0;
  const lav = String(payload.tipo_lavorazione || '').toUpperCase().trim();

  let listino = store.listini_posa.interno;
  if (tipo === 'artigiano') {
    listino = (store.listini_posa.artigiani || []).find(a => a.id === payload.esecutore_id) ||
      store.listini_posa.artigiani?.[0] ||
      { tariffa_oraria: 38, tariffe_mq: {} };
  }

  // Se sono indicati i mq e esiste una tariffa a mq per la lavorazione, usa il calcolo a mq; altrimenti a ore
  const rateMq = Number(listino.tariffe_mq?.[lav]) || 0;
  if (mq > 0 && rateMq > 0) {
    return {
      costo: Math.round(mq * rateMq * 100) / 100,
      criterio: `${mq} mq × €${rateMq}/mq (${lav})`
    };
  }
  const rateOra = Number(listino.tariffa_oraria) || (tipo === 'interno' ? 28 : 38);
  return {
    costo: Math.round(ore * rateOra * 100) / 100,
    criterio: `${ore} ore × €${rateOra}/ora`
  };
}

export function addRapportino(payload, user, config) {
  const store = readPillarStore(config);
  const calc = calculatePosaCost(payload, store);
  const item = {
    id: `RAP-${crypto.randomUUID().slice(0, 8)}`,
    cantiere_id: String(payload.cantiere_id || ''),
    cantiere_nome: String(payload.cantiere_nome || ''),
    quote_code: String(payload.quote_code || ''),
    data: payload.data || new Date().toISOString().slice(0, 10),
    tipo_esecutore: payload.tipo_esecutore === 'artigiano' ? 'artigiano' : 'interno',
    esecutore_id: String(payload.esecutore_id || (payload.tipo_esecutore === 'artigiano' ? 'art-01' : 'interno')),
    esecutore_nome: String(payload.esecutore_nome || (payload.tipo_esecutore === 'artigiano' ? 'Artigiano' : 'Squadra Interna')),
    tipo_lavorazione: String(payload.tipo_lavorazione || 'ORE'),
    ore_lavorate: Number(payload.ore_lavorate) || 0,
    mq_posati: Number(payload.mq_posati) || 0,
    costo_calcolato: payload.costo_manuale !== undefined && payload.costo_manuale !== '' ? Number(payload.costo_manuale) : calc.costo,
    criterio_calcolo: calc.criterio,
    note: String(payload.note || ''),
    created_by: user?.user || 'ADMIN',
    created_at: new Date().toISOString()
  };
  store.rapportini_posa.unshift(item);
  writePillarStore(store);
  return item;
}

export function deleteRapportino(id, config) {
  const store = readPillarStore(config);
  const before = store.rapportini_posa.length;
  store.rapportini_posa = store.rapportini_posa.filter(r => r.id !== id);
  writePillarStore(store);
  return store.rapportini_posa.length < before;
}

export function addScadenza(payload, user, config) {
  const store = readPillarStore(config);
  const item = {
    id: `SCAD-${crypto.randomUUID().slice(0, 8)}`,
    tipo: String(payload.tipo || 'DURC'),
    soggetto: String(payload.soggetto || ''),
    cantiere_nome: String(payload.cantiere_nome || ''),
    data_scadenza: String(payload.data_scadenza || ''),
    note: String(payload.note || ''),
    created_by: user?.user || 'ADMIN',
    created_at: new Date().toISOString()
  };
  store.scadenze_sicurezza.push(item);
  writePillarStore(store);
  return item;
}

export function deleteScadenza(id, config) {
  const store = readPillarStore(config);
  const before = store.scadenze_sicurezza.length;
  store.scadenze_sicurezza = store.scadenze_sicurezza.filter(s => s.id !== id);
  writePillarStore(store);
  return store.scadenze_sicurezza.length < before;
}

export function buildDdtRowKey(docNumber, code, description) {
  const docPart = String(docNumber || '').trim();
  const itemPart = String(code || description || '').trim().toLowerCase().slice(0, 120);
  return `${docPart}::${itemPart}`;
}

export function buildDdtAliasKey(rawCode = '', rawDescription = '') {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const c = norm(rawCode);
  const d = norm(rawDescription);
  if (!c && !d) return '';
  return `${c}|${d}`;
}

export function saveDdtProductAlias(payload = {}, user = {}, config = {}) {
  const rawCode = String(payload.raw_code || '').trim();
  const rawDesc = String(payload.raw_description || '').trim();
  const key = String(payload.key || buildDdtAliasKey(rawCode, rawDesc)).trim();
  if (!key) throw new Error('Specifica codice o descrizione del prodotto DDT.');

  const price = Number(payload.unit_price);
  const targetCode = String(payload.target_code || '').trim();
  const targetDesc = String(payload.target_description || '').trim();
  if (!targetCode && (!Number.isFinite(price) || price < 0)) {
    throw new Error('Seleziona un articolo di listino o inserisci un prezzo valido.');
  }

  const store = readPillarStore(config);
  if (!store.ddt_product_aliases || typeof store.ddt_product_aliases !== 'object') {
    store.ddt_product_aliases = {};
  }
  store.ddt_product_aliases[key] = {
    key,
    raw_code: rawCode,
    raw_description: rawDesc,
    target_code: targetCode,
    target_description: targetDesc,
    supplier_name: String(payload.supplier_name || '').trim(),
    supplier_code: String(payload.supplier_code || '').trim(),
    supplier_desc: String(payload.supplier_desc || '').trim(),
    uom: String(payload.uom || '').trim(),
    origin_type: String(payload.origin_type || 'Corrispondenza manuale').trim(),
    origin_doc: String(payload.origin_doc || '').trim(),
    reason: String(payload.reason || '').trim(),
    unit_price: Number.isFinite(price) && price >= 0 ? Math.round(price * 1000) / 1000 : null,
    updated_at: new Date().toISOString(),
    updated_by: user?.user || 'ADMIN'
  };
  writePillarStore(store);
  return store.ddt_product_aliases[key];
}

export function deleteDdtProductAlias(key, config = {}) {
  const store = readPillarStore(config);
  if (!store.ddt_product_aliases?.[key]) return false;
  delete store.ddt_product_aliases[key];
  writePillarStore(store);
  return true;
}

export function saveDdtPriceOverride({ cantiere_id, doc_number, row_key, unit_price, qty = null, note = '' }, user, config) {
  const cid = String(cantiere_id || '').trim();
  if (!cid || !row_key) return null;
  const store = readPillarStore(config);
  if (!store.ddt_price_overrides || typeof store.ddt_price_overrides !== 'object') {
    store.ddt_price_overrides = {};
  }
  if (!store.ddt_price_overrides[cid]) {
    store.ddt_price_overrides[cid] = {};
  }
  const hasPrice = !(unit_price === '' || unit_price === null || unit_price === undefined || Number.isNaN(Number(unit_price)) || Number(unit_price) < 0);
  const hasQty = !(qty === '' || qty === null || qty === undefined || Number.isNaN(Number(qty)) || Number(qty) < 0);
  if (!hasPrice && !hasQty) {
    delete store.ddt_price_overrides[cid][row_key];
  } else {
    store.ddt_price_overrides[cid][row_key] = {
      doc_number: String(doc_number || ''),
      unit_price: hasPrice ? Math.round(Number(unit_price) * 10000) / 10000 : null,
      qty: hasQty ? Math.round(Number(qty) * 10000) / 10000 : null,
      note: String(note || ''),
      updated_by: user?.user || 'ADMIN',
      updated_at: new Date().toISOString()
    };
  }
  writePillarStore(store);
  return store.ddt_price_overrides[cid];
}

export function syncManualEntryFromDdtRow({ cantiere_id, doc_number, description, qty, uom, total }, user, config = {}) {
  const cid = String(cantiere_id || '').trim();
  const ddtDoc = `DDT ${String(doc_number || '').trim()}`.trim();
  const rawDesc = String(description || '').toLowerCase().trim();
  if (!cid || !rawDesc) return false;
  const store = readPillarStore(config);
  const list = store.manual_economic_entries?.[cid];
  if (!Array.isArray(list) || list.length === 0) return false;

  let updated = false;
  for (const m of list) {
    if (m.side !== 'acquisto') continue;
    const mDoc = String(m.doc_number || '').trim();
    const mDesc = String(m.description || '').toLowerCase().trim();
    if (mDoc === ddtDoc && (mDesc === rawDesc || mDesc.startsWith(rawDesc.slice(0, 24)))) {
      m.amount = Math.round((Number(total) || 0) * 100) / 100;
      m.description = `${String(description || '').trim()} (${qty} ${uom || ''})`.trim();
      m.updated_by = user?.user || 'ADMIN';
      m.updated_at = new Date().toISOString();
      updated = true;
    }
  }
  if (updated) writePillarStore(store);
  return updated;
}

export function excludeEconomicDoc(cantiereId, docId, config = {}) {
  const cid = String(cantiereId || '').trim();
  const did = String(docId || '').trim();
  if (!cid || !did) return false;
  const store = readPillarStore(config);
  if (!store.excluded_docs || typeof store.excluded_docs !== 'object') {
    store.excluded_docs = {};
  }
  const list = Array.isArray(store.excluded_docs[cid]) ? store.excluded_docs[cid] : [];
  if (!list.includes(did)) {
    list.push(did);
    store.excluded_docs[cid] = list;
    writePillarStore(store);
  }
  return true;
}

export function restoreExcludedEconomicDoc(cantiereId, docId, config = {}) {
  const cid = String(cantiereId || '').trim();
  const did = String(docId || '').trim();
  if (!cid) return false;
  const store = readPillarStore(config);
  if (!store.excluded_docs || !Array.isArray(store.excluded_docs[cid])) return false;
  if (!did || did === '*') {
    delete store.excluded_docs[cid];
  } else {
    store.excluded_docs[cid] = store.excluded_docs[cid].filter(x => x !== did);
    if (store.excluded_docs[cid].length === 0) delete store.excluded_docs[cid];
  }
  writePillarStore(store);
  return true;
}

export function upsertManualEconomicEntry(payload, user, config) {
  const cid = String(payload?.cantiere_id || '').trim();
  if (!cid) return null;
  const store = readPillarStore(config);
  if (!store.manual_economic_entries || typeof store.manual_economic_entries !== 'object') {
    store.manual_economic_entries = {};
  }
  if (!Array.isArray(store.manual_economic_entries[cid])) {
    store.manual_economic_entries[cid] = [];
  }
  const list = store.manual_economic_entries[cid];
  const existingIdx = payload.id ? list.findIndex(x => x.id === payload.id) : -1;
  const entry = {
    id: existingIdx >= 0 ? list[existingIdx].id : `MAN-${crypto.randomUUID().slice(0, 8)}`,
    cantiere_id: cid,
    side: payload.side === 'vendita' ? 'vendita' : 'acquisto',
    tipo: String(payload.tipo || (payload.side === 'vendita' ? 'FTV Manuale' : 'Costo Manuale')).trim(),
    doc_number: String(payload.doc_number || '').trim(),
    doc_date: String(payload.doc_date || new Date().toISOString().slice(0, 10)).slice(0, 10),
    partner: String(payload.partner || '').trim(),
    description: String(payload.description || '').trim(),
    amount: Math.round((Number(payload.amount) || 0) * 100) / 100,
    ...(payload.is_taxable !== undefined ? { is_taxable: Boolean(payload.is_taxable) } : {}),
    giobby_url: String(payload.giobby_url || '').trim(),
    note: String(payload.note || '').trim(),
    updated_by: user?.user || 'ADMIN',
    updated_at: new Date().toISOString()
  };
  if (existingIdx >= 0) {
    list[existingIdx] = entry;
  } else {
    list.unshift(entry);
  }
  writePillarStore(store);
  return entry;
}

export function deleteManualEconomicEntry(cantiereId, entryId, config) {
  const cid = String(cantiereId || '').trim();
  if (!cid || !entryId) return false;
  const store = readPillarStore(config);
  const list = store.manual_economic_entries?.[cid];
  if (!Array.isArray(list)) return false;
  const before = list.length;
  store.manual_economic_entries[cid] = list.filter(x => x.id !== entryId);
  writePillarStore(store);
  return store.manual_economic_entries[cid].length < before;
}

export function mergeCommesse(primaryId, childIds, config) {
  const pid = String(primaryId || '').trim();
  const children = (Array.isArray(childIds) ? childIds : [childIds])
    .map(x => String(x || '').trim())
    .filter(x => x && x !== pid);
  if (!pid || children.length === 0) return null;

  const store = readPillarStore(config);
  if (!store.commesse_accorpamenti || typeof store.commesse_accorpamenti !== 'object') {
    store.commesse_accorpamenti = {};
  }

  // Se primaryId era figlio di un altro cantiere, scollegalo prima
  for (const [k, arr] of Object.entries(store.commesse_accorpamenti)) {
    if (!Array.isArray(arr)) continue;
    store.commesse_accorpamenti[k] = arr.filter(id => id !== pid && !children.includes(id));
    if (store.commesse_accorpamenti[k].length === 0) {
      delete store.commesse_accorpamenti[k];
    }
  }

  // Se qualche child aveva a sua volta figli, portali sotto primaryId
  const extra = [];
  for (const ch of children) {
    if (Array.isArray(store.commesse_accorpamenti[ch])) {
      extra.push(...store.commesse_accorpamenti[ch]);
      delete store.commesse_accorpamenti[ch];
    }
  }

  const existing = Array.isArray(store.commesse_accorpamenti[pid]) ? store.commesse_accorpamenti[pid] : [];
  store.commesse_accorpamenti[pid] = [...new Set([...existing, ...children, ...extra])].filter(id => id !== pid);
  writePillarStore(store);
  return store.commesse_accorpamenti[pid];
}

export function unmergeCommessa(primaryId, childId, config) {
  const pid = String(primaryId || '').trim();
  const ch = String(childId || '').trim();
  if (!pid || !ch) return false;
  const store = readPillarStore(config);
  const arr = store.commesse_accorpamenti?.[pid];
  if (!Array.isArray(arr)) return false;
  const next = arr.filter(id => id !== ch);
  if (next.length === arr.length) return false;
  if (next.length === 0) {
    delete store.commesse_accorpamenti[pid];
  } else {
    store.commesse_accorpamenti[pid] = next;
  }
  writePillarStore(store);
  return true;
}

export function parseRowAllocationsFromReason(reason = '') {
  const m = String(reason || '').match(/\[RIGHE:\s*([^\]]+)\]/i);
  if (!m) return [];
  return m[1].split(';').map(part => {
    const [idxS, rest] = part.split(':');
    if (!rest) return null;
    const [amtS, qtyS] = rest.split('@');
    const row_idx = Number(idxS);
    const amount = Number(amtS);
    const qty = qtyS != null ? Number(qtyS) : null;
    if (!Number.isFinite(row_idx) || !Number.isFinite(amount)) return null;
    return { row_idx, amount: Math.round(amount * 100) / 100, qty: Number.isFinite(qty) ? qty : null };
  }).filter(Boolean);
}

function formatReasonWithRowAllocations(reason = '', rowAllocations = []) {
  const clean = String(reason || '').replace(/\s*\|\s*\[RIGHE:[^\]]*\]/gi, '').trim();
  if (!Array.isArray(rowAllocations) || rowAllocations.length === 0) return clean;
  const enc = rowAllocations
    .filter(r => r && Number.isFinite(Number(r.row_idx)) && Number(r.amount) > 0)
    .map(r => `${Number(r.row_idx)}:${Number(r.amount).toFixed(2)}${r.qty != null ? `@${Number(r.qty)}` : ''}`)
    .join(';');
  return enc ? `${clean} | [RIGHE: ${enc}]` : clean;
}

function validateRowAllocationsConflict(store, cid, docKeyMatch, rowAllocations = [], docRows = []) {
  if (!Array.isArray(rowAllocations) || rowAllocations.length === 0) return null;
  const activeOthers = (store.hub_doc_associations || []).filter(
    a => a.status === 'active' && docKeyMatch(a) && String(a.cantiere_id) !== cid
  );
  const usedByRow = new Map();
  for (const a of activeOthers) {
    const allocs = Array.isArray(a.row_allocations) && a.row_allocations.length > 0
      ? a.row_allocations
      : parseRowAllocationsFromReason(a.reason);
    for (const al of allocs) {
      const k = Number(al.row_idx);
      if (!usedByRow.has(k)) usedByRow.set(k, { qty: 0, amount: 0, cantieri: new Set() });
      const cur = usedByRow.get(k);
      cur.qty += Number(al.qty || 0);
      cur.amount += Number(al.amount || 0);
      cur.cantieri.add(a.cantiere_id);
    }
  }
  for (const reqAl of rowAllocations) {
    const idx = Number(reqAl.row_idx);
    const used = usedByRow.get(idx);
    if (!used) continue;
    const rowMeta = Array.isArray(docRows) ? docRows[idx] : null;
    const maxQty = rowMeta?.qty != null ? Number(rowMeta.qty) : null;
    const maxAmt = rowMeta?.net_total != null ? Number(rowMeta.net_total) : (rowMeta?.total != null ? Number(rowMeta.total) : null);
    if (maxQty != null && maxQty > 0 && reqAl.qty != null && (used.qty + Number(reqAl.qty) > maxQty + 0.001)) {
      return `Doppia attribuzione bloccata sulla riga #${idx + 1}: q.tà già attribuita (${used.qty}/${maxQty}) ad altra commessa (${[...used.cantieri].join(', ')}).`;
    }
    if (maxAmt != null && maxAmt > 0 && (used.amount + Number(reqAl.amount) > maxAmt + 0.02)) {
      return `Doppia attribuzione bloccata sulla riga #${idx + 1}: importo già attribuito (€ ${used.amount.toFixed(2)} su € ${maxAmt.toFixed(2)}) ad altra commessa (${[...used.cantieri].join(', ')}).`;
    }
    if (maxQty == null && maxAmt == null) {
      return `Doppia attribuzione bloccata: la riga #${idx + 1} è già attribuita ad altra commessa (${[...used.cantieri].join(', ')}).`;
    }
  }
  return null;
}

export function getWarehouseMaterialLinks(cantiereId, config = {}) {
  const store = readPillarStore(config);
  const map = store.warehouse_material_links?.[String(cantiereId || '').trim()];
  return (map && typeof map === 'object') ? map : {};
}

export function saveWarehouseMaterialLink(payload = {}, user = {}, config = {}) {
  const cid = String(payload.cantiere_id || '').trim();
  const rowKey = String(payload.row_key || '').trim();
  if (!cid || !rowKey) return { ok: false, error: 'cantiere_id e row_key obbligatori.' };
  const items = (Array.isArray(payload.items) ? payload.items : [])
    .map(it => {
      const qty = Number(it.qty) || 0;
      const unit = it.unit_price_net != null && it.unit_price_net !== '' ? Number(it.unit_price_net) : null;
      return {
        code: String(it.code || '').trim(),
        description: String(it.description || '').trim(),
        warehouse: String(it.warehouse || '').trim(),
        qty: Math.round(qty * 100) / 100,
        uom: String(it.uom || 'NR').trim(),
        unit_price_net: (unit != null && Number.isFinite(unit) && unit >= 0) ? Math.round(unit * 1000) / 1000 : null,
        total_net: (unit != null && Number.isFinite(unit) && unit >= 0 && qty > 0) ? Math.round(qty * unit * 100) / 100 : 0,
        price_origin: String(it.price_origin || '').trim(),
        price_date: String(it.price_date || '').slice(0, 10),
        supplier_name: String(it.supplier_name || '').trim()
      };
    })
    .filter(it => it.description || it.code);

  const store = readPillarStore(config);
  if (!store.warehouse_material_links || typeof store.warehouse_material_links !== 'object') {
    store.warehouse_material_links = {};
  }
  if (!store.warehouse_material_links[cid] || typeof store.warehouse_material_links[cid] !== 'object') {
    store.warehouse_material_links[cid] = {};
  }
  if (items.length === 0) {
    delete store.warehouse_material_links[cid][rowKey];
  } else {
    store.warehouse_material_links[cid][rowKey] = {
      row_key: rowKey,
      original_desc: String(payload.original_desc || '').trim(),
      items,
      total_net: Math.round(items.reduce((s, x) => s + (x.total_net || 0), 0) * 100) / 100,
      reason: String(payload.reason || 'Associazione articoli di magazzino').trim(),
      updated_by: String(user?.user || 'ADMIN').trim(),
      updated_at: new Date().toISOString()
    };
  }
  writePillarStore(store, config);
  return { ok: true, link: store.warehouse_material_links[cid][rowKey] || null };
}

export function deleteWarehouseMaterialLink(cantiereId, rowKey, config = {}) {
  const cid = String(cantiereId || '').trim();
  const rk = String(rowKey || '').trim();
  if (!cid || !rk) return false;
  const store = readPillarStore(config);
  if (!store.warehouse_material_links?.[cid]?.[rk]) return false;
  delete store.warehouse_material_links[cid][rk];
  writePillarStore(store, config);
  return true;
}

export function getCommessaSuppliers(cantiereId, config = {}) {
  const store = readPillarStore(config);
  const list = store.commessa_suppliers?.[String(cantiereId || '').trim()];
  return Array.isArray(list) ? list : [];
}

export function setCommessaSuppliers(cantiereId, suppliers = [], user = {}, config = {}) {
  const cid = String(cantiereId || '').trim();
  if (!cid) return { ok: false, error: 'cantiere_id obbligatorio.' };
  const store = readPillarStore(config);
  if (!store.commessa_suppliers || typeof store.commessa_suppliers !== 'object') {
    store.commessa_suppliers = {};
  }
  const clean = [];
  const seen = new Set();
  for (const s of (Array.isArray(suppliers) ? suppliers : [])) {
    const name = String(typeof s === 'string' ? s : s?.name || '').trim();
    if (!name) continue;
    const key = name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      name,
      material_group: String(typeof s === 'object' ? (s.material_group || '') : '').trim(),
      added_by: String(user?.user || 'ADMIN').trim(),
      updated_at: new Date().toISOString()
    });
  }
  store.commessa_suppliers[cid] = clean;
  writePillarStore(store, config);
  return { ok: true, suppliers: clean };
}

export function saveHubDocAssociation(payload = {}, user = {}, config = {}, { existingAttributedTotal = 0 } = {}) {
  const cid = String(payload.cantiere_id || '').trim();
  const docId = String(payload.doc_id || '').trim();
  const giobbyId = String(payload.giobby_id || '').trim();
  const status = payload.status === 'rejected' ? 'rejected' : 'active';
  const rowAllocations = Array.isArray(payload.row_allocations) ? payload.row_allocations : [];
  const reason = formatReasonWithRowAllocations(String(payload.reason || '').trim(), rowAllocations);
  if (!cid || (!docId && !giobbyId)) {
    return { ok: false, error: 'cantiere_id e identificativo documento obbligatori.' };
  }
  if (!reason) {
    return { ok: false, error: 'Motivazione obbligatoria per registrare l\'associazione.' };
  }

  const origAmt = Math.round(Math.abs(Number(payload.taxable_amount ?? payload.original_amount ?? payload.total_amount ?? 0)) * 100) / 100;
  const attrAmt = status === 'rejected'
    ? 0
    : Math.round(Math.abs(Number(payload.attributed_amount ?? origAmt)) * 100) / 100;

  if (status === 'active' && !(attrAmt > 0)) {
    return { ok: false, error: 'Importo attribuito deve essere maggiore di zero.' };
  }

  const store = readPillarStore(config);
  if (!Array.isArray(store.hub_doc_associations)) store.hub_doc_associations = [];

  const docKeyMatch = (a) => (docId && String(a.doc_id || '') === docId) || (giobbyId && String(a.giobby_id || '') === giobbyId);

  if (status === 'active' && origAmt > 0) {
    const hubActiveOthers = store.hub_doc_associations
      .filter(a => a.status === 'active' && docKeyMatch(a) && String(a.cantiere_id) !== cid)
      .reduce((s, a) => s + (Number(a.attributed_amount) || 0), 0);
    const totalAfter = Math.round((hubActiveOthers + existingAttributedTotal + attrAmt) * 100) / 100;
    if (totalAfter > origAmt + 0.01) {
      return {
        ok: false,
        status: 409,
        error: `Attribuzione bloccata: somma (€ ${totalAfter.toFixed(2)}) superiore all'imponibile originale del documento (€ ${origAmt.toFixed(2)}).`
      };
    }
    const rowErr = validateRowAllocationsConflict(store, cid, docKeyMatch, rowAllocations, payload.doc_rows || []);
    if (rowErr) {
      return { ok: false, status: 409, error: rowErr };
    }
  }

  const now = new Date().toISOString();
  const author = String(user?.user || user?.role || 'ADMIN').trim();
  const existingIdx = store.hub_doc_associations.findIndex(
    a => String(a.cantiere_id) === cid && docKeyMatch(a) && a.status !== 'revoked'
  );

  const entry = {
    id: existingIdx >= 0 ? store.hub_doc_associations[existingIdx].id : `assoc-${crypto.randomUUID().slice(0, 8)}`,
    cantiere_id: cid,
    doc_id: docId,
    giobby_id: giobbyId,
    doc_type: String(payload.doc_type || '').toUpperCase().trim(),
    doc_number: String(payload.doc_number || '').trim(),
    doc_date: String(payload.doc_date || '').slice(0, 10),
    partner: String(payload.partner || '').trim(),
    reference: String(payload.reference || '').trim(),
    sede_code: String(payload.sede_code || 'romagna').toLowerCase(),
    taxable_amount: payload.taxable_amount != null ? Math.round(Number(payload.taxable_amount) * 100) / 100 : null,
    total_amount: origAmt,
    attributed_amount: attrAmt,
    status,
    source: payload.source === 'proposal_confirmed' ? 'proposal_confirmed' : 'manual_hub',
    reason,
    author,
    created_at: existingIdx >= 0 ? store.hub_doc_associations[existingIdx].created_at : now,
    updated_at: now
  };

  if (existingIdx >= 0) store.hub_doc_associations[existingIdx] = entry;
  else store.hub_doc_associations.push(entry);

  writePillarStore(store, config);
  return { ok: true, association: entry };
}

export function revokeHubDocAssociation(assocId, reason, user = {}, config = {}) {
  const id = String(assocId || '').trim();
  const revReason = String(reason || '').trim();
  if (!id) return { ok: false, error: 'ID associazione mancante.' };
  if (!revReason) return { ok: false, error: 'Motivazione revoca obbligatoria.' };

  const store = readPillarStore(config);
  const list = Array.isArray(store.hub_doc_associations) ? store.hub_doc_associations : [];
  const idx = list.findIndex(a => a.id === id);
  if (idx < 0) return { ok: false, error: 'Associazione non trovata.' };

  list[idx] = {
    ...list[idx],
    status: 'revoked',
    revoked_by: String(user?.user || user?.role || 'ADMIN').trim(),
    revoked_at: new Date().toISOString(),
    revoke_reason: revReason
  };
  writePillarStore(store, config);
  return { ok: true, association: list[idx] };
}

export async function hydrateHubAssociationsFromDb(config = {}) {
  if (!isHubSupabaseConfigured(config)) {
    return { ok: false, skipped: true, reason: 'HUB_SUPABASE non configurato' };
  }
  const dbRes = await fetchHubAssociationsFromDb(config);
  if (!dbRes.ok) {
    return { ok: false, unavailable: true, error: dbRes.error };
  }
  const store = readPillarStore(config);
  const localList = Array.isArray(store.hub_doc_associations) ? store.hub_doc_associations : [];
  const dbById = new Map(dbRes.rows.map(r => [String(r.id), r]));

  // Backfill solo di record locali assenti su Supabase (non sovrascrive mai record più recenti su DB)
  for (const loc of localList) {
    if (loc?.id && !dbById.has(String(loc.id))) {
      const pushed = await saveHubAssociationToDb(loc, 0, config);
      if (pushed.ok && pushed.row) {
        dbById.set(String(pushed.row.id), pushed.row);
      }
    }
  }

  store.hub_doc_associations = Array.from(dbById.values());
  writePillarStore(store, config);
  return { ok: true, count: store.hub_doc_associations.length };
}

export async function saveHubDocAssociationAsync(payload = {}, user = {}, config = {}, { existingAttributedTotal = 0 } = {}) {
  if (!isHubSupabaseConfigured(config)) {
    return saveHubDocAssociation(payload, user, config, { existingAttributedTotal });
  }
  const cid = String(payload.cantiere_id || '').trim();
  const docId = String(payload.doc_id || '').trim();
  const giobbyId = String(payload.giobby_id || '').trim();
  const status = payload.status === 'rejected' ? 'rejected' : 'active';
  const rowAllocations = Array.isArray(payload.row_allocations) ? payload.row_allocations : [];
  const reason = formatReasonWithRowAllocations(String(payload.reason || '').trim(), rowAllocations);
  if (!cid || (!docId && !giobbyId)) {
    return { ok: false, status: 400, error: 'cantiere_id e identificativo documento obbligatori.' };
  }
  if (!reason) {
    return { ok: false, status: 400, error: 'Motivazione obbligatoria per registrare l\'associazione.' };
  }
  const origAmt = Math.round(Math.abs(Number(payload.taxable_amount ?? payload.original_amount ?? payload.total_amount ?? 0)) * 100) / 100;
  const attrAmt = status === 'rejected'
    ? 0
    : Math.round(Math.abs(Number(payload.attributed_amount ?? origAmt)) * 100) / 100;
  if (status === 'active' && !(attrAmt > 0)) {
    return { ok: false, status: 400, error: 'Importo attribuito deve essere maggiore di zero.' };
  }
  if (status === 'active' && rowAllocations.length > 0) {
    const localStore = readPillarStore(config);
    const docKeyMatch = (a) => (docId && String(a.doc_id || '') === docId) || (giobbyId && String(a.giobby_id || '') === giobbyId);
    const rowErr = validateRowAllocationsConflict(localStore, cid, docKeyMatch, rowAllocations, payload.doc_rows || []);
    if (rowErr) return { ok: false, status: 409, error: rowErr };
  }

  const author = String(user?.user || user?.role || 'ADMIN').trim();
  const candidate = {
    id: `assoc-${crypto.randomUUID().slice(0, 8)}`,
    cantiere_id: cid,
    doc_id: docId,
    giobby_id: giobbyId,
    doc_type: String(payload.doc_type || '').toUpperCase().trim(),
    doc_number: String(payload.doc_number || '').trim(),
    doc_date: String(payload.doc_date || '').slice(0, 10),
    partner: String(payload.partner || '').trim(),
    reference: String(payload.reference || '').trim(),
    sede_code: String(payload.sede_code || 'romagna').toLowerCase(),
    taxable_amount: payload.taxable_amount != null ? Math.round(Number(payload.taxable_amount) * 100) / 100 : null,
    total_amount: origAmt,
    attributed_amount: attrAmt,
    status,
    source: payload.source === 'proposal_confirmed' ? 'proposal_confirmed' : 'manual_hub',
    reason,
    author
  };

  // Salvataggio atomico su Supabase come fonte ufficiale: in caso di errore/indisponibilità non conferma né aggiorna cache
  const dbRes = await saveHubAssociationToDb(candidate, existingAttributedTotal, config);
  if (!dbRes.ok || !dbRes.row) {
    return { ok: false, status: dbRes.status || 503, error: dbRes.error || 'Salvataggio su Supabase non riuscito.' };
  }

  const store = readPillarStore(config);
  if (!Array.isArray(store.hub_doc_associations)) store.hub_doc_associations = [];
  const idx = store.hub_doc_associations.findIndex(a => String(a.id) === String(dbRes.row.id));
  if (idx >= 0) store.hub_doc_associations[idx] = dbRes.row;
  else store.hub_doc_associations.push(dbRes.row);
  writePillarStore(store, config);

  return { ok: true, association: dbRes.row };
}

export async function revokeHubDocAssociationAsync(assocId, reason, user = {}, config = {}) {
  if (!isHubSupabaseConfigured(config)) {
    return revokeHubDocAssociation(assocId, reason, user, config);
  }
  const id = String(assocId || '').trim();
  const revReason = String(reason || '').trim();
  if (!id) return { ok: false, status: 400, error: 'ID associazione mancante.' };
  if (!revReason) return { ok: false, status: 400, error: 'Motivazione revoca obbligatoria.' };

  const actor = String(user?.user || user?.role || 'ADMIN').trim();
  const dbRes = await revokeHubAssociationInDb(id, revReason, actor, config);
  if (!dbRes.ok || !dbRes.row) {
    return { ok: false, status: dbRes.status || 503, error: dbRes.error || 'Revoca su Supabase non riuscita.' };
  }

  const store = readPillarStore(config);
  if (!Array.isArray(store.hub_doc_associations)) store.hub_doc_associations = [];
  const idx = store.hub_doc_associations.findIndex(a => String(a.id) === String(dbRes.row.id));
  if (idx >= 0) store.hub_doc_associations[idx] = dbRes.row;
  else store.hub_doc_associations.push(dbRes.row);
  writePillarStore(store, config);

  return { ok: true, association: dbRes.row };
}

