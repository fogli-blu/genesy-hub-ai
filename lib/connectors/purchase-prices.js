import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from '../env.js';
import { readJsonCached } from '../safe-json.js';
import { readPillarStore, buildDdtAliasKey } from '../genesy-hub-store.js';

let priceIndexCache = { ts: 0, index: null };

export function resetPurchasePriceCache() {
  priceIndexCache = { ts: 0, index: null };
}

function normText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set(['di', 'da', 'per', 'con', 'del', 'della', 'in', 'su', 'mm', 'cm', 'mq', 'ml', 'kg', 'lt', 'conf', 'riferimento', 'odv', 'ddt', 'parquet', 'pavimento']);

const NON_MATERIAL_RX = /sconto|differenza|trasporto|spediz|imball|preavviso|ns\.?\s*doc|riferimento|rif\.|posa\b|manodopera|acconto|saldo\b|smontaggio|smaltimento|contributo\s+cliente|realizzazione\s+lavoro\s+come\s+sopra|graffiatura|predisposizione|sottofondo|levigatura|verniciatura|lamatura|ripristino|trattamento\b/i;

export function isNonMaterialRow(desc = '') {
  return NON_MATERIAL_RX.test(String(desc || '').trim());
}

function extractTokens(str) {
  return normText(str)
    .split(' ')
    .filter(w => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

export function buildPurchasePriceIndex(config, crusData = null) {
  if (priceIndexCache.index && (Date.now() - priceIndexCache.ts) < 5 * 60 * 1000) {
    return priceIndexCache.index;
  }

  const byCode = new Map();
  const byQuoteCode = new Map();
  const byCommessaId = new Map();
  const byOfNumber = new Map();
  const entries = [];

  const register = (code, desc, price, source, supplier = '', uom = '') => {
    const p = Number(price);
    if (!Number.isFinite(p) || p <= 0 || p > 350) return;
    if (isNonMaterialRow(desc)) return;
    const normUom = String(uom || '').trim().toUpperCase();
    if (normUom === 'MC' || normUom === 'M3' || normUom === 'CORPO') return;
    const c = normText(code);
    if (c && !byCode.has(c)) {
      byCode.set(c, { price: p, source, desc, supplier, uom: normUom });
    }
    const tokens = extractTokens(desc);
    if (tokens.length >= 2) {
      entries.push({ desc: normText(desc), tokens, price: p, source, supplier, uom: normUom });
    }
  };

  // 1. warehouseValuations da Nuovo Cruscotto (prezzi reali da fatture PDF riconciliate)
  const valuations = crusData?.warehouseValuations || {};
  for (const val of Object.values(valuations)) {
    if (!val) continue;
    const qc = String(val.quote_code || '').toLowerCase().trim();
    const cid = String(val.commessa_id || '').replace(/^GEN-/i, '').toLowerCase().trim();
    const ofRef = String(val.of_ref || '').toLowerCase().trim();
    const tot = Number(val.total_price) || 0;
    if (qc && tot > 0) {
      byQuoteCode.set(qc, (byQuoteCode.get(qc) || 0) + tot);
    }
    if (cid && tot > 0) {
      byCommessaId.set(cid, (byCommessaId.get(cid) || 0) + tot);
    }
    if (ofRef && tot > 0) {
      byOfNumber.set(ofRef, (byOfNumber.get(ofRef) || 0) + tot);
    }
    if (val.unit_price > 0) {
      register('', val.description, val.unit_price, 'Valutazione Cruscotto', val.supplier_name || '');
    }
  }

  // 1a. Prezzi unitari netti storici da Fatture Acquisto Giobby (giobby_fta_refs_cache.json)
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (fs.existsSync(ftaCachePath)) {
    try {
      const ftaCache = readJsonCached(ftaCachePath) || {};
      const sortedFtas = Object.values(ftaCache).sort((a, b) => String(b?.docDate || '').localeCompare(String(a?.docDate || '')));
      for (const f of sortedFtas) {
        const sup = String(f?.supplier || '').trim();
        const docLabel = `Storico FTA ${f?.docNumber || ''}${sup && sup !== '-' ? ` (${sup})` : ''}`.trim();
        for (const r of (f?.rowDetails || [])) {
          const p = Number(r?.p);
          const q = Number(r?.q);
          if (!Number.isFinite(p) || p <= 0) continue;
          // Salta righe forfait (q=1 con importo alto) dalle stime unitarie per mq/ml
          if (q === 1 && p >= 120) continue;
          register(r?.c || '', r?.d || '', p, docLabel, sup, r?.u || '');
        }
      }
    } catch {}
  }

  // 1a-bis. Prezzi unitari netti da OF ed EM valorizzati in cruscotto_store (esclude FTV/OC di vendita)
  for (const d of (crusData?.giobbyDocs || [])) {
    const dt = String(d?.doc_type || '').toUpperCase();
    if (dt !== 'OF' && dt !== 'EM') continue;
    const sup = String(d?.contact_name || '').trim();
    const docLabel = `${dt} ${d?.doc_number || ''}${sup ? ` (${sup})` : ''}`.trim();
    for (const r of (d?.rows || [])) {
      const p = Number(r?.unit_price ?? r?.price ?? 0);
      if (p > 0) register(r?.code || '', r?.description || '', p, docLabel, sup);
    }
  }

  // 1b. Conciliazione prodotti/conciliazione_stato.json (giobbySync con purchasePrice)
  const concPath = path.join(config.ANTIGRAVITY_ROOT, 'Conciliazione prodotti', 'conciliazione_stato.json');
  if (fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      const gSync = conc?.giobbySync || {};
      for (const [key, val] of Object.entries(gSync)) {
        if (!val || typeof val !== 'object') continue;
        const p = Number(val.purchasePrice);
        if (!Number.isFinite(p) || p <= 0) continue;
        const sepIdx = key.indexOf('|');
        const code = sepIdx >= 0 ? key.slice(0, sepIdx) : '';
        const desc = sepIdx >= 0 ? key.slice(sepIdx + 1) : key;
        register(code, desc, p, 'Conciliazione Prodotti');
      }
    } catch {}
  }

  // 2. Prezzi prodotti/cache_products.json
  const prodPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_products.json');
  if (fs.existsSync(prodPath)) {
    try {
      const arr = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      const list = Array.isArray(arr) ? arr : Object.values(arr);
      for (const it of list) {
        register(it['Codice Prodotto'], it['Descrizione Prodotto'], it['Prezzo di Acquisto'], 'Listino Acquisti');
      }
    } catch {}
  }

  // 3. Prezzi prodotti/cache_invoices.json
  const invPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_invoices.json');
  if (fs.existsSync(invPath)) {
    try {
      const obj = JSON.parse(fs.readFileSync(invPath, 'utf8'));
      const list = Array.isArray(obj) ? obj : Object.values(obj);
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        const d = String(it['Descrizione Articolo'] || '');
        if (/sconto|differenza|trasporto|preavviso|ns\. doc|rif\./i.test(d)) continue;
        register(it['Codice Articolo Fornitore'], d, it['Prezzo Unitario di Acquisto'], 'Storico Fatture');
      }
    } catch {}
  }

  // 4. Fallback da cloud_snapshot.json se Prezzi prodotti non è disponibile
  if (entries.length === 0) {
    const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
    if (fs.existsSync(snapPath)) {
      try {
        const snap = readJsonCached(snapPath);
        for (const e of (snap.price_entries || [])) {
          entries.push(e);
        }
      } catch {}
    }
  }

  // 0. Alias permanenti per prodotti DDT non codificati (da genesy_hub_store.json)
  const byAlias = new Map();
  try {
    const pillar = readPillarStore(config);
    for (const [k, a] of Object.entries(pillar.ddt_product_aliases || {})) {
      if (a && typeof a === 'object') byAlias.set(k, a);
    }
  } catch {}

  const idx = { byCode, byQuoteCode, byCommessaId, byOfNumber, byAlias, entries };
  priceIndexCache = { ts: Date.now(), index: idx };
  return idx;
}

export function estimateRowPurchaseCost(row, priceIndex) {
  const qty = Number(row.qty ?? row.quantity) || 0;
  if (qty <= 0) return null;
  if (isNonMaterialRow(row.description)) return null;

  const aliasKey = buildDdtAliasKey(row.code || row.item_code, row.description);
  const alias = aliasKey && priceIndex.byAlias?.get(aliasKey);
  if (alias) {
    let unitPrice = Number(alias.unit_price);
    if ((!Number.isFinite(unitPrice) || unitPrice <= 0) && alias.target_code) {
      const targetHit = priceIndex.byCode.get(normText(alias.target_code));
      if (targetHit) unitPrice = targetHit.price;
    }
    if (Number.isFinite(unitPrice) && unitPrice >= 0) {
      return {
        total: Math.round(qty * unitPrice * 100) / 100,
        unitPrice,
        source: alias.target_code ? `Alias → ${alias.target_code}` : 'Alias DDT',
        supplier: ''
      };
    }
  }

  const code = normText(row.code || row.item_code);
  if (code && priceIndex.byCode.has(code)) {
    const hit = priceIndex.byCode.get(code);
    return { total: Math.round(qty * hit.price * 100) / 100, unitPrice: hit.price, source: hit.source, supplier: hit.supplier || '' };
  }

  const rowTokens = extractTokens(row.description);
  if (rowTokens.length < 2) return null;
  const rowUom = String(row.uom || row.um || '').trim().toUpperCase();
  const uomCompatible = (a, b) => {
    if (!a || !b) return true;
    const area = new Set(['MQ', 'M2']);
    const lin = new Set(['ML', 'MT', 'M']);
    const pcs = new Set(['NR', 'PZ', 'CF', 'CONF', 'SC']);
    if (area.has(a) && area.has(b)) return true;
    if (lin.has(a) && lin.has(b)) return true;
    if (pcs.has(a) && pcs.has(b)) return true;
    return a === b;
  };
  const supFilter = normText(row.supplier_name || '');

  let bestScore = 0;
  let bestEntry = null;
  for (const e of priceIndex.entries) {
    if (!uomCompatible(rowUom, e.uom)) continue;
    let overlap = 0;
    for (const t of rowTokens) {
      if (e.tokens.includes(t)) overlap++;
    }
    let score = overlap / Math.max(rowTokens.length, e.tokens.length);
    if (supFilter && e.supplier && normText(e.supplier).includes(supFilter)) {
      score += 0.12;
    }
    if (overlap >= 2 && score > bestScore) {
      bestScore = score;
      bestEntry = e;
    }
  }

  if (bestEntry && bestScore >= 0.4) {
    return {
      total: Math.round(qty * bestEntry.price * 100) / 100,
      unitPrice: bestEntry.price,
      source: bestEntry.source,
      supplier: bestEntry.supplier || ''
    };
  }
  return null;
}
