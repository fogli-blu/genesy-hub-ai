import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached } from './safe-json.js';
import { readPillarStore } from './genesy-hub-store.js';

export function roundPrice4(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 10000) / 10000;
}

function normStr(s = '') {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function loadSnapshotFallback() {
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  if (!fs.existsSync(snapPath)) return {};
  try {
    return readJsonCached(snapPath) || {};
  } catch {
    return {};
  }
}

/**
 * Legge la mappa unificata dei prezzi conciliati da:
 * 1) Conciliazione prodotti/conciliazione_stato.json (giobbySync)
 * 2) genesy_hub_store.json -> conciliazione_prezzi (override manuali da Magazzino & Listini, priorità massima)
 */
export function readMasterConciliazioneMap(config = {}) {
  const byCode = new Map();

  // 1. Base: giobbySync da Conciliazione prodotti
  const concPath = config.ANTIGRAVITY_ROOT
    ? path.join(config.ANTIGRAVITY_ROOT, 'Conciliazione prodotti', 'conciliazione_stato.json')
    : '';
  let giobbySyncList = [];
  if (concPath && fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      const gSync = conc?.giobbySync || {};
      giobbySyncList = Object.entries(gSync)
        .filter(([, val]) => val && typeof val === 'object')
        .map(([key, val]) => {
          const sepIdx = key.indexOf('|');
          const code = (sepIdx >= 0 ? key.slice(0, sepIdx) : '').trim();
          const desc = (sepIdx >= 0 ? key.slice(sepIdx + 1) : key).trim();
          return {
            code,
            desc,
            purchasePrice: roundPrice4(val.purchasePrice),
            salesPrice: roundPrice4(val.salesPrice),
            defaultStorage: val.defaultStorage || '',
            syncedAt: val.syncedAt || null,
            basicCode: val.basicCode || '',
            origin: 'giobbySync'
          };
        });
    } catch {}
  } else {
    const snap = loadSnapshotFallback();
    giobbySyncList = (Array.isArray(snap.conciliazione_giobby_sync) ? snap.conciliazione_giobby_sync : []).map(it => ({
      code: String(it.code || '').trim(),
      desc: String(it.desc || '').trim(),
      purchasePrice: roundPrice4(it.purchasePrice),
      salesPrice: roundPrice4(it.salesPrice),
      defaultStorage: it.defaultStorage || '',
      syncedAt: it.syncedAt || null,
      basicCode: it.basicCode || '',
      origin: 'snapshot'
    }));
  }

  for (const it of giobbySyncList) {
    const k = normStr(it.code);
    if (k && !byCode.has(k)) byCode.set(k, it);
  }

  // 2. Override manuali salvati in Magazzino & Listini (genesy_hub_store.json)
  try {
    const store = readPillarStore(config);
    const overrides = store?.conciliazione_prezzi || {};
    for (const [kRaw, ov] of Object.entries(overrides)) {
      if (!ov || typeof ov !== 'object') continue;
      const k = normStr(ov.codice || kRaw);
      if (!k) continue;
      const prev = byCode.get(k);
      byCode.set(k, {
        code: String(ov.codice || prev?.code || kRaw).trim(),
        desc: String(ov.descrizione || prev?.desc || '').trim(),
        purchasePrice: roundPrice4(ov.purchasePrice) || prev?.purchasePrice || 0,
        salesPrice: roundPrice4(ov.salesPrice) || prev?.salesPrice || 0,
        defaultStorage: prev?.defaultStorage || '',
        syncedAt: ov.updatedAt || prev?.syncedAt || null,
        note: ov.note || '',
        origin: 'conciliazione_prezzi'
      });
    }
  } catch {}

  return byCode;
}

/**
 * Risolve il prezzo unitario di acquisto effettivo (4 decimali) usando la gerarchia unica:
 * Prezzo Conciliato (Magazzino & Listini) -> Prezzo Giobby.
 */
export function resolveEffectiveUnitPrice({ code = '', giobbyPrice = 0 } = {}, concMap = null) {
  const k = normStr(code);
  const conc = k && concMap ? concMap.get(k) : null;
  const pConc = conc ? roundPrice4(conc.purchasePrice) : 0;
  const pGiobby = roundPrice4(giobbyPrice);
  if (pConc > 0) {
    return {
      price: pConc,
      origin: conc.origin === 'conciliazione_prezzi' ? 'Prezzo Conciliato' : 'Prezzo Conciliato (Sync)',
      is_conciliato: true,
      desc: conc.desc || ''
    };
  }
  if (pGiobby > 0) {
    return {
      price: pGiobby,
      origin: 'Prezzo Giobby',
      is_conciliato: false,
      desc: conc?.desc || ''
    };
  }
  return { price: 0, origin: 'Senza prezzo', is_conciliato: false, desc: conc?.desc || '' };
}

function normListinoTokens(str = '') {
  const stop = new Set([
    'di', 'da', 'per', 'con', 'del', 'della', 'in', 'su',
    'mm', 'cm', 'mq', 'ml', 'kg', 'lt', 'pz', 'nr', 'cf', 'conf',
    'sez', 'fresato', 'doppia', 'femmina', 'sottostruttura'
  ]);
  return normStr(str)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map(t => {
      if (t === 'viti') return 'vite';
      if (t === 'clips') return 'clip';
      if (t === 'tubolare' || t === 'tubolari') return 'barra';
      if (t === 'autoforante' || t === 'autoforanti' || t === 'autoperforanti') return 'autoperforante';
      return t;
    })
    .filter(t => t.length >= 3 && !stop.has(t) && !/^\d+$/.test(t));
}

function extractDimPairs(str = '') {
  const out = [];
  const matches = String(str || '').toLowerCase().match(/\d+(?:[.,]\d+)?(?:\s*[x×]\s*\d+(?:[.,]\d+)?)+/g) || [];
  for (const m of matches) {
    const nums = m.split(/[x×]/).map(s => Number(s.trim().replace(',', '.'))).filter(n => Number.isFinite(n) && n > 0);
    if (nums.length >= 2) out.push(nums);
  }
  return out;
}

function dimsCompatible(descA, descB) {
  const da = extractDimPairs(descA);
  const db = extractDimPairs(descB);
  if (da.length === 0 || db.length === 0) return true;
  const flatA = new Set(da.flat().map(n => (n < 10 ? n * 10 : n)));
  const flatB = new Set(db.flat().map(n => (n < 10 ? n * 10 : n)));
  let shared = 0;
  for (const n of flatA) {
    if (flatB.has(n)) shared++;
  }
  return shared >= 2;
}

/**
 * Costruisce l'indice master unificato dei prezzi di acquisto (4 decimali)
 * da Magazzino & Listini (G26 + CCIW) + mappa conciliazione.
 */
export function buildMasterPriceIndexFromItems(items = [], concMap = null) {
  const byCode = new Map();
  const entries = [];

  const register = (raw) => {
    const code = String(raw.code || '').trim();
    const desc = String(raw.desc || '').trim();
    const price = roundPrice4(raw.price);
    if (price <= 0) return;
    const key = normStr(code);
    if (key && byCode.has(key)) {
      const existing = byCode.get(key);
      // Se da Giobby arriva una descrizione vuota o uguale al codice (es. "89", "9130"), arricchiscila
      if ((!existing.desc || normStr(existing.desc) === key) && desc && normStr(desc) !== key) {
        existing.desc = desc;
      }
      return;
    }
    const entry = {
      code,
      desc,
      price,
      source: raw.source || 'Listino Magazzino',
      uom: String(raw.uom || '').trim().toUpperCase(),
      origin_kind: raw.origin_kind || 'Listino Magazzino'
    };
    if (key) byCode.set(key, entry);
    entries.push(entry);
  };

  for (const it of (Array.isArray(items) ? items : [])) {
    const pConc = roundPrice4(it.prezzo_conciliato);
    const pGiobby = roundPrice4(it.prezzo_giobby);
    const bestPrice = pConc > 0 ? pConc : pGiobby;
    if (bestPrice <= 0) continue;
    const kindLabel = pConc > 0 ? 'Prezzo Conciliato' : 'Prezzo Giobby';
    register({
      code: it.codice,
      desc: it.descrizione,
      price: bestPrice,
      uom: it.um,
      source: `Listino Magazzino ${it.codice ? `(${it.codice} · ${kindLabel})` : `(${kindLabel})`}`
    });
  }

  if (concMap instanceof Map) {
    for (const it of concMap.values()) {
      const p = roundPrice4(it.purchasePrice);
      if (p <= 0) continue;
      register({
        code: it.code,
        desc: it.desc,
        price: p,
        uom: '',
        source: `Listino Magazzino ${it.code ? `(${it.code} · Conciliato)` : '(Conciliato)'}`
      });
    }
  }

  return { byCode, entries };
}

/**
 * Abbina un materiale al Listino Master unico con controllo dimensioni
 * e affinamento viti (legno/truciolare vs alluminio/autoperforante).
 */
export function matchMasterPrice(row, masterIndex) {
  if (!masterIndex) return null;
  const codeKey = normStr(row?.code);
  if (codeKey && masterIndex.byCode.has(codeKey)) {
    return masterIndex.byCode.get(codeKey);
  }
  const desc = String(row?.description || '').trim();
  const descLow = desc.toLowerCase();
  const wantsWood = /\b(legno|truciolar)/.test(descLow);
  const wantsMetal = /\b(allumini|autoforan|autoperforan|ferro|acciaio)/.test(descLow);
  const rowTokens = normListinoTokens(desc);
  if (rowTokens.length === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const it of masterIndex.entries) {
    if (!dimsCompatible(desc, it.desc)) continue;
    const itTokens = normListinoTokens(it.desc);
    if (itTokens.length === 0) continue;
    let overlap = 0;
    for (const t of rowTokens) {
      if (itTokens.includes(t)) overlap++;
    }
    if (overlap === 0) continue;
    const itLow = String(it.desc || '').toLowerCase();
    const isWoodItem = /\b(legno|truciolar)/.test(itLow);
    const isMetalItem = /\b(allumini|autoforan|autoperforan)/.test(itLow);
    if (rowTokens.includes('vite')) {
      if (wantsWood && isMetalItem && !isWoodItem) continue;
      if (wantsMetal && isWoodItem && !isMetalItem) continue;
    }
    let bonus = 0;
    if (wantsWood && isWoodItem) bonus += 0.2;
    if (wantsMetal && isMetalItem) bonus += 0.2;
    const baseScore = overlap / Math.min(rowTokens.length, itTokens.length);
    const score = baseScore + bonus;
    if (overlap >= 2 && baseScore >= 0.5 && score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return best;
}
