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
  scadenze_sicurezza: []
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
