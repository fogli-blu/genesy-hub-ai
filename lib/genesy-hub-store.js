import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_ROOT } from './env.js';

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
  excluded_docs: {}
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
    fs.writeFileSync(STORE_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch {
    return structuredClone(DEFAULT_STORE);
  }
}

export function writePillarStore(store) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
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
